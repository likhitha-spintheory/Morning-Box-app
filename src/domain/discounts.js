import { deliveryFeeFor } from './standards.js';
/* ---------- Launch discounts (Morning Box Launch Discount Requirements v1.0, 25 Nov 2026) ----------
   One module for the app and the server, so the price shown is the price charged.

   Automatic discounts, decided per delivery day:
   - First order: 50% on the first scheduled delivery day of the customer's first order (personal or business).
   - Multi-day:   by the number of ordered delivery days in the order (not the calendar span).
   - Volume:      Business only, by the number of breakfasts on that day.
   Only the highest eligible automatic discount applies to a day; percentages are never added (§04).
   Discounts apply to breakfast charges only (delivery is included and never discounted).

   Promotional codes (§05) are set up in Admin. A code is a percentage or a fixed AED amount.
   - Combinable: it applies after the automatic discount (a percentage of what is left; a fixed amount
     taken from the first days onward).
   - Not combinable: the order gets either the automatic discounts or the code, whichever saves more.

   The admin settings below are the defaults; applyDiscounts() replaces them with the saved ones.
   Each ordered day keeps a "basis" (what it qualified for when ordered), so a later edit of that day
   re-prices it with the same discounts. Cancelling some days re-calculates the multi-day discount of the
   days left (cancelEffect) and the refund is reduced by what those days lose (client decision, 30 Nov 2026).
   Amounts are in AED with two decimals. */

export const DISCOUNTS = {
  firstOrder: { enabled: true, pct: 0.5, personal: true, business: true },
  multiDay: {
    enabled: true, personal: true, business: true,
    tiers: [{ min: 21, pct: 0.2 }, { min: 10, pct: 0.15 }, { min: 5, pct: 0.1 }, { min: 3, pct: 0.05 }]
  },
  volume: {
    enabled: true, business: true,
    tiers: [{ min: 100, pct: 0.2 }, { min: 50, pct: 0.15 }, { min: 25, pct: 0.1 }, { min: 10, pct: 0.05 }]
  },
  /* Promo codes as a whole; each code can also be switched on or off. */
  promo: { enabled: true }
};

/** AED with two decimals (fils), without floating-point dust. */
export const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
/** "46" or "19.50" for display. */
export const aed = n => { const r = round2(n); return Number.isInteger(r) ? r.toLocaleString('en-AE') : r.toLocaleString('en-AE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };

const clone = v => JSON.parse(JSON.stringify(v));
export const DEFAULT_DISCOUNTS = clone(DISCOUNTS);
export const discountsSnapshot = () => clone(DISCOUNTS);

const cleanTiers = (list, fallback) => (Array.isArray(list)
  ? list.filter(t => Number.isInteger(t?.min) && t.min > 0 && Number.isFinite(t?.pct) && t.pct > 0 && t.pct < 1)
    .sort((a, b) => b.min - a.min).map(t => ({ min: t.min, pct: t.pct }))
  : fallback);

/** Replace the settings in place (the saved Admin settings, or the config the server sends the app). */
export function applyDiscounts(d) {
  if (!d || typeof d !== 'object') return;
  const bool = (v, f) => (typeof v === 'boolean' ? v : f);
  const f = d.firstOrder || {}, m = d.multiDay || {}, v = d.volume || {};
  DISCOUNTS.promo.enabled = bool(d.promo?.enabled, DISCOUNTS.promo.enabled);
  Object.assign(DISCOUNTS.firstOrder, {
    enabled: bool(f.enabled, DISCOUNTS.firstOrder.enabled),
    pct: Number.isFinite(f.pct) && f.pct > 0 && f.pct <= 1 ? f.pct : DISCOUNTS.firstOrder.pct,
    personal: bool(f.personal, DISCOUNTS.firstOrder.personal), business: bool(f.business, DISCOUNTS.firstOrder.business)
  });
  Object.assign(DISCOUNTS.multiDay, {
    enabled: bool(m.enabled, DISCOUNTS.multiDay.enabled),
    personal: bool(m.personal, DISCOUNTS.multiDay.personal), business: bool(m.business, DISCOUNTS.multiDay.business),
    tiers: cleanTiers(m.tiers, DISCOUNTS.multiDay.tiers)
  });
  Object.assign(DISCOUNTS.volume, {
    enabled: bool(v.enabled, DISCOUNTS.volume.enabled), business: bool(v.business, DISCOUNTS.volume.business),
    tiers: cleanTiers(v.tiers, DISCOUNTS.volume.tiers)
  });
}

const tierPct = (tiers, n) => tiers.find(t => n >= t.min)?.pct || 0;
/** Multi-day rate for an order with `days` delivery days ('personal' | 'business'). */
export const multiDayPct = (kind, days) => (DISCOUNTS.multiDay.enabled && DISCOUNTS.multiDay[kind] ? tierPct(DISCOUNTS.multiDay.tiers, days) : 0);
/** Business volume rate for `boxes` breakfasts on one day. */
export const volumePct = (kind, boxes) => (kind === 'business' && DISCOUNTS.volume.enabled && DISCOUNTS.volume.business ? tierPct(DISCOUNTS.volume.tiers, boxes) : 0);
/** First-order rate for this kind of order, when the customer is eligible. */
export const firstOrderPct = (kind, eligible) => (eligible && DISCOUNTS.firstOrder.enabled && DISCOUNTS.firstOrder[kind] ? DISCOUNTS.firstOrder.pct : 0);

export const LABELS = { first: 'First-order discount', multi: 'Multi-day discount', volume: 'Volume discount', promo: 'Promo code' };
const pctText = p => `${Math.round(p * 1000) / 10}%`;

/**
 * Price one delivery day from its basis.
 * basis: { first: pct, multi: pct, auto: bool, promo: { code, type: 'percent'|'fixed', value, combinable, maxDiscount? } | null, promoFixed: AED for this day }
 * Returns { gross, discount, total, lines: [{ kind, label, pct?, amount }] } in whole dirhams.
 */
export function priceDay(basis, gross, { kind = 'personal', boxes = 1 } = {}) {
  const g = Math.max(0, round2(gross));
  const b = basis || {};
  const lines = [];
  let left = g;
  if (b.auto !== false) {
    const cands = [['first', b.first || 0], ['multi', b.multi || 0], ['volume', volumePct(kind, boxes)]].filter(c => c[1] > 0);
    const best = cands.sort((x, y) => y[1] - x[1])[0];
    if (best) {
      const amount = Math.min(left, round2(g * best[1]));
      if (amount > 0) { lines.push({ kind: best[0], label: LABELS[best[0]], pct: best[1], amount }); left = round2(left - amount); }
    }
  }
  const p = b.promo;
  if (p) {
    const amount = Math.min(left, p.type === 'percent' ? round2(left * p.value) : round2(b.promoFixed || 0));
    if (amount > 0) { lines.push({ kind: 'promo', label: `${LABELS.promo} ${p.code}`, pct: p.type === 'percent' ? p.value : undefined, amount }); left = round2(left - amount); }
  }
  return { gross: g, discount: round2(g - left), total: left, lines };
}

/** A priced day plus its delivery fee (Launch Delivery Requirements): `food` is after discounts, `total` is what the
    day costs, food + delivery. The fee follows the food subtotal before discounts and is never discounted. */
export function withDelivery(r, applies = true) {
  const fee = applies ? deliveryFeeFor(r.gross) : 0;   // orders placed before the fee existed never get one
  return { ...r, food: r.total, fee, total: round2(r.total + fee) };
}

/** The basis for every day of a new order, sorted by date. days: [{ date, gross, boxes }]. */
function bases(kind, days, firstEligible, promo, auto) {
  const order = [...days].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const first = firstOrderPct(kind, firstEligible);
  const multi = multiDayPct(kind, days.length);
  return order.map((d, i) => ({ date: d.date, basis: { first: i === 0 ? first : 0, multi, auto, promo: promo || null, promoFixed: 0, delivery: true } }));
}

/** Spread a fixed AED promo over the days in date order, after their automatic discounts.
    `maxDiscount` caps a percentage promo for the whole order the same way. */
function spreadFixed(list, days, kind, amount) {
  let rest = round2(amount);
  for (const x of list) {
    const d = days.find(y => y.date === x.date);
    const before = priceDay({ ...x.basis, promo: null }, d.gross, { kind, boxes: d.boxes }).total;
    const take = Math.min(before, rest);
    x.basis.promoFixed = take; rest = round2(rest - take);
  }
}

/** Percentage promo with an order cap: turn it into a fixed amount equal to the capped saving. */
function capPercent(list, days, kind, promo) {
  const uncapped = round2(list.reduce((t, x) => {
    const d = days.find(y => y.date === x.date);
    const r = priceDay(x.basis, d.gross, { kind, boxes: d.boxes });
    return t + (r.lines.find(l => l.kind === 'promo')?.amount || 0);
  }, 0));
  if (!(promo.maxDiscount > 0) || uncapped <= promo.maxDiscount) return;
  list.forEach(x => { x.basis.promo = { ...promo, type: 'fixed', value: promo.maxDiscount }; });
  spreadFixed(list, days, kind, promo.maxDiscount);
}

function build(kind, days, firstEligible, promo, auto) {
  const list = bases(kind, days, firstEligible, promo, auto);
  if (promo?.type === 'fixed') spreadFixed(list, days, kind, promo.value);
  else if (promo?.type === 'percent') capPercent(list, days, kind, promo);
  const priced = list.map(x => {
    const d = days.find(y => y.date === x.date);
    return withDelivery({ date: x.date, basis: x.basis, ...priceDay(x.basis, d.gross, { kind, boxes: d.boxes }) });
  });
  const sum = k => round2(priced.reduce((t, d) => t + d[k], 0));
  return { days: priced, gross: sum('gross'), discount: sum('discount'), food: sum('food'), fee: sum('fee'), total: sum('total') };
}

/**
 * Price a whole new order.
 * kind: 'personal' | 'business'; days: [{ date, gross, boxes }]; firstEligible: the customer has no earlier order;
 * promo: a validated code ({ code, type, value, combinable, maxDiscount, minOrder }) or null.
 * Returns { days: [{ date, basis, gross, discount, total, lines }], gross, discount, total, promo: { applied, reason } }.
 */
export function priceOrder(kind, days, { firstEligible = false, promo = null } = {}) {
  const autoOnly = build(kind, days, firstEligible, null, true);
  if (!promo || !DISCOUNTS.promo.enabled) return { ...autoOnly, promo: null };
  if (promo.minOrder > 0 && autoOnly.gross < promo.minOrder) return { ...autoOnly, promo: { applied: false, code: promo.code, reason: `This code needs an order of at least AED ${promo.minOrder}.` } };
  if (promo.combinable) {
    const r = build(kind, days, firstEligible, promo, true);
    return { ...r, promo: { applied: r.discount > autoOnly.discount, code: promo.code, reason: r.discount > autoOnly.discount ? null : 'This code doesn’t lower this order’s price.' } };
  }
  const promoOnly = build(kind, days, firstEligible, promo, false);
  if (promoOnly.discount > autoOnly.discount) return { ...promoOnly, promo: { applied: true, code: promo.code, reason: null, replaces: autoOnly.discount > 0 } };
  return { ...autoOnly, promo: { applied: false, code: promo.code, reason: 'Your current discount saves more than this code, so we kept it. Codes can’t be combined with other discounts.' } };
}

/** Totals by kind of discount for an order summary: [{ kind, label, amount, pct? }] (pct only when every day had the same rate). */
export function discountSummary(days) {
  const by = new Map();
  for (const d of days) for (const l of d.lines || []) {
    const key = l.kind === 'promo' ? l.label : l.kind;
    const cur = by.get(key) || { kind: l.kind, label: l.label, amount: 0, pcts: new Set() };
    cur.amount = round2(cur.amount + l.amount); cur.pcts.add(l.pct);
    by.set(key, cur);
  }
  const order = ['first', 'multi', 'volume', 'promo'];
  return [...by.values()].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))
    .map(x => ({ kind: x.kind, label: x.pcts.size === 1 && [...x.pcts][0] ? `${x.label} (${pctText([...x.pcts][0])})` : x.label, amount: x.amount }));
}

/** One line for a day: "First-order discount 50%" etc. */
export const dayDiscountText = lines => (lines || []).map(l => `${l.label}${l.pct ? ` ${pctText(l.pct)}` : ''}`).join(' + ');
export { pctText };

/**
 * Partial cancellation (client decision, 30 Nov 2026): the multi-day discount of the days left is
 * re-calculated for their new number, and the refund of the cancelled day is reduced by what they lose.
 * days: every day of the order, [{ date, gross, boxes, basis, total, discount, fee, refund, cancelled }]
 * (total = what the day costs now, including its delivery fee `fee`, which is refunded in full). Returns { refund, clawback, changes: [{ date, total, discount, lines, basis }] }.
 * Days already refunded keep their price. The clawback never exceeds the cancelled day's refund
 * (nothing is charged on a cancellation); when it would, each day's increase is scaled down.
 */
export function cancelEffect(kind, days, date) {
  const day = days.find(d => d.date === date);
  const due = round2(Math.max(0, (day?.total || 0) - (day?.refund || 0)));
  const left = days.filter(d => d.date !== date && !d.cancelled);
  const rate = multiDayPct(kind, left.length);
  const raised = left.filter(d => d.basis && d.basis.auto !== false && (d.basis.multi || 0) > rate && !(d.refund > 0)).map(d => {
    const basis = { ...d.basis, multi: Math.min(d.basis.multi || 0, rate) };
    const r = priceDay(basis, d.gross, { kind, boxes: d.boxes });
    const fee = d.fee || 0;
    return { date: d.date, basis, before: d.total, ...r, fee, total: round2(r.total + fee), up: round2(r.total + fee - d.total) };
  }).filter(x => x.up > 0);
  const wanted = round2(raised.reduce((t, x) => t + x.up, 0));
  if (!wanted) return { refund: due, clawback: 0, changes: [] };
  const scale = wanted > due ? due / wanted : 1;
  let taken = 0;
  const changes = raised.map((x, i) => {
    const up = i === raised.length - 1 ? round2(Math.min(due, wanted) - taken) : round2(x.up * scale);
    taken = round2(taken + up);
    if (scale === 1) return { date: x.date, total: x.total, discount: x.discount, lines: x.lines, basis: x.basis };
    /* Only part of the loss can come off this refund: the day keeps the rest of its discount. */
    const total = round2(x.before + up), discount = round2(x.gross + x.fee - total);
    const lines = discount > 0 ? [{ kind: 'multi', label: LABELS.multi, amount: discount }] : [];
    return { date: x.date, total, discount, lines, basis: x.basis };
  });
  return { refund: round2(due - taken), clawback: taken, changes };
}

/** Cancelling several days one after another (e.g. "Cancel whole order"): the total refund. */
export function cancelManyEffect(kind, days, dates) {
  let cur = days.map(d => ({ ...d }));
  let refund = 0, clawback = 0;
  for (const date of dates) {
    const e = cancelEffect(kind, cur, date);
    refund = round2(refund + e.refund); clawback = round2(clawback + e.clawback);
    cur = cur.map(d => {
      if (d.date === date) return { ...d, cancelled: true, refund: round2((d.refund || 0) + e.refund) };
      const c = e.changes.find(x => x.date === d.date);
      return c ? { ...d, total: c.total, discount: c.discount, basis: c.basis } : d;
    });
  }
  return { refund, clawback };
}
