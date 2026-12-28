import { Router } from 'express';
import { db, json, parse, tx } from './db.js';
import { requireUser, userPayload } from './auth.js';
import * as rules from './rules.js';
import { notify } from './notify.js';
import { newOrderId } from './personal.js';
import { startCheckout, registerCheckoutHandler, recordPayment, queueRefund, demoRef } from './payments.js';
import { sendBusinessOrderEmail } from './mail.js';
import { invoiceParties } from './invoice.js';
import { invoicesOf, sellersView, issueAndEmailOrder, syncOrderInvoices } from './sellerInvoice.js';
import { geoCheck, geoCheckChange } from './geo.js';
import { SUPPLIER, VAT_RATE } from './company.js';
import { DELIVERY_WINDOWS, areaFor } from '../src/domain/standards.js';
import { recipeById, describe } from '../src/domain/recipes.js';

import { assertAllocatable, businessUnits, reallocateProvisional, isFinal, pickSellers } from './allocation.js';
import { dubaiTodayIso, PRICING } from '../src/domain/standards.js';
import { discountOrder, recordPromo, repriceDay, cancelDayDiscounts } from './discounts.js';
import { dayDiscountText, withDelivery, aed } from '../src/domain/discounts.js';
const { raiseException } = rules;
const { ApiError, bad, assertOrderable, assertEditable, assertCapacity, buildBusinessDay, validateBusinessDelivery, emailOk, plain, isIsoDate } = rules;
const idemKey = v => (typeof v === 'string' && /^[\w-]{8,64}$/.test(v) ? v : null);

/* Supplier details printed on the tax invoice (UAE FTA): see server/company.js. */

export const businessRouter = Router();
businessRouter.use(requireUser);

/* Saved plans (MB-FLW-001 §18): a deliberate, named template — never a subscription. */
db.exec(`CREATE TABLE IF NOT EXISTS business_plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  plan TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);

const windowOk = w => DELIVERY_WINDOWS.some(x => x.id === w);
/** Columns added by later migrations are read defensively. */
const dayColumns = () => db.prepare("PRAGMA table_info('business_days')").all().map(c => c.name);
const bakeryName = id => db.prepare('SELECT name FROM bakeries WHERE id = ?').get(id)?.name;

/* MB-FLW-001 §16 asked for Company Name and Business Email. Since "Group & Business Breakfast" is also for family
   and friends (client decision, Nov 2026), both are optional: an email, if given, must be valid, and without one the
   confirmation goes to the email the customer signs in with. */
businessRouter.post('/account', (req, res) => {
  const { company } = req.body;
  const email = typeof req.body.email === 'string' ? req.body.email.trim() : '';
  if (email && !emailOk(email)) throw bad('email_invalid', 'Enter a valid email, or leave it empty.');
  const u = db.prepare('SELECT email, login_email FROM users WHERE id = ?').get(req.userId) || {};
  db.prepare(`INSERT INTO business_accounts (user_id, company, email) VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET company = excluded.company, email = excluded.email`).run(req.userId, plain(company, 120), email || u.login_email || u.email || '');
  res.json(userPayload(req.userId));
});

function bakeriesOf(allocation) {
  const parts = parse(allocation);
  return Array.isArray(parts) ? [...new Set(parts.map(p => bakeryName(p.bakeryId)).filter(Boolean))] : [];
}

function serialize(o) {
  const days = db.prepare('SELECT * FROM business_days WHERE order_id = ? ORDER BY date').all(o.id);
  const contact = parse(days[0]?.delivery) || {};
  const sellerInv = invoicesOf('business', o.id);
  return {
    id: o.id, createdAt: o.created_at, company: parse(o.invoice)?.orderType === 'family' ? '' : o.company, email: o.email,
    orderType: parse(o.invoice)?.orderType || (o.company ? 'business' : null),
    contact: { name: contact.contact, mobile: contact.mobile }, invoice: parse(o.invoice), mode: parse(o.invoice)?.mode || 'mix',
    total: Math.round(days.filter(d => !d.cancelled).reduce((t, d) => t + d.total, 0) * 100) / 100, paid: o.total, promoCode: o.promo_code || null,
    days: days.map(d => ({
      date: d.date, people: d.people, lines: parse(d.lines), specials: parse(d.specials), window: d.window,
      delivery: parse(d.delivery), cancelled: !!d.cancelled, total: d.total, gross: d.gross, discount: d.discount, deliveryFee: d.delivery_fee || 0, invoices: sellerInv[d.date] || [],
      discountBasis: parse(d.discount_basis),
      discountLines: parse(d.discount_lines) || (d.discount ? [{ kind: 'volume', label: 'Volume discount', amount: d.discount }] : []),
      refund: d.cancelled ? (d.refund || d.total) : (d.refund || 0),
      problem: ['Failed', 'Not Fulfilled'].includes(d.delivery_state) && d.stage < 3 ? d.delivery_state : null,
      stage: d.cancelled ? -1 : d.stage,
      bakeries: isFinal(d.date) ? bakeriesOf(d.allocation) : [],
      deliveredAt: d.delivered_at ?? null, deliveryPoint: d.delivery_point ?? null, recipientType: d.recipient_type ?? null,
      lateNote: !d.cancelled && d.stage < 3 ? d.late_note || null : null,
      editable: !d.cancelled && d.stage === 0 && rules.isEditable(d.date)
    }))
  };
}
function own(userId, id) {
  const o = db.prepare('SELECT * FROM business_orders WHERE id = ? AND user_id = ?').get(id, userId);
  if (!o) throw new ApiError(404, 'not_found', 'Order not found.');
  return o;
}
function ownDay(o, date) {
  const d = db.prepare('SELECT * FROM business_days WHERE order_id = ? AND date = ?').get(o.id, date);
  if (!d) throw new ApiError(404, 'not_found', 'That date is not part of this order.');
  return d;
}

businessRouter.get('/orders', (req, res) => {
  res.json(db.prepare('SELECT * FROM business_orders WHERE user_id = ? ORDER BY created_at DESC').all(req.userId).map(serialize));
});
businessRouter.get('/orders/:id', (req, res) => res.json(serialize(own(req.userId, req.params.id))));

/** Quote without saving — same pricing as the order endpoint. */
businessRouter.post('/quote', (req, res) => {
  const input = Array.isArray(req.body.days) ? req.body.days : [];
  if (!input.length || input.length > 28) throw bad('days_invalid', 'Quote between 1 and 28 days.');
  const days = input.map(d => {
    if (d?.date !== undefined && !isIsoDate(d.date)) throw bad('date_invalid', 'Invalid date.');
    return { date: d.date, ...buildBusinessDay(d) };
  });
  const priced = discountOrder(req.userId, 'business', days.map(d => ({ date: d.date, gross: d.gross, boxes: d.people })), req.body.promoCode);
  const out = days.map(d => { const p = priced.days.find(x => x.date === d.date); return { ...d, discount: p.discount, deliveryFee: p.fee, total: p.total, discountLines: p.lines }; });
  res.json({ days: out, total: priced.total, deliveryFees: priced.fee, promo: priced.promo });
});

/** Union of Special Breakfast requirements for one day (bakery eligibility, MB-BKY-001). */
const needsOf = specials => ({
  dietary: [...new Set(specials.flatMap(s => s.dietary || []))],
  allergies: [...new Set(specials.flatMap(s => s.allergies || []))]
});

/** Validates and prices a business order without saving anything. */
function prepareBusinessOrder(userId, body) {
  const acct = db.prepare('SELECT * FROM business_accounts WHERE user_id = ?').get(userId);
  if (!acct) throw bad('account_required', 'Add your company details first.');
  const days = Array.isArray(body.days) ? body.days : [];
  if (!days.length || days.length > 28) throw bad('days_invalid', 'Choose at least one date.');
  if (new Set(days.map(d => d?.date)).size !== days.length) throw bad('days_invalid', 'Each date can only appear once.');
  const built = days.map(d => {
    assertOrderable(d.date);
    if (!windowOk(d.window)) throw bad('window_invalid', 'Choose a delivery window.');
    return { date: d.date, window: d.window, delivery: validateBusinessDelivery(d.delivery), ...buildBusinessDay(d) };
  });
  const orderType = body.orderType === 'family' ? 'family' : body.orderType === 'business' ? 'business' : null;
  const inv = body.invoice || {};
  const trn = String(inv.trn || '').replace(/\D/g, '');
  if (trn && trn.length !== 15) throw bad('trn_invalid', 'A UAE TRN has 15 digits. Check it or leave it empty.');
  const invoice = {
    /* A family order gets a receipt; a tax invoice is for business / company orders. */
    wanted: orderType !== 'family' && inv.wanted !== false, orderType,
    billingName: plain(inv.billingName, 120) || (orderType === 'family' ? '' : acct.company) || plain(built[0]?.delivery?.contact, 120),
    address: plain(inv.address, 200), trn, po: plain(inv.po, 40), mode: body.mode === 'choose' ? 'choose' : 'mix'
  };
  /* Launch discounts: first order, multi-day, volume and any promo code, the best one per day (src/domain/discounts.js). */
  const priced = discountOrder(userId, 'business', built.map(b => ({ date: b.date, gross: b.gross, boxes: b.people })), body.promoCode);
  built.forEach(b => {
    const p = priced.days.find(x => x.date === b.date);
    Object.assign(b, { discount: p.discount, total: p.total, fee: p.fee, basis: p.basis, discountLines: p.lines });
  });
  const total = Math.round(built.reduce((t, b) => t + b.total, 0) * 100) / 100;
  if (body.expectedTotal !== undefined && Number(body.expectedTotal) !== total) {
    throw new ApiError(409, 'price_changed', `Your total is now AED ${aed(total)}. Please check it and pay again.`, { total });
  }
  const capacity = () => {
    built.forEach(b => assertCapacity(b.date, b.window, b.people));
    /* The seller(s) of each day, chosen before payment by delivery area (client, 9 Dec 2026). */
    return pickSellers(built.map(b => ({ kind: 'business', date: b.date, window: b.window, area: b.delivery.area, boxes: b.people, units: businessUnits(b.lines, b.specials) })));
  };
  return { acct, built, invoice, total, capacity, priced };
}

/** The company this order is for: the one entered at Delivery (a returning customer may order for another
    company), else the account's; none for a Family & friends order. */
const orderCompany = (invoice, built, acct) => (invoice.orderType === 'family' ? '' : built[0]?.delivery?.company || acct.company || '');

/** Saves a paid business order (`payment`: { provider, ref, amount }). */
function createBusinessOrder(userId, body, payment, key = null) {
  const { acct, built, invoice, total, capacity, priced } = prepareBusinessOrder(userId, body);
  if (Math.abs(total - payment.amount) > 0.001) throw new ApiError(409, 'price_changed', 'The price changed while you were paying. Your payment is being refunded. Please order again.');
  const id = newOrderId('MB-B', 'business_orders');
  const order = tx(() => {
    const sellers = capacity();
    db.prepare('INSERT INTO business_orders (id, user_id, company, email, invoice, payment_ref, total, idempotency_key, payment_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, userId, orderCompany(invoice, built, acct), acct.email, json(invoice), payment.ref || demoRef(), total, key, payment.provider === 'stripe' ? 'captured' : 'captured_demo');
    recordPayment('business', id, payment);
    const ins = db.prepare(`INSERT INTO business_days (order_id, date, window, people, lines, specials, delivery, gross, discount, total, discount_basis, discount_lines, delivery_fee, allocation, seller_fixed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`);
    built.forEach((b, i) => ins.run(id, b.date, b.window, b.people, json(b.lines), json(b.specials), json(b.delivery), b.gross, b.discount, b.total, json(b.basis), json(b.discountLines), b.fee, json(sellers[i])));
    if (priced.promo?.applied) db.prepare('UPDATE business_orders SET promo_code = ? WHERE id = ?').run(priced.promo.code, id);
    recordPromo(priced, { userId, kind: 'business', orderId: id });
    return db.prepare('SELECT * FROM business_orders WHERE id = ?').get(id);
  });
  reallocateProvisional(built.map(b => b.date));
  notify(userId, id, 'confirmed', `Business order ${id} is confirmed: ${built.length} day${built.length > 1 ? 's' : ''}, AED ${aed(total)}.`);
  sendBusinessOrderEmail(order);
  issueAndEmailOrder('business', id);
  return id;
}
registerCheckoutHandler('business_order', (userId, p, payment) => createBusinessOrder(userId, p.body, payment, p.key));

/** Who sells this order ("Sold by" before payment): same checks as placing it, nothing saved. */
businessRouter.post('/orders/sellers', (req, res) => {
  const { built, capacity } = prepareBusinessOrder(req.userId, req.body);
  const sellers = capacity();
  res.json({ days: sellersView(built.map((b, i) => ({ date: b.date, parts: sellers[i] }))) });
});

/** MVP business orders are prepaid (MB-B2B-001 §8). Capacity is validated before payment (MB-DLV-001 §8)
    and again when the paid order is saved. 201 with the order (demo mode), or 202 { checkout } to pay first. */
businessRouter.post('/orders', geoCheck, (req, res, next) => {
  const key = idemKey(req.body.idempotencyKey);
  if (key) {
    const existing = db.prepare('SELECT * FROM business_orders WHERE user_id = ? AND idempotency_key = ?').get(req.userId, key);
    if (existing) return res.status(200).json(serialize(existing));
  }
  const { acct, built, total, capacity } = prepareBusinessOrder(req.userId, req.body);
  capacity();
  startCheckout(req, {
    kind: 'business_order', payload: { body: { ...req.body, idempotencyKey: undefined }, key }, amount: total, idempotencyKey: key,
    email: acct.email, description: `Morning Box Group & Business Breakfast${acct.company ? `, ${acct.company}` : ''}, ${built.length} day${built.length > 1 ? 's' : ''}`
  }).then(r => (r.checkout
    ? res.status(202).json({ checkout: r.checkout })
    : res.status(201).json(serialize(db.prepare('SELECT * FROM business_orders WHERE id = ?').get(r.done))))).catch(next);
});

/** Edit headcount, boxes, sizes, Special Breakfasts, window and delivery until cutoff.
    Total Boxes must equal Total People (MB-B2B-001 §10). A higher total is paid first:
    without `payment` such an edit changes nothing and returns { due }. A lower total is refunded to the card. */
function editBusinessDay(userId, orderId, date, body, payment = null) {
  const o = own(userId, orderId);
  const d = ownDay(o, date);
  if (d.cancelled) throw bad('cancelled', 'This day was cancelled.');
  /* A refunded day is settled: changing it could pay back twice. */
  if ((d.refund || 0) > 0 || d.delivery_state === 'Not Fulfilled') throw bad('refunded', 'This day has already been refunded, so it can’t be changed. Contact us if you need help.');
  assertEditable(d.date, d.stage);
  const window = body.window ?? d.window;
  if (!windowOk(window)) throw bad('window_invalid', 'Choose a delivery window.');
  const delivery = body.delivery ? validateBusinessDelivery({ ...parse(d.delivery), ...body.delivery }) : parse(d.delivery);
  const built = buildBusinessDay({
    people: body.people ?? d.people,
    lines: body.lines ?? parse(d.lines),
    specials: body.specials ?? parse(d.specials)
  });
  /* The day keeps the discounts it was ordered with; the volume tier follows the new headcount. */
  const r = withDelivery(repriceDay(d.discount_basis, built.gross, { kind: 'business', boxes: built.people }), !!parse(d.discount_basis)?.delivery);
  const b = { ...built, discount: r.discount, total: r.total, fee: r.fee, discountLines: r.lines };
  const diff = Math.round((b.total - d.total) * 100) / 100;
  if (diff > 0 && !payment) return { due: diff, label: `Morning Box Business Breakfast, change to ${rules.prettyDate(d.date)}` };
  if (diff > 0 && Math.abs(payment.amount - diff) > 0.001) throw new ApiError(409, 'price_changed', 'The price of this change moved while you were paying. Your payment is being refunded. Please try again.');
  tx(() => {
    if (window !== d.window || b.people > d.people) assertCapacity(d.date, window, b.people, { excludeBusinessDay: d.id });
    /* Any change of boxes or Special Breakfasts must still be allocatable (DLV §8). */
    assertAllocatable(d.date, [{ kind: 'business', window, area: delivery.area, boxes: b.people, units: businessUnits(b.lines, b.specials) }], { exclude: [`business:${d.id}`], seller: d.seller_fixed ? (parse(d.allocation) || [])[0]?.bakeryId ?? null : null });
    db.prepare('UPDATE business_days SET window = ?, delivery = ?, people = ?, lines = ?, specials = ?, gross = ?, discount = ?, total = ?, discount_lines = ?, delivery_fee = ? WHERE id = ?')
      .run(window, json(delivery), b.people, json(b.lines), json(b.specials), b.gross, b.discount, b.total, json(b.discountLines), b.fee, d.id);
    /* Same seller, new quantities: the bakery's share is the whole changed day. */
    if (d.seller_fixed) {
      const seller = (parse(d.allocation) || [])[0]?.bakeryId;
      const units = businessUnits(b.lines, b.specials);
      if (seller) db.prepare('UPDATE business_days SET allocation = ? WHERE id = ?').run(json([{ bakeryId: seller, boxes: b.people, items: units.map(u => ({ entry: u.entry, qty: u.qty })) }]), d.id);
    }
    /* Business Breakfast is prepaid: an edit that changes the total is settled — paid before this point, or refunded. */
    if (diff !== 0) db.prepare('INSERT INTO business_payment_adjustments (business_day_id, amount) VALUES (?, ?)').run(d.id, diff);
    if (diff > 0) recordPayment('business', o.id, payment);
    if (diff < 0) queueRefund('business', o.id, -diff, `change to ${d.date}`);
  });
  reallocateProvisional([d.date]);
  if (diff !== 0) {
    notify(userId, `${o.id}:${d.date}`, diff > 0 ? 'changed' : 'refund',
      `Business breakfast on ${rules.prettyDate(d.date)} updated. AED ${aed(Math.abs(diff))} ${diff > 0 ? 'was charged' : 'will be refunded to your original payment method'}.`);
  }
  /* The bakery's invoice follows the change: credit note for the old one, a new invoice for the changed day. */
  syncOrderInvoices('business', o.id);
  return { order: o };
}
registerCheckoutHandler('business_change', (userId, p, payment) => { editBusinessDay(userId, p.orderId, p.date, p.body, payment); return p.orderId; });

/** Response: the order, or 202 { checkout } when the change costs more and must be paid first. */
businessRouter.patch('/orders/:id/days/:date', geoCheckChange(req => parse(ownDay(own(req.userId, req.params.id), req.params.date).delivery)), (req, res, next) => {
  const r = editBusinessDay(req.userId, req.params.id, req.params.date, req.body);
  if (r.order) return res.json(serialize(r.order));
  const p = { orderId: req.params.id, date: req.params.date, body: req.body };
  startCheckout(req, { kind: 'business_change', payload: p, amount: r.due, description: r.label,
    email: db.prepare('SELECT email FROM business_accounts WHERE user_id = ?').get(req.userId)?.email })
    .then(x => (x.checkout ? res.status(202).json({ checkout: x.checkout }) : res.json(serialize(own(req.userId, req.params.id))))).catch(next);
});

/** Report a problem with a business delivery (MB-OPS-001 §10) — same categories as personal orders. */
const BUSINESS_ISSUES = { 'Not delivered': 'Delivery Failed', 'Arrived late': 'Delivery Delay', 'Wrong or missing items': 'Order Accuracy', 'Allergy concern': 'Safety Incident', 'Quality issue': 'QC Failure', 'Packaging issue': 'Packaging Issue', 'Something else': 'Customer Issue' };
businessRouter.post('/orders/:id/days/:date/issue', (req, res) => {
  const o = own(req.userId, req.params.id);
  const d = ownDay(o, req.params.date);
  const kind = BUSINESS_ISSUES[req.body.reason];
  if (!kind) throw bad('issue_invalid', 'Choose what went wrong.');
  if (d.cancelled) throw bad('cancelled', 'This day was cancelled.');
  if (d.date > dubaiTodayIso() && d.stage < 2) throw bad('issue_too_early', 'You can report a problem on the morning of delivery.');
  /* Same limits as personal reports: 5 per delivery day, 20 per account per day (keeps the ops queue usable). */
  if (db.prepare('SELECT COUNT(*) AS n FROM customer_issues WHERE order_id = ? AND date = ?').get(o.id, d.date).n >= 5) {
    throw new ApiError(429, 'issue_limit', 'We already have your reports for this day. Our team will contact you, or you can message Support.');
  }
  if (db.prepare("SELECT COUNT(*) AS n FROM customer_issues WHERE user_id = ? AND created_at > datetime('now', '-1 day')").get(req.userId).n >= 20) {
    throw new ApiError(429, 'issue_limit', 'Too many reports today. Please message Support.');
  }
  const note = plain(req.body.note, 500);
  const photo = rules.cleanPhoto(req.body.photo);
  const names = (parse(d.allocation) || []).map(p => db.prepare('SELECT name FROM bakeries WHERE id = ?').get(p.bakeryId)?.name).filter(Boolean).join(' + ');
  const exceptionId = raiseException({ ref: `business:${d.id}`, kind, note: `${req.body.reason}${note ? `: ${note}` : ''} (${o.company})`, customerCategory: 'business', dedupe: false,
    owner: 'Operations', responsibleParty: names || null, action: 'Contact the business contact; decide the remedy' });
  db.prepare('INSERT INTO customer_issues (user_id, order_id, date, reason, note, exception_id, photo) VALUES (?, ?, ?, ?, ?, ?, ?)').run(req.userId, o.id, d.date, req.body.reason, note || null, exceptionId, photo);
  notify(req.userId, `${o.id}:${d.date}`, 'issue_update', 'Thanks for telling us. Our team has your report and will contact you shortly.');
  res.json(serialize(o));
});

/** Cancel one day: allowed only before its cutoff and before production starts; full refund for that day.
    Throws (via assertEditable) when the day can no longer be cancelled. */
function cancelDay(userId, o, d) {
  if (d.cancelled) return null;
  assertEditable(d.date, d.stage);
  /* Only what has not been refunded already is paid back (e.g. after a pro-rata refund), to the card, less what
     the other days lose when their multi-day discount is re-calculated for one day fewer. */
  let due = 0, clawback = 0;
  tx(() => {
    const eff = cancelDayDiscounts('business', o.id, d.date);
    due = eff.refund; clawback = eff.clawback;
    db.prepare('UPDATE business_days SET cancelled = 1, refund = ? WHERE id = ?').run(Math.round(((d.refund || 0) + due) * 100) / 100, d.id);
    if (due > 0) queueRefund('business', o.id, due, `cancelled ${d.date}`);
  });
  notify(userId, `${o.id}:${d.date}`, 'refund', `Business breakfast on ${rules.prettyDate(d.date)} is cancelled. ${due > 0 ? `AED ${aed(due)} will be refunded${clawback ? ` (AED ${aed(clawback)} less, as your other days now get a smaller multi-day discount)` : ''}.` : clawback ? 'No refund: your other days now get a smaller multi-day discount.' : 'It was already refunded.'}`);
  return due;
}

/** Cancel one day before cutoff → full refund for that day; other days unaffected. */
businessRouter.post('/orders/:id/days/:date/cancel', (req, res) => {
  const o = own(req.userId, req.params.id);
  cancelDay(req.userId, o, ownDay(o, req.params.date));
  syncOrderInvoices('business', o.id);
  res.json(serialize(o));
});

/** Cancel Order (MB-B2B-001 §10): every day still before its cutoff and not started is cancelled and
    refunded in full; days past cutoff, in progress or delivered stay as they are and are reported back. */
businessRouter.post('/orders/:id/cancel', (req, res) => {
  const o = own(req.userId, req.params.id);
  const days = db.prepare('SELECT * FROM business_days WHERE order_id = ? ORDER BY date').all(o.id);
  const cancelled = [];
  const notCancelled = [];
  let refund = 0;
  tx(() => days.forEach(d => {
    if (d.cancelled) return;
    try {
      const due = cancelDay(req.userId, o, d);
      if (due !== null) { cancelled.push(d.date); refund += due; }
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      notCancelled.push({ date: d.date, reason: e.message });
    }
  }));
  if (cancelled.length) reallocateProvisional(cancelled);
  if (cancelled.length) syncOrderInvoices('business', o.id);
  res.json({ cancelled, notCancelled, refund, order: serialize(o) });
});

/** Company / tax invoice (HTML; PDF rendering is a later step).
    Prices are VAT-inclusive; the VAT amount is shown separately (UAE FTA).
    It is titled "Tax Invoice" only once the supplier TRN (MB_TRN) is configured. */
businessRouter.get('/orders/:id/invoice', (req, res) => {
  const o = serialize(own(req.userId, req.params.id));
  const parties = invoiceParties(db.prepare('SELECT * FROM business_days WHERE order_id = ? ORDER BY date').all(o.id));
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const name = id => { const r = recipeById[id]; return r ? describe(r) : id; };
  const money = n => (Math.round(n * 100) / 100).toFixed(2);
  const vatOf = gross => gross - gross / (1 + VAT_RATE);
  const rows = o.days.map(d => `<tr><td>${esc(d.date)}${d.cancelled ? ` (cancelled, refunded AED ${esc(aed(d.refund))})` : ''}${parties.multiple && !d.cancelled ? `<br><small>Seller: ${esc(parties.sellerOf(d.date))}</small>` : ''}</td><td>${esc(d.people)}</td>
    <td>${d.lines.map(l => `${esc(name(l.recipeId))}, ${esc(l.size)} × ${esc(l.qty)}`).join('<br>')}${d.specials.length ? `<br>Special Breakfasts × ${d.specials.reduce((t, s) => t + s.qty, 0)}` : ''}</td>
    <td style="text-align:right">${d.cancelled ? '0.00' : money(d.gross)}</td><td style="text-align:right">${d.cancelled ? '0.00' : money(d.discount)}${!d.cancelled && d.discount ? `<br><small>${esc(dayDiscountText(d.discountLines))}</small>` : ''}</td><td style="text-align:right">${d.cancelled ? '0.00' : d.deliveryFee ? money(d.deliveryFee) : 'Free'}</td><td style="text-align:right">${d.cancelled ? '0.00' : money(d.total)}</td></tr>`).join('');
  const fees = o.days.filter(d => !d.cancelled).reduce((t, d) => t + (d.deliveryFee || 0), 0);
  /* B2B §8: what was paid, then each edit charge, refund and credit, so the invoice matches the money moved. */
  const dayIds = db.prepare('SELECT id, date FROM business_days WHERE order_id = ?').all(o.id);
  const settlement = [{ at: o.createdAt, label: 'Paid at order', amount: o.paid },
    ...dayIds.flatMap(d => db.prepare('SELECT amount, created_at FROM business_payment_adjustments WHERE business_day_id = ?').all(d.id)
      .map(a => ({ at: a.created_at, label: `${a.amount > 0 ? 'Charge' : 'Refund'} for change to ${d.date}`, amount: a.amount }))),
    ...o.days.filter(d => d.cancelled).map(d => ({ at: d.date, label: `Refund: ${d.date} cancelled`, amount: -d.refund })),
    ...dayIds.flatMap(d => db.prepare("SELECT type, amount, reason, created_at FROM service_recovery WHERE day_kind = 'business' AND day_id = ? AND type LIKE '%Refund'").all(d.id)
      .map(r => ({ at: r.created_at, label: `${r.type}, ${d.date}: ${r.reason}`, amount: -r.amount })))];
  const inv = o.invoice || {};
  const isTax = inv.wanted && parties.taxReady;
  const vat = vatOf(o.total);
  res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Invoice ${esc(o.id)}</title>
<style>body{font-family:Inter,Arial,sans-serif;color:#3B2D22;max-width:820px;margin:40px auto;padding:0 20px}h1{font-family:Georgia,serif;font-weight:400}table{width:100%;border-collapse:collapse;font-size:14px}td,th{border-bottom:1px solid #EADCC1;padding:8px;text-align:left;vertical-align:top}</style>
<h1>Morning Box ${isTax ? 'Tax Invoice' : inv.wanted ? 'Invoice' : 'Receipt'}</h1>
<p>${inv.wanted ? 'Invoice' : 'Receipt'} ${esc(o.id)}, ${esc(o.createdAt)} UTC</p>
${parties.html}
<p><b>Billed to:</b> ${esc(inv.billingName || o.company)}<br>Company: ${esc(o.company)}<br>Email: ${esc(o.email)}${inv.address ? `<br>${esc(inv.address)}` : ''}${inv.trn ? `<br>TRN ${esc(inv.trn)}` : ''}${inv.po ? `<br>PO number: ${esc(inv.po)}` : ''}</p>
<table><tr><th>Date</th><th>People</th><th>Breakfasts</th><th>Gross AED</th><th>Discount AED</th><th>Delivery AED</th><th>Total AED</th></tr>${rows}</table>
${o.promoCode ? `<p style="text-align:right">Promo code ${esc(o.promoCode)} applied.</p>` : ''}<p style="text-align:right">Total excluding VAT: AED ${money(o.total - vat)}<br>VAT ${Math.round(VAT_RATE * 100)}%: AED ${money(vat)}</p>
<p style="text-align:right;font-size:18px"><b>Total AED ${money(o.total)}</b></p>
${settlement.length ? `<h3>Payments &amp; adjustments</h3><table><tr><th>Date</th><th>Item</th><th style="text-align:right">AED</th></tr>${settlement.map(x => `<tr><td>${esc(x.at)}</td><td>${esc(x.label)}</td><td style="text-align:right">${money(x.amount)}</td></tr>`).join('')}</table><p style="text-align:right"><b>Net paid AED ${money(settlement.reduce((t, x) => t + x.amount, 0))}</b></p>` : ''}
<p style="font-size:12px">Prices include VAT.${PRICING.indicative ? ' Prices indicative pending final costing.' : ''}${fees ? ` Delivery fees (AED ${money(fees)}) are shown separately and are not part of the partner bakery’s price.` : ' Delivery free.'}</p>`);
});

/* ---------- Saved plans ---------- */
const SIZES = ['light', 'regular', 'large'];
const text = (v, max = 200) => String(v ?? '').trim().slice(0, max);

/** Validate a plan template exactly like an order day; dates are never stored. */
function cleanPlan(p) {
  if (!p || typeof p !== 'object') throw bad('plan_invalid', 'Nothing to save.');
  const input = Array.isArray(p.specials) ? p.specials : [];
  const day = buildBusinessDay({ people: p.people, lines: p.lines, specials: input });
  const dl = p.delivery || {};
  return {
    people: day.people, mode: p.mode === 'choose' ? 'choose' : 'mix', lines: day.lines,
    specials: day.specials.map(s => ({ dietary: s.dietary, allergies: s.allergies, qty: s.qty, size: SIZES.includes(s.size) ? s.size : 'regular' })),
    delivery: {
      ...Object.fromEntries(['company', 'building', 'office', 'contact', 'mobile', 'notes'].map(k => [k, text(dl[k])])),
      /* Kept so a reused plan doesn't ask for the area and order type again. */
      area: areaFor(dl.area) || '', ...(['family', 'business'].includes(dl.type) ? { type: dl.type } : {}),
      window: windowOk(dl.window) ? dl.window : 'w1'
    }
  };
}
const planOut = r => ({ id: r.id, name: r.name, createdAt: r.created_at, plan: parse(r.plan) });

businessRouter.get('/plans', (req, res) => {
  res.json(db.prepare('SELECT * FROM business_plans WHERE user_id = ? ORDER BY id DESC').all(req.userId).map(planOut));
});
businessRouter.post('/plans', (req, res) => {
  const name = text(req.body.name, 60);
  if (!name) throw bad('name_required', 'Give the plan a name.');
  const plan = cleanPlan(req.body.plan);
  if (db.prepare('SELECT COUNT(*) AS n FROM business_plans WHERE user_id = ?').get(req.userId).n >= 20) throw bad('plans_full', 'You can keep up to 20 saved plans. Remove one first.');
  const r = db.prepare('INSERT INTO business_plans (user_id, name, plan) VALUES (?, ?, ?)').run(req.userId, name, json(plan));
  res.status(201).json(planOut(db.prepare('SELECT * FROM business_plans WHERE id = ?').get(r.lastInsertRowid)));
});
businessRouter.delete('/plans/:id', (req, res) => {
  const r = db.prepare('DELETE FROM business_plans WHERE id = ? AND user_id = ?').run(Number(req.params.id), req.userId);
  if (!r.changes) throw new ApiError(404, 'not_found', 'Plan not found.');
  res.json({ ok: true });
});
