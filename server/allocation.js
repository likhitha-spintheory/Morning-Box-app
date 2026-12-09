/* ============================================================
   Bakery allocation — MB-OPS-001 §2, MB-B2B-001 §9, MB-DLV-001 §7–8
   Product Capability → Dietary/Allergy Capability → Capacity → nearest.
   - Capacity is reserved when the customer orders: an order (or edit) is only
     accepted when the whole morning, including it, can still be allocated.
   - Provisional allocation runs as orders come in; Final Allocation runs at the
     9:00 PM cutoff. Orders a bakery has started are never moved.
   - One bakery per order (client, 9 Dec 2026): every order, large group orders included, is made and delivered
     in full by one nearby bakery; an order is never split between bakeries.
   ============================================================ */
import { db, json, parse, tx } from './db.js';
import { bakeriesFor, distanceTo, bakeryCovers, bakeryMakes, danishFlavours, needsFor, needsGlutenFreeHandling, raiseException, bad, prettyDate, areaDistances, closedReason } from './rules.js';
import { recipeById } from '../src/domain/recipes.js';
import { cutoffFor, orderableDates, isoDate } from '../src/domain/standards.js';
import { notify, alreadyNotified } from './notify.js';

const LOCKED = ['In Preparation', 'Ready', 'Handed Over', 'Delayed', 'Unable to Fulfil'];

/** Production units of one delivery: what must be made, and by a bakery able to make it. */
export function personalUnits(cfg, inputs) {
  return [{ entry: 0, qty: 1, special: !!(inputs.dietary.length + inputs.allergies.length) || !!inputs.otherAllergies, needs: needsFor(inputs.dietary, inputs.allergies),
    glutenFree: needsGlutenFreeHandling(inputs.dietary, inputs.allergies), items: [...cfg.components, ...(cfg.addons || []).map(a => a.item)],
    flavours: [...(cfg.addons || []).filter(a => a.flavour).map(a => a.flavour), ...(cfg.danishFlavour ? [cfg.danishFlavour] : [])] }];
}
export function businessUnits(lines, specials) {
  return [
    ...lines.map((l, i) => ({ entry: i, qty: l.qty, special: false, needs: [], glutenFree: false, items: recipeById[l.recipeId]?.components || [], flavours: [] })),
    ...specials.map((s, i) => ({ entry: lines.length + i, qty: s.qty, special: true, needs: needsFor(s.dietary, s.allergies), glutenFree: needsGlutenFreeHandling(s.dietary, s.allergies),
      items: s.components || recipeById[s.recipeId]?.components || [], flavours: [] }))
  ];
}
/* Delivery area (client, 9 Dec 2026): a bakery serves an area when it has a distance recorded for it in Admin
   (or the area is its own, or it is DIFC, the base distance). While no bakery has one for an area, every bakery may serve it. */
const coversArea = (b, area) => !area || area === 'DIFC' || b.area === area || Number.isFinite(areaDistances(b)[area]);
export function servingBakeries(bakeries, area) {
  const own = bakeries.filter(b => coversArea(b, area));
  const anyRecorded = bakeries.some(b => b.area === area || Number.isFinite(areaDistances(b)[area]));
  return (anyRecorded || area === 'DIFC' || !area ? own : bakeries).slice().sort((a, b) => distanceTo(a, area) - distanceTo(b, area));
}
const canMake = (b, u) => bakeryCovers(b, u.needs) && (!u.glutenFree || b.gluten_free_certified) && bakeryMakes(b, u.items) && u.flavours.every(f => danishFlavours(b).includes(f));

function dayDemand(date) {
  const personal = db.prepare(`SELECT d.*, o.payment_status FROM order_days d JOIN orders o ON o.id = d.order_id WHERE d.date = ? AND d.cancelled = 0`).all(date).map(d => ({
    kind: 'personal', id: d.id, ref: `personal:${d.id}`, window: d.window, area: parse(d.address)?.area, boxes: 1, units: personalUnits(parse(d.cfg), parse(d.trace).inputs),
    current: d.bakery_id ? [{ bakeryId: d.bakery_id, boxes: 1, items: [{ entry: 0, qty: 1 }] }] : null, fixed: !!d.seller_fixed,
    locked: LOCKED.includes(d.bakery_state) || d.stage >= 1, hold: !!d.safety_hold, paid: !/failed|refunded/.test(d.payment_status || '')
  }));
  const business = db.prepare(`SELECT d.*, o.payment_status FROM business_days d JOIN business_orders o ON o.id = d.order_id WHERE d.date = ? AND d.cancelled = 0`).all(date).map(d => {
    const alloc = parse(d.allocation);
    return {
      kind: 'business', id: d.id, ref: `business:${d.id}`, window: d.window, area: parse(d.delivery)?.area, boxes: d.people, units: businessUnits(parse(d.lines), parse(d.specials)),
      current: Array.isArray(alloc) && alloc.length ? alloc : null, fixed: !!d.seller_fixed,
      locked: LOCKED.includes(d.bakery_state) || d.stage >= 1, hold: false, paid: !/failed|refunded/.test(d.payment_status || '')
    };
  });
  return [...personal, ...business];
}

/* Capacity left: `left` per bakery for the day; `win` per bakery per window, only for bakeries with window limits. */
const room = (left, win, id, window) => Math.min(left[id], win[id]?.[window] ?? Infinity);
function use(left, win, id, window, boxes) {
  left[id] -= boxes;
  if (win[id]?.[window] != null) win[id][window] -= boxes;
}

/** Allocate one delivery, in full, to the nearest bakery able to take it. Mutates `left` and `win`. */
function place(row, allBakeries, left, win = {}) {
  /* Nearest to this delivery's area first (MB-PRD-001 §10, MB-DLV-001 §7). */
  const bakeries = servingBakeries(allBakeries, row.area);
  const single = bakeries.find(b => room(left, win, b.id, row.window) >= row.boxes && row.units.every(u => canMake(b, u)));
  if (single) {
    use(left, win, single.id, row.window, row.boxes);
    return [{ bakeryId: single.id, boxes: row.boxes, items: row.units.map(u => ({ entry: u.entry, qty: u.qty })) }];
  }
  /* Never split between bakeries (client, 9 Dec 2026): no single bakery, no allocation; Operations is alerted. */
  return null;
}

/**
 * Plan a date's allocation without writing it. `extra` are deliveries not yet saved
 * (an order being placed). `keep` keeps every still-valid allocation (after Final Allocation).
 */
export function planAllocation(date, { extra = [], keep = false, exclude = [] } = {}) {
  const bakeries = bakeriesFor(date);
  const byId = Object.fromEntries(bakeries.map(b => [b.id, b]));
  const left = Object.fromEntries(bakeries.map(b => [b.id, b.capacity]));
  /* Capacity per delivery window, for bakeries that have one (MB-B2B-001 §9, DLV §7). */
  const win = Object.fromEntries(bakeries.filter(b => b.windowCapacity).map(b => [b.id, { ...b.windowCapacity }]));
  const rows = [...dayDemand(date).filter(r => !exclude.includes(r.ref)), ...extra];
  const valid = r => r.current && r.current.every(p => byId[p.bakeryId] && p.items.every(it => { const u = r.units.find(x => x.entry === it.entry); return !u || canMake(byId[p.bakeryId], u); }));
  const result = new Map();
  /* Started orders stay where they are and use up that bakery's capacity. */
  for (const r of rows) {
    /* The seller shown at checkout stays the seller (it issued the invoice) while it can still make the order. */
    if (r.locked || ((keep || r.fixed) && valid(r))) {
      (r.current || []).forEach(p => { if (p.bakeryId in left) use(left, win, p.bakeryId, r.window, p.boxes); });
      result.set(r.ref, { row: r, parts: r.current, kept: true });
    }
  }
  const open = rows.filter(r => !result.has(r.ref));
  const options = r => servingBakeries(bakeries, r.area).filter(b => r.units.every(u => canMake(b, u))).length;
  /* Orders already accepted keep their reservation; a new order only fits in what is left. Then most constrained first. */
  const isNew = r => (r.ref.startsWith('new:') ? 1 : 0);
  open.sort((a, b) => isNew(a) - isNew(b) || options(a) - options(b) || b.boxes - a.boxes || a.ref.localeCompare(b.ref));
  for (const r of open) {
    if (r.hold || !r.paid) { result.set(r.ref, { row: r, parts: null, skipped: r.hold ? 'Safety hold' : 'Payment not confirmed' }); continue; }
    result.set(r.ref, { row: r, parts: place(r, bakeries, left, win) });
  }
  return { bakeries, left, win, result: [...result.values()] };
}

/** Production capacity left per delivery window (DLV §8): after the date's current plan, the boxes
    the active bakeries can still take in each window — daily effective capacity and, where a bakery
    has one, its window capacity. One plan per date. */
export function productionRoom(date, windows) {
  const { bakeries, left, win } = planAllocation(date);
  return Object.fromEntries(windows.map(w => [w, bakeries.reduce((t, b) => t + Math.max(0, room(left, win, b.id, w)), 0)]));
}

/** Capacity reservation at order / edit time (DLV §8): throws when the morning could no longer be allocated.
    Each extra may carry its `window`, so bakery window capacity is respected too (without it only daily capacity is checked). */
export function assertAllocatable(date, extra, { exclude = [], seller = null } = {}) {
  /* A change to a paid order stays with its seller: the whole order is made by one bakery (client, 9 Dec 2026). */
  if (seller) {
    const r = { ...extra[0], ref: 'new:0', locked: false, hold: false, paid: true, fixed: true,
      current: [{ bakeryId: seller, boxes: extra[0].boxes, items: extra[0].units.map(u => ({ entry: u.entry, qty: u.qty })) }] };
    const failures = plan => plan.result.filter(x => !x.parts && !x.skipped).length;
    const plan = planAllocation(date, { extra: [r], exclude });
    const b = plan.bakeries.find(x => x.id === seller);
    const ok = b && servingBakeries(plan.bakeries, r.area).some(x => x.id === seller) && r.units.every(u => canMake(b, u))
      && room(plan.left, plan.win, seller, r.window) >= 0 && failures(plan) <= failures(planAllocation(date, { exclude }));
    if (!ok) throw bad('seller_cannot', `Your bakery can't prepare this change for ${prettyDate(date)}. Each order is made in full by one bakery, so please keep the current order for that morning or try a smaller change.`, { date });
    return;
  }
  const rows = extra.map((e, i) => ({ ...e, ref: `new:${i}`, current: null, locked: false, hold: false, paid: true }));
  /* An edit plans the new version of the delivery in place of its current one. */
  const plan = planAllocation(date, { extra: rows, exclude });
  const failed = plan.result.filter(r => rows.some(x => x.ref === r.row.ref) && !r.parts);
  if (failed.length) throw bad('capacity_full', `Our partner bakeries are fully booked for ${prettyDate(date)}. Please choose another morning.`, { date });
}

/**
 * The seller of a new order, chosen before payment (client, 9 Dec 2026). The order is offered to the closest bakery
 * serving the delivery address, then the next closest: the first that can take the WHOLE order (every morning, every
 * box, capacity, windows, allergy and dietary needs, availability) is the seller. A bakery's capacity and availability
 * in Admin are its standing answer. Orders already accepted keep their place. The order is never split.
 * If no bakery can take it all, nothing is charged: the morning(s) stopping the closest best bakery are named as
 * unavailable, with available dates instead (capacity_full, details { date, dates, alternatives }).
 * rows: [{ kind, date, window, area, boxes, units }] -> the parts of each row (same order).
 */
export function pickSellers(rows) {
  const asParts = (r, id) => [{ bakeryId: id, boxes: r.boxes, items: r.units.map(u => ({ entry: u.entry, qty: u.qty })) }];
  const failures = plan => plan.result.filter(x => !x.parts && !x.skipped).length;
  const baseline = new Map();
  const base = date => { if (!baseline.has(date)) baseline.set(date, failures(planAllocation(date))); return baseline.get(date); };
  const fits = (r, id) => {
    if (closedReason(r.date)) return false;
    const extra = { ...r, ref: 'new:0', current: asParts(r, id), fixed: true, locked: false, hold: false, paid: true };
    const plan = planAllocation(r.date, { extra: [extra] });
    const b = plan.bakeries.find(x => x.id === id);
    if (!b || !servingBakeries(plan.bakeries, r.area).some(x => x.id === id) || !r.units.every(u => canMake(b, u))) return false;
    if (room(plan.left, plan.win, id, r.window) < 0) return false;
    return failures(plan) <= base(r.date);
  };
  const area = rows[0].area;
  const candidates = [...new Map(rows.flatMap(r => servingBakeries(bakeriesFor(r.date), r.area)).map(b => [b.id, b])).values()]
    .sort((a, b) => distanceTo(a, area) - distanceTo(b, area));
  const one = candidates.find(b => rows.every(r => fits(r, b.id)));
  if (one) return rows.map(r => asParts(r, one.id));

  /* Unavailable: the closest bakery able to take most of the order; the mornings it can't take, and other dates it can. */
  const best = candidates.map(b => ({ b, ok: rows.filter(r => fits(r, b.id)) })).sort((x, y) => y.ok.length - x.ok.length)[0];
  const blocked = best?.ok.length ? rows.filter(r => !best.ok.includes(r)) : rows;
  const taken = new Set(rows.map(r => r.date));
  /* Other dates: with the bakery already able to take the rest of the order, else any bakery serving the address that day. */
  const tryOn = (r, d) => (best?.ok.length ? [best.b] : servingBakeries(bakeriesFor(d), r.area));
  const alternatives = orderableDates(new Date(), 14).map(isoDate)
    .filter(d => !taken.has(d) && blocked.every(r => tryOn(r, d).some(b => fits({ ...r, date: d }, b.id))))
    .slice(0, 3);
  const names = blocked.map(r => prettyDate(r.date));
  const what = names.length === 1 ? `${names[0]} is` : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} are`;
  const instead = alternatives.length ? ` Available instead: ${alternatives.map(prettyDate).join(', ')}.` : '';
  throw bad('capacity_full', `${what} unavailable: no partner bakery near this address can prepare the full order${rows.length > 1 && best?.ok.length ? ' together with your other mornings' : ''}.${instead} Please choose another date.`,
    { date: blocked[0].date, dates: blocked.map(r => r.date), alternatives });
}

/** Re-run the provisional allocation after an order changes (before the cutoff only). */
export function reallocateProvisional(dates) {
  for (const date of new Set(dates)) {
    if (cutoffFor(date) <= new Date()) continue;
    try { allocate(date, { final: false }); } catch (e) { console.error('[allocation]', e); }
  }
}
export const isFinal = date => !!db.prepare('SELECT 1 FROM settings WHERE key = ?').get(`final:${date}`);

/** Write an allocation. Provisional before the cutoff; Final at the cutoff (or after it). */
export function allocate(date, { final = cutoffFor(date) <= new Date() } = {}) {
  const already = parse(db.prepare('SELECT value FROM settings WHERE key = ?').get(`final:${date}`)?.value ?? null);
  const plan = planAllocation(date, { keep: !!already });
  const before = plan.result.map(r => ({ ref: r.row.ref, bakeries: (r.row.current || []).map(p => p.bakeryId).sort().join(',') }));
  tx(() => {
    for (const { row, parts, kept, skipped } of plan.result) {
      if (kept) continue;
      if (!parts) {
        raiseException({ ref: row.ref, kind: skipped ? (skipped === 'Safety hold' ? 'Dietary/Allergy Issue' : 'Payment Issue') : 'Capacity Issue',
          note: skipped ? `${skipped}: not allocated for ${date}` : `No eligible bakery capacity on ${date}`, owner: 'Operations', action: skipped ? 'Resolve before production' : 'Contact the customer; reallocate or refund' });
        /* The old provisional bakery must not prepare it (MB-BKY-001 §3, MB-OPS-001 §2); started orders are never touched. */
        if (!row.locked && row.kind === 'personal') db.prepare("UPDATE order_days SET bakery_id = NULL, bakery_state = NULL, part_states = NULL WHERE id = ? AND stage = 0 AND (bakery_state IS NULL OR bakery_state = 'Confirmed')").run(row.id);
        if (!row.locked && row.kind === 'business') db.prepare("UPDATE business_days SET allocation = NULL, bakery_state = NULL, part_states = NULL WHERE id = ? AND stage = 0 AND (bakery_state IS NULL OR bakery_state = 'Confirmed')").run(row.id);
        continue;
      }
      if (row.kind === 'personal') db.prepare('UPDATE order_days SET bakery_id = ? WHERE id = ?').run(parts[0].bakeryId, row.id);
      else db.prepare('UPDATE business_days SET allocation = ? WHERE id = ?').run(json(parts), row.id);
    }
    /* A bakery whose plan changed must confirm it again (MB-OPS-001 §4). */
    const changed = new Set();
    for (const r of plan.result) {
      const now = (r.parts || []).map(p => p.bakeryId).sort().join(',');
      const was = before.find(b => b.ref === r.row.ref).bakeries;
      if (now !== was) [...now.split(','), ...was.split(',')].filter(Boolean).forEach(id => changed.add(Number(id)));
    }
    for (const id of changed) db.prepare(`UPDATE bakery_plans SET status = 'Changed, confirm again', updated_at = datetime('now') WHERE bakery_id = ? AND date = ? AND status = 'Confirmed'`).run(id, date);
    /* MB-PRD-001 §11: once the bakery is final, the customer sees "Prepared by [Partner Bakery]" — once per morning. */
    if (final) {
      const names = Object.fromEntries(db.prepare('SELECT id, name FROM bakeries').all().map(b => [b.id, b.name]));
      for (const { row, parts } of plan.result) {
        if (!parts?.length) continue;
        const owner = db.prepare(`SELECT d.order_id, o.user_id FROM ${row.kind === 'personal' ? 'order_days d JOIN orders o' : 'business_days d JOIN business_orders o'} ON o.id = d.order_id WHERE d.id = ?`).get(row.id);
        if (!owner) continue;
        const ref = `${owner.order_id}:${date}`;
        if (alreadyNotified(owner.user_id, ref, 'prepared_by')) continue;
        const who = [...new Set(parts.map(p => names[p.bakeryId]).filter(Boolean))].join(' & ');
        notify(owner.user_id, ref, 'prepared_by', `Your breakfast for ${prettyDate(date)} will be prepared by ${who}.`);
      }
    }
    const failed = plan.result.filter(r => !r.parts).length;
    const key = final ? `final:${date}` : `provisional:${date}`;
    db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`)
      .run(key, json({ at: new Date().toISOString(), failed }));
  });
  return { date, final, allocations: plan.result.map(r => ({ kind: r.row.kind, id: r.row.id, boxes: r.row.boxes, allocated: !!r.parts, parts: r.parts || null, skipped: r.skipped || null })) };
}
