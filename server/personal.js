import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { db, json, parse, tx, logEvent } from './db.js';
import { invoiceParties } from './invoice.js';
import { invoicesOf, sellersView, issueAndEmailOrder, syncOrderInvoices } from './sellerInvoice.js';
import { SUPPLIER, VAT_RATE, SUPPORT, TERMS_VERSION, LEGAL } from './company.js';
import { logConsent, setMarketing } from './consent.js';
import { geoCheck, geoCheckChange, checkCoordinates } from './geo.js';
import { placeProblem, areaMessage } from '../src/domain/places.js';
import { CONSENT_VERSION } from '../src/legal/documents.js';
import { requireUser, userPayload, cleanName, SESSION_COOKIE, sessionUserId, cookieToken, limitIp, normaliseMobile } from './auth.js';
import {
  ApiError, bad, validateProfile, assertOrderable, assertEditable, assertCapacity, availability,
  buildPersonalDay, validateAddress, unsafeComponents, inHorizon, emailOk, plain, raiseException,
  assertBakeryCapacity, needsFor, upcomingClosedDates, prettyDate
} from './rules.js';
import { creditBalance, payBack, paidBackText, money as roundAed } from './fulfilment.js';
import { startCheckout, registerCheckoutHandler, recordPayment } from './payments.js';
import { sendOrderEmail, sendSupportAlert, mailConfigured } from './mail.js';
import { whatsappConfigured } from './whatsapp.js';
import { DEV } from './env.js';
import { assertAllocatable, personalUnits, reallocateProvisional, isFinal, pickSellers } from './allocation.js';
import { activeBakeries, danishFlavours, cleanPhoto } from './rules.js';
import { openSafetyCheck } from './days.js';
import { pricingSnapshot } from '../src/domain/standards.js';
import { discountsSnapshot, dayDiscountText, withDelivery, aed } from '../src/domain/discounts.js';
import { discountOrder, recordPromo, repriceDay, firstOrderEligible, loadPromo, cancelDayDiscounts } from './discounts.js';
import { LIBRARY_SETTINGS } from '../src/domain/library.js';
import { menuSnapshot } from '../src/domain/menu.js';
import { ACTIVE_AREAS, GLUTEN_FREE, areaFor } from '../src/domain/standards.js';
import { notify, listNotifications, markRead, alreadyNotified } from './notify.js';
import { recommend } from '../src/domain/engine.js';
import { boxName, componentName, sizeLabel, windowLabel, extrasText } from '../src/domain/app.js';
import { DELIVERY_WINDOWS } from '../src/domain/standards.js';
import { dubaiTodayIso, isBeforeCutoff } from '../src/domain/standards.js';

export const personalRouter = Router();

/** Order references: 8 hex characters, re-drawn on the (rare) collision. */
export function newOrderId(prefix, table) {
  for (;;) {
    const id = `${prefix}-${randomBytes(4).toString('hex').toUpperCase()}`;
    if (!db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id)) return id;
  }
}
const idemKey = v => (typeof v === 'string' && /^[\w-]{8,64}$/.test(v) ? v : null);

/* Legal pack B1: allergy and dietary data is stored and used only with the customer's explicit consent. */
const hasHealthData = p => !!(p.dietary?.length || p.allergies?.length || (p.otherAllergies || '').trim());
const CONSENT_REQUIRED = 'To use your allergy and dietary information, tick “I agree” in your Morning Profile, or remove it.';

function loadProfile(userId) {
  const p = userPayload(userId).profile;
  if (!p) throw bad('profile_missing', 'Complete your Morning Profile first.');
  if (hasHealthData(p) && !p.healthConsent) throw bad('consent_required', CONSENT_REQUIRED);
  return p;
}

/** Upcoming mornings that the kitchen has not finished with yet. */
const upcomingDays = userId => db.prepare(`SELECT d.* FROM order_days d JOIN orders o ON o.id = d.order_id
  WHERE o.user_id = ? AND d.cancelled = 0 AND d.stage < 3 AND d.date >= ?`).all(userId, dubaiTodayIso());

/** Free-text allergies can't be filtered automatically: operations checks each morning with the bakery. */
function flagOtherAllergies(userId, profile, days) {
  if (!profile.otherAllergies) return;
  for (const d of days) {
    raiseException({ ref: `personal:${d.id}`, kind: 'Dietary/Allergy Issue', note: `Customer allergy note: "${profile.otherAllergies}". Confirm with the bakery before production.`, customerCategory: 'personal' });
  }
}

/**
 * After a Morning Profile change, re-check every upcoming morning (MB-BOX-001 §9:
 * safety always overrides). Unsafe mornings are put on hold for the customer to
 * update or cancel; mornings already past cutoff go to operations as a safety exception.
 */
/** A booked morning the customer can still change in the app (before the 9 PM cutoff, not started). */
const editableDay = d => !d.cancelled && d.stage === 0 && isBeforeCutoff(d.date);

/* After the allergies or dietary needs change (client feedback, Profile – Allergy Updates):
   - past or delivered mornings are never touched;
   - a morning the customer can still change is held as "Needs review" and they update or cancel it;
   - a morning past the cutoff is not changed automatically: an urgent safety alert goes to operations
     (which also blocks the bakery from preparing it until resolved) and the customer is told we'll contact them. */
function reviewUpcoming(userId, profile) {
  const review = [];
  /* Holds left on mornings that are now in the past mean nothing any more. */
  db.prepare(`UPDATE order_days SET safety_hold = 0 WHERE safety_hold = 1 AND date < ? AND order_id IN (SELECT id FROM orders WHERE user_id = ?)`).run(dubaiTodayIso(), userId);
  for (const d of upcomingDays(userId)) {
    const unsafe = unsafeComponents(parse(d.cfg), profile);
    const ref = `${d.order_id}:${d.date}`;
    if (unsafe.length && editableDay(d)) {
      if (!d.safety_hold) db.prepare('UPDATE order_days SET safety_hold = 1 WHERE id = ?').run(d.id);
      review.push({ orderId: d.order_id, date: d.date });
      if (!alreadyNotified(userId, ref, 'safety_review')) {
        notify(userId, ref, 'safety_review', `Your ${prettyDate(d.date)} breakfast no longer matches your updated allergies or dietary needs. Please update or cancel it.`);
      }
    } else if (unsafe.length) {
      raiseException({
        ref: `personal:${d.id}`, kind: 'Dietary/Allergy Issue',
        note: `URGENT: the customer's allergies or dietary needs changed after the cutoff. Unsafe for them now: ${unsafe.map(componentName).join(', ')}.`,
        action: 'Contact the customer and the bakery before production; replace or cancel the breakfast (refund if cancelled).', customerCategory: 'personal'
      });
      if (!alreadyNotified(userId, ref, 'safety_review')) {
        notify(userId, ref, 'safety_review', `Your ${prettyDate(d.date)} breakfast can no longer be changed in the app and doesn't match your updated allergies. Our team has been alerted and will contact you before it is prepared.`);
      }
    } else if (d.safety_hold) {
      db.prepare('UPDATE order_days SET safety_hold = 0 WHERE id = ?').run(d.id);
    }
  }
  return review;
}

/* ---------- Public: availability & recommendation preview ---------- */
personalRouter.get('/availability', (req, res) => {
  const dates = String(req.query.dates || '').split(',').filter(inHorizon).slice(0, 28);
  res.json(Object.fromEntries(dates.map(d => [d, availability(d)])));
});

/** App configuration the customer app needs: closures, support contacts, company details. */
personalRouter.get('/config', (_req, res) => {
  /* Prices set in Admin, and the Fruit Danish variants partner bakeries can make (MB-PRO-001 §14.2). */
  const flavours = [...new Set(activeBakeries().flatMap(danishFlavours))];
  res.json({ closedDates: upcomingClosedDates(), support: SUPPORT, company: { name: SUPPLIER.name, address: SUPPLIER.address, licence: SUPPLIER.licence }, legal: LEGAL, termsVersion: TERMS_VERSION, pricing: pricingSnapshot(), discounts: discountsSnapshot(), danishFlavours: flavours, library: { samples: LIBRARY_SETTINGS.samples }, menu: menuSnapshot(), areas: [...ACTIVE_AREAS],
    /* Which sign-in codes can be delivered, so the app only offers those (development shows codes in the server log). */
    signIn: { email: DEV || mailConfigured(), mobile: DEV || whatsappConfigured() },
    /* Real map on order tracking (Google Maps Embed API: free, key restricted to this site in Google Cloud). */
    maps: process.env.GOOGLE_MAPS_EMBED_KEY ? { embedKey: process.env.GOOGLE_MAPS_EMBED_KEY } : null,
    glutenFree: GLUTEN_FREE.available });
});

/** Product analytics (Master Plan §15): the app reports funnel steps and no-match results. */
const EVENT_KINDS = ['visit', 'profile_completed', 'plan_started', 'recommendation_shown', 'another_option_viewed', 'no_match', 'summary_viewed', 'checkout_started', 'business_inquiry', 'client_error'];
personalRouter.post('/events', (req, res) => {
  limitIp(req, 'events', 300);   // public endpoint: keeps the analytics table from being flooded
  const kind = req.body?.kind;
  if (!EVENT_KINDS.includes(kind)) throw bad('kind_invalid', 'Unknown event.');
  const token = (req.get('authorization') || '').replace(/^Bearer /, '');
  const userId = sessionUserId(token);
  db.prepare('INSERT INTO analytics_events (kind, user_id, data) VALUES (?, ?, ?)').run(kind, userId, json(req.body.data ?? null).slice(0, 500));
  res.status(204).end();
});

/** Deterministic preview. The order endpoint re-runs the same engine. */
personalRouter.post('/recommendations', (req, res) => {
  limitIp(req, 'recommendations', 600);
  const profile = validateProfile(req.body.profile);
  const r = recommend(profile, req.body.context);
  const out = c => c && { recipeId: c.recipe.id, components: c.components, substitutions: c.substitutions };
  res.json({ none: !r.primary, primary: out(r.primary), alternative: out(r.alternative), message: r.message || null });
});

/* ---------- Me ---------- */
personalRouter.get('/me', requireUser, (req, res) => res.json({ ...userPayload(req.userId), credit: creditBalance(req.userId), firstOrder: firstOrderEligible(req.userId) }));

/** Check a promo code before review shows it: { promo } for the app to price with, or a 400 with the reason. */
personalRouter.post('/promo/check', requireUser, (req, res) => {
  limitIp(req, 'promo', 60);
  const kind = req.body.kind === 'business' ? 'business' : 'personal';
  res.json({ promo: loadPromo(req.body.code, { userId: req.userId, kind }), firstOrder: firstOrderEligible(req.userId) });
});

personalRouter.put('/me/profile', requireUser, (req, res) => {
  const p = validateProfile(req.body);
  const health = hasHealthData(p);
  if (health && req.body.healthConsent !== true) throw bad('consent_required', CONSENT_REQUIRED);
  const prior = db.prepare('SELECT other_allergies, health_consent_at, dietary, allergies FROM profiles WHERE user_id = ?').get(req.userId);
  const before = prior?.other_allergies || '';
  db.prepare(`INSERT INTO profiles (user_id, eating_style, preferences, dietary, allergies, other_allergies) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET eating_style = excluded.eating_style, preferences = excluded.preferences,
    dietary = excluded.dietary, allergies = excluded.allergies, other_allergies = excluded.other_allergies, updated_at = datetime('now')`)
    .run(req.userId, p.eatingStyle, json(p.preferences), json(p.dietary), json(p.allergies), p.otherAllergies || null);
  if (health && !prior?.health_consent_at) {
    db.prepare("UPDATE profiles SET health_consent_at = datetime('now'), health_consent_version = ? WHERE user_id = ?").run(CONSENT_VERSION, req.userId);
    logConsent(req.userId, 'health', 'granted');
  } else if (!health && req.body.healthConsent === false && prior?.health_consent_at) {
    /* Withdrawal (B6): the saved details are already cleared above; future orders carry no allergy notes. */
    db.prepare('UPDATE profiles SET health_consent_at = NULL, health_consent_version = NULL WHERE user_id = ?').run(req.userId);
    logConsent(req.userId, 'health', 'withdrawn');
  }
  const review = reviewUpcoming(req.userId, p);
  if (p.otherAllergies && p.otherAllergies !== before) flagOtherAllergies(req.userId, p, upcomingDays(req.userId));
  res.json({ ...userPayload(req.userId), review });
});

personalRouter.put('/me/settings', requireUser, (req, res) => {
  const { coffeeReminder, email, firstName, offers } = req.body;
  if (typeof offers === 'boolean') setMarketing(req.userId, offers);
  if (typeof coffeeReminder === 'boolean') {
    db.prepare(`INSERT INTO profiles (user_id, coffee_reminder) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET coffee_reminder = excluded.coffee_reminder`)
      .run(req.userId, coffeeReminder ? 1 : 0);
  }
  if (typeof email === 'string') {
    if (email.trim() && !emailOk(email)) throw bad('email_invalid', 'Enter a valid email, e.g. name@company.com.');
    db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email.trim() || null, req.userId);
  }
  const name = cleanName(firstName);
  if (name) db.prepare('UPDATE users SET first_name = ? WHERE id = ?').run(name, req.userId);
  res.json(userPayload(req.userId));
});

/* Notification outbox, as the customer sees it. */
personalRouter.get('/me/notifications', requireUser, (req, res) => res.json(listNotifications(req.userId)));
personalRouter.post('/me/notifications/read', requireUser, (req, res) => {
  markRead(req.userId, Array.isArray(req.body.ids) ? req.body.ids : []);
  res.json({ ok: true });
});

/** Accept the current Terms & Privacy Policy (after they change). */
personalRouter.post('/me/accept-terms', requireUser, (req, res) => {
  db.prepare("UPDATE users SET terms_version = ?, terms_accepted_at = datetime('now') WHERE id = ?").run(TERMS_VERSION, req.userId);
  logConsent(req.userId, 'terms', 'accepted', TERMS_VERSION);
  res.json(userPayload(req.userId));
});

/** Delivery area check for the Delivery step (client feedback FLW-023): the same rules the order goes through.
    Body { address } or { addresses: [...] } ({ building, unit|office, area }). 200 { ok: true } or 400 with the reason. */
personalRouter.post('/address/check', (req, res, next) => {
  limitIp(req, 'address-check', 300);
  const list = (Array.isArray(req.body?.addresses) ? req.body.addresses : [req.body?.address]).slice(0, 40);
  if (!list.length || list.some(a => !a || typeof a !== 'object')) return next(bad('address_invalid', 'Add your building and area.'));
  for (const a of list) {
    if (!areaFor(a.area)) return next(bad('area_unavailable', areaMessage()));
    const problem = placeProblem({ ...a, area: areaFor(a.area) });
    if (problem) return next(bad(problem.code, problem.message));
  }
  Promise.all(list.map(a => checkCoordinates({ ...a, area: areaFor(a.area) }))).then(() => res.json({ ok: true }), next);
});

/** Device storage choice from the cookie banner (legal pack B5), signed in or not. */
personalRouter.post('/consents', (req, res) => {
  limitIp(req, 'consents', 60);
  const analytics = req.body?.analytics;
  if (typeof analytics !== 'boolean') throw bad('consent_invalid', 'Choose whether to allow analytics.');
  const token = (req.get('authorization') || '').replace(/^Bearer /, '');
  logConsent(sessionUserId(token) || sessionUserId(cookieToken(req)), 'cookies', analytics ? 'analytics:on' : 'analytics:off');
  res.status(204).end();
});

/** Everything we hold about me, as JSON (UAE PDPL right of access). */
personalRouter.get('/me/export', requireUser, (req, res) => {
  const user = db.prepare('SELECT mobile, first_name, email, login_email, created_at, terms_version, terms_accepted_at, marketing_opt_in, marketing_opt_in_at FROM users WHERE id = ?').get(req.userId);
  if (!user.mobile.startsWith('+')) user.mobile = null;   // email-only account
  const orders = serializeOrders(db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at').all(req.userId));
  res.set('Content-Disposition', 'attachment; filename="morning-box-my-data.json"').json({
    exportedAt: new Date().toISOString(), account: user, ...userPayload(req.userId), orders,
    support: db.prepare('SELECT topic, order_ref, message, status, reply, created_at, replied_at FROM support_requests WHERE user_id = ?').all(req.userId),
    notifications: listNotifications(req.userId, 500),
    consents: db.prepare('SELECT kind, value, version, created_at FROM consent_log WHERE user_id = ? ORDER BY id').all(req.userId)
  });
});

/* ---------- Help & support ---------- */
export const SUPPORT_TOPICS = ['An order', 'Delivery', 'Allergies & ingredients', 'Payments & refunds', 'My account', 'Business orders', 'Feedback or idea', 'Something else'];
const supportOut = x => ({ id: x.id, topic: x.topic, orderRef: x.order_ref, message: x.message, status: x.status, reply: x.reply, createdAt: x.created_at, repliedAt: x.replied_at });
personalRouter.get('/support', requireUser, (req, res) => {
  res.json(db.prepare('SELECT * FROM support_requests WHERE user_id = ? ORDER BY id DESC LIMIT 50').all(req.userId).map(supportOut));
});
personalRouter.post('/support', requireUser, (req, res) => {
  const topic = SUPPORT_TOPICS.includes(req.body.topic) ? req.body.topic : null;
  if (!topic) throw bad('topic_invalid', 'Choose what your message is about.');
  const message = plain(req.body.message, 1000);
  if (message.length < 5) throw bad('message_required', 'Tell us a little more so we can help.');
  if (db.prepare(`SELECT COUNT(*) AS n FROM support_requests WHERE user_id = ? AND created_at > datetime('now', '-1 day')`).get(req.userId).n >= 10) {
    throw new ApiError(429, 'support_limit', 'We already have your messages. Our team will reply soon.');
  }
  const orderRef = typeof req.body.orderRef === 'string' && /^MB(-B)?-[0-9A-F]{8}$/.test(req.body.orderRef) ? req.body.orderRef : null;
  const r = db.prepare('INSERT INTO support_requests (user_id, topic, order_ref, message) VALUES (?, ?, ?, ?)').run(req.userId, topic, orderRef, message);
  if (topic === 'Allergies & ingredients') raiseException({ ref: `support:${r.lastInsertRowid}`, kind: 'Dietary/Allergy Issue', note: message, customerCategory: 'personal', dedupe: false });
  const u = db.prepare('SELECT first_name, email, login_email, mobile FROM users WHERE id = ?').get(req.userId) || {};
  sendSupportAlert({ id: r.lastInsertRowid, topic, orderRef, message, firstName: u.first_name, contact: [u.login_email || u.email, String(u.mobile || '').startsWith('+') ? u.mobile : ''].filter(Boolean).join(', ') });
  res.status(201).json(supportOut(db.prepare('SELECT * FROM support_requests WHERE id = ?').get(r.lastInsertRowid)));
});

/** Delete my account. Order records are kept for accounting, without personal details. */
personalRouter.delete('/me', requireUser, (req, res) => {
  const open = upcomingDays(req.userId).length
    + db.prepare(`SELECT COUNT(*) AS n FROM business_days d JOIN business_orders o ON o.id = d.order_id
        WHERE o.user_id = ? AND d.cancelled = 0 AND d.stage < 3 AND d.date >= ?`).get(req.userId, dubaiTodayIso()).n;
  if (open) throw new ApiError(409, 'orders_open', 'Cancel your upcoming mornings first, then delete your account.');
  const u = db.prepare('SELECT mobile, login_email FROM users WHERE id = ?').get(req.userId);
  tx(() => {
    for (const t of ['sessions', 'profiles', 'addresses', 'business_accounts', 'business_plans', 'notifications', 'support_requests', 'nps_responses']) {
      db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(req.userId);
    }
    db.prepare('DELETE FROM otp_codes WHERE mobile IN (?, ?)').run(u.mobile, `email:${u.login_email}`);
    db.prepare(`UPDATE users SET mobile = ?, first_name = 'Deleted customer', email = NULL, login_email = NULL WHERE id = ?`).run(`deleted:${req.userId}:${randomBytes(4).toString('hex')}`, req.userId);
    db.prepare('UPDATE orders SET email = NULL WHERE user_id = ?').run(req.userId);
    db.prepare(`UPDATE order_days SET feedback_note = NULL, address = json_remove(json_set(address, '$.notes', ''), '$.mobile') WHERE order_id IN (SELECT id FROM orders WHERE user_id = ?)`).run(req.userId);
    /* Orders and invoices stay for financial and VAT records, without the customer's contact details. */
    db.prepare(`UPDATE business_orders SET email = '' WHERE user_id = ?`).run(req.userId);
    db.prepare(`UPDATE business_days SET delivery = json_set(delivery, '$.contact', '', '$.mobile', '', '$.notes', '') WHERE order_id IN (SELECT id FROM business_orders WHERE user_id = ?)`).run(req.userId);
    db.prepare('UPDATE customer_issues SET note = NULL, photo = NULL WHERE user_id = ?').run(req.userId);
    db.prepare('UPDATE analytics_events SET user_id = NULL WHERE user_id = ?').run(req.userId);
  });
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.json({ ok: true });
});

/* ---------- Orders (MB-FLW-001 §9, MB-DLV-001) ---------- */
const bakeryNames = () => Object.fromEntries(db.prepare('SELECT id, name FROM bakeries').all().map(b => [b.id, b.name]));

/** Serialise orders with their days and issues, in three queries however many orders there are. */
export function serializeOrders(orders) {
  if (!orders.length) return [];
  const ids = orders.map(o => o.id);
  const marks = ids.map(() => '?').join(',');
  const days = db.prepare(`SELECT * FROM order_days WHERE order_id IN (${marks}) ORDER BY date`).all(...ids);
  const issues = db.prepare(`SELECT order_id, date, reason, created_at FROM customer_issues WHERE order_id IN (${marks}) ORDER BY id`).all(...ids);
  const events = db.prepare(`SELECT order_id, date, kind, message, created_at FROM order_events WHERE order_id IN (${marks}) ORDER BY id`).all(...ids);
  const names = bakeryNames();
  return orders.map(o => {
    const own = days.filter(d => d.order_id === o.id);
    const sellerInv = invoicesOf('personal', o.id);
    return {
      id: o.id, createdAt: o.created_at, email: o.email || '', method: o.payment_method,
      total: roundAed(own.filter(d => !d.cancelled).reduce((t, d) => t + d.price, 0)),
      paid: o.total, creditUsed: o.credit_used || 0, promoCode: o.promo_code || null,
      days: own.map(d => ({
        date: d.date, window: d.window, cfg: parse(d.cfg), price: d.price, address: parse(d.address),
        gross: d.gross ?? d.price, discount: d.discount || 0, deliveryFee: d.delivery_fee || 0, discountLines: parse(d.discount_lines) || [], discountBasis: parse(d.discount_basis),
        cancelled: !!d.cancelled, refund: d.refund, feedback: d.feedback, feedbackReasons: parse(d.feedback_reasons) || [],
        feedbackNote: d.feedback_note || '',
        /* DLV §5–6: the customer sees a missed delivery, a breakfast we couldn't prepare, and any refund. */
        problem: ['Failed', 'Not Fulfilled'].includes(d.delivery_state) && d.stage < 3 ? d.delivery_state : null, recoveryRefund: !d.cancelled ? d.refund || 0 : 0, lateNote: d.stage < 3 && !d.cancelled ? d.late_note || null : null, stage: d.cancelled ? -1 : d.stage,
        /* Prepared by [Partner Bakery] once the final allocation has been made (FLW §9, PRD §11). */
        bakery: d.bakery_id && isFinal(d.date) ? names[d.bakery_id] || null : null, invoices: sellerInv[d.date] || [], deliveredAt: d.delivered_at, deliveryPoint: d.delivery_point,
        /* "Needs review" only while the customer can act on it; after the cutoff, operations handles it (safetyCheck). */
        safetyReview: !!d.safety_hold && editableDay(d),
        safetyCheck: !d.cancelled && d.stage < 3 && d.date >= dubaiTodayIso() && !editableDay(d) && (!!d.safety_hold || openSafetyCheck('personal', d.id)),
        issues: issues.filter(i => i.order_id === o.id && i.date === d.date).map(i => ({ reason: i.reason, createdAt: i.created_at })),
        events: events.filter(e => e.order_id === o.id && (e.date === d.date || e.date === null)).map(e => ({ kind: e.kind, message: e.message, createdAt: e.created_at }))
      }))
    };
  });
}
export const serializeOrder = o => serializeOrders([o])[0];

function ownOrder(userId, id) {
  const o = db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(id, userId);
  if (!o) throw new ApiError(404, 'not_found', 'Order not found.');
  return o;
}
function ownDay(order, date) {
  const d = db.prepare('SELECT * FROM order_days WHERE order_id = ? AND date = ?').get(order.id, date);
  if (!d) throw new ApiError(404, 'not_found', 'That morning is not part of this order.');
  return d;
}

/** Newest first. `?limit=` (default 50, max 200) and `?before=<createdAt>` page through older orders. */
personalRouter.get('/orders', requireUser, (req, res) => {
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const before = typeof req.query.before === 'string' ? req.query.before : null;
  const orders = db.prepare(`SELECT * FROM orders WHERE user_id = ? AND (? IS NULL OR created_at < ?) ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(req.userId, before, before, limit);
  res.json(serializeOrders(orders));
});

personalRouter.get('/orders/:id', requireUser, (req, res) => res.json(serializeOrder(ownOrder(req.userId, req.params.id))));

/**
 * Create an order. Body:
 * { days: [{ date, context, recipeId, components, size, addons, window, address? }], address, email, method,
 *   idempotencyKey?, expectedTotal? }
 * Every day is re-validated (cutoff, eligibility, swaps, add-ons, capacity) and re-priced.
 * A repeated idempotencyKey returns the order already created (double taps, retries).
 * If expectedTotal differs from the server price, nothing is charged and 409 price_changed is returned.
 */
/** Validates and prices an order without saving anything. Throws on any problem (cutoff, eligibility, capacity, price). */
function preparePersonalOrder(userId, body) {
  const profile = loadProfile(userId);
  const days = Array.isArray(body.days) ? body.days : [];
  if (!days.length || days.length > 28) throw bad('days_invalid', 'Plan at least one morning.');
  if (new Set(days.map(d => d?.date)).size !== days.length) throw bad('days_invalid', 'Each morning can only appear once.');
  const address = validateAddress(body.address);
  const method = ['card', 'apple'].includes(body.method) ? body.method : 'card';
  const email = typeof body.email === 'string' ? body.email.trim() : '';
  if (email && !emailOk(email)) throw bad('email_invalid', 'Enter a valid email for your confirmation, or leave it empty.');

  /* DLV §6: the delivery must be able to reach the customer. Accounts made by email have no mobile, so one is asked at checkout. */
  const own = db.prepare('SELECT mobile FROM users WHERE id = ?').get(userId)?.mobile || '';
  const contactMobile = own.startsWith('+') ? '' : normaliseMobile(body.contactMobile);
  const built = days.map(d => {
    assertOrderable(d.date);
    let b;
    try { b = buildPersonalDay(d, profile); }
    catch (e) {
      /* Name the morning, so the customer can fix that one day and keep the rest of the plan. */
      if (!(e instanceof ApiError) || e.status !== 400) throw e;
      const name = boxName({ recipeId: d.recipeId, context: d.context });
      const message = e.code === 'not_eligible'
        ? `Your ${prettyDate(d.date)} breakfast${name ? ` (${name})` : ''} no longer matches your profile. Please choose it again.`
        : `${prettyDate(d.date)}${name ? ` (${name})` : ''}: ${e.message}`;
      throw bad(e.code, message, { ...(e.details || {}), date: d.date });
    }
    const dayAddress = { ...(d.address ? validateAddress(d.address) : address), ...(contactMobile ? { mobile: contactMobile } : {}) };
    return { ...b, date: d.date, window: d.window, address: dayAddress };
  });
  /* Launch discounts: first order, multi-day and any promo code, decided per day (src/domain/discounts.js). */
  const priced = discountOrder(userId, 'personal', built.map(b => ({ date: b.date, gross: b.price, boxes: 1 })), body.promoCode);
  built.forEach(b => {
    const p = priced.days.find(x => x.date === b.date);
    Object.assign(b, { gross: p.gross, price: p.total, discount: p.discount, fee: p.fee, basis: p.basis, discountLines: p.lines });
  });
  const total = roundAed(built.reduce((t, b) => t + b.price, 0));
  if (body.expectedTotal !== undefined && Number(body.expectedTotal) !== total) {
    throw new ApiError(409, 'price_changed', `Your total is now AED ${aed(total)}. Please check it and pay again.`, { total, prices: built.map(b => ({ date: b.date, price: b.price })) });
  }
  /* Capacity, and the seller of each morning: the bakery serving the delivery area, chosen before payment (client, 9 Dec 2026). */
  const capacity = () => { built.forEach(b => assertCapacity(b.date, b.window, 1)); return pickSellers(built.map(b => ({ kind: 'personal', date: b.date, window: b.window, area: b.address.area, boxes: 1, units: personalUnits(b.cfg, b.trace.inputs) }))); };
  return { profile, built, total, address, method, email, capacity, priced };
}

/** Saves a paid order. `payment` is { provider, ref, amount } for the card part; credit is used first. */
function createPersonalOrder(userId, body, payment, key = null) {
  const { profile, built, total, address, method, email, capacity, priced } = preparePersonalOrder(userId, body);
  const id = newOrderId('MB', 'orders');
  const order = tx(() => {
    const sellers = capacity();
    /* Morning Box credit (service recovery) is used first; the card pays the rest. */
    const credit = roundAed(total - payment.amount);
    if (credit < 0 || credit > creditBalance(userId) + 0.001) throw new ApiError(409, 'credit_changed', 'Your Morning Box credit changed while you were paying. Your payment is being refunded. Please order again.');
    db.prepare('INSERT INTO orders (id, user_id, email, payment_method, payment_ref, total, idempotency_key, credit_used, payment_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, userId, email || null, method, payment.ref || 'credit', total, key, credit, payment.provider === 'stripe' ? 'captured' : 'captured_demo');
    recordPayment('personal', id, payment);
    if (credit > 0) db.prepare('INSERT INTO customer_credits (user_id, amount, reason, ref) VALUES (?, ?, ?, ?)').run(userId, -credit, 'Used on order', id);
    const ins = db.prepare('INSERT INTO order_days (order_id, date, window, context, cfg, trace, price, address, gross, discount, discount_basis, discount_lines, delivery_fee, bakery_id, seller_fixed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)');
    built.forEach((b, i) => ins.run(id, b.date, b.window, b.cfg.context, json(b.cfg), json(b.trace), b.price, json(b.address), b.gross, b.discount, json(b.basis), json(b.discountLines), b.fee, sellers[i][0].bakeryId));
    if (priced.promo?.applied) db.prepare('UPDATE orders SET promo_code = ? WHERE id = ?').run(priced.promo.code, id);
    recordPromo(priced, { userId, kind: 'personal', orderId: id });
    db.prepare(`INSERT INTO addresses (user_id, building, unit, area, handover, notes, default_window) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET building = excluded.building, unit = excluded.unit, area = excluded.area,
      handover = excluded.handover, notes = excluded.notes, default_window = excluded.default_window`)
      .run(userId, address.building, address.unit, address.area, address.handover, address.notes, built[0].window);
    if (email) db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, userId);
    return db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  });
  flagOtherAllergies(userId, profile, db.prepare('SELECT * FROM order_days WHERE order_id = ?').all(id));
  reallocateProvisional(built.map(b => b.date));
  db.prepare("INSERT INTO analytics_events (kind, user_id) VALUES ('order_placed', ?)").run(userId);
  logEvent(id, null, 'placed', `Order placed and paid, AED ${aed(total)}${order.credit_used ? ` (AED ${aed(order.credit_used)} credit used)` : ''}`);
  notify(userId, id, 'confirmed', `Order ${id} is confirmed: ${built.length} morning${built.length > 1 ? 's' : ''}, AED ${aed(total)}.`);
  sendOrderEmail(order);
  issueAndEmailOrder('personal', id);
  return id;
}
registerCheckoutHandler('personal_order', (userId, payload, payment) => createPersonalOrder(userId, payload.body, payment, payload.key));

/**
 * Create an order. Body:
 * { days: [{ date, context, recipeId, components, size, addons, window, address? }], address, email, method,
 *   idempotencyKey?, expectedTotal? }
 * Every day is re-validated (cutoff, eligibility, swaps, add-ons, capacity) and re-priced, before payment and again after it.
 * A repeated idempotencyKey returns the order already created (double taps, retries).
 * If expectedTotal differs from the server price, nothing is charged and 409 price_changed is returned.
 * Response: 201 with the order when nothing is left to pay by card (or in demo mode), otherwise
 * 202 { checkout: { id, url } } — the app opens `url` and comes back to #/pay/<id> (server/payments.js).
 */
/** Who sells this order (shown as "Sold by" before payment): same checks as placing it, nothing saved. */
personalRouter.post('/orders/sellers', requireUser, (req, res) => {
  const { built, capacity } = preparePersonalOrder(req.userId, req.body);
  const sellers = capacity();
  res.json({ days: sellersView(built.map((b, i) => ({ date: b.date, parts: sellers[i] }))) });
});

personalRouter.post('/orders', requireUser, geoCheck, (req, res, next) => {
  const key = idemKey(req.body.idempotencyKey);
  if (key) {
    const existing = db.prepare('SELECT * FROM orders WHERE user_id = ? AND idempotency_key = ?').get(req.userId, key);
    if (existing) return res.status(200).json(serializeOrder(existing));
  }
  const { built, total, email, capacity } = preparePersonalOrder(req.userId, req.body);
  capacity();   // checked before payment (DLV §8); checked again when the paid order is saved
  const card = roundAed(total - Math.min(creditBalance(req.userId), total));
  const body = { ...req.body, idempotencyKey: undefined };
  startCheckout(req, {
    kind: 'personal_order', payload: { body, key }, amount: card, idempotencyKey: key,
    email: email || db.prepare('SELECT login_email FROM users WHERE id = ?').get(req.userId)?.login_email,
    description: `Morning Box, ${built.length} morning${built.length > 1 ? 's' : ''}`
  }).then(r => (r.checkout
    ? res.status(202).json({ checkout: r.checkout })
    : res.status(201).json(serializeOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(r.done))))).catch(next);
});

const RECIPE_FIELDS = ['context', 'preference', 'recipeId', 'components', 'size', 'addons', 'danishFlavour'];

/** Edit one morning before its cutoff: context, size, add-ons, window, delivery address.
    A window-only change keeps the breakfast exactly as ordered. A morning on
    safety hold must be re-planned against the current profile.
    A higher price is paid first: without `payment` such an edit changes nothing and returns { due }. */
function editPersonalDay(userId, orderId, date, body, payment = null) {
  const order = ownOrder(userId, orderId);
  const day = ownDay(order, date);
  if (day.cancelled) throw bad('cancelled', 'This morning was cancelled.');
  /* A refunded morning (e.g. the bakery couldn't make it) is settled: changing it could pay back twice. */
  if ((day.refund || 0) > 0 || day.delivery_state === 'Not Fulfilled') throw bad('refunded', 'This morning has already been refunded, so it can’t be changed. Contact us if you need help.');
  assertEditable(day.date, day.stage);
  const window = body.window ?? day.window;
  /* FLW §8 / DLV §2: the delivery location of a booked morning can change before cutoff too. */
  const oldAddress = parse(day.address);
  const address = body.address ? { ...validateAddress(body.address), ...(oldAddress.mobile ? { mobile: oldAddress.mobile } : {}) } : oldAddress;
  const addressChanged = ['building', 'unit', 'area', 'handover', 'notes'].some(k => (address[k] || '') !== (oldAddress[k] || ''));
  const rebuild = RECIPE_FIELDS.some(k => body[k] !== undefined) || !!day.safety_hold;
  let b = null;
  if (rebuild) {
    const profile = loadProfile(userId);
    const current = parse(day.cfg);
    b = buildPersonalDay({
      context: body.context ?? current.context,
      recipeId: body.recipeId ?? current.recipeId,
      preference: body.preference !== undefined ? body.preference : current.preference,
      components: body.components ?? current.components,
      danishFlavour: body.danishFlavour ?? current.danishFlavour,
      size: body.size ?? current.size,
      addons: body.addons ?? current.addons
    }, profile);
    /* The day keeps the discounts it was ordered with, applied to its new full price. */
    /* …and the delivery fee follows the new food subtotal (charged or refunded with the difference). */
    const r = withDelivery(repriceDay(day.discount_basis, b.price, { kind: 'personal' }), !!parse(day.discount_basis)?.delivery);
    b = { ...b, gross: r.gross, price: r.total, discount: r.discount, fee: r.fee, discountLines: r.lines };
  }
  const changes = [];
  if (window !== day.window) changes.push(`delivery window to ${windowLabel(window)}`);
  if (addressChanged) changes.push(`delivery address to ${[address.building, address.unit].filter(Boolean).join(', ')}`);
  if (b) {
    const cur = parse(day.cfg);
    if (b.cfg.recipeId !== cur.recipeId || b.cfg.context !== cur.context) changes.push(`breakfast to ${boxName(b.cfg)}`);
    else if (JSON.stringify(b.cfg.components) !== JSON.stringify(cur.components)) {
      const gone = cur.components.filter(c => !b.cfg.components.includes(c)), added = b.cfg.components.filter(c => !cur.components.includes(c));
      changes.push(`breakfast items (${[...added.map(c => `+ ${componentName(c)}`), ...gone.map(c => `− ${componentName(c)}`)].join(', ')})`);
    }
    if (b.cfg.size !== cur.size) changes.push(`size to ${sizeLabel(b.cfg.size)}`);
    if (JSON.stringify(b.cfg.addons) !== JSON.stringify(cur.addons)) changes.push(b.cfg.addons.length ? `extras to ${extrasText(b.cfg.addons)}` : 'removed extras');
    if (b.price !== day.price) changes.push(`price AED ${aed(day.price)} → AED ${aed(b.price)}`);
  }
  const due = b ? roundAed(b.price - day.price) : 0;
  if (due > 0 && !payment) return { due, label: `Morning Box, change to ${prettyDate(day.date)}` };
  if (due > 0 && roundAed(payment.amount) !== due) throw new ApiError(409, 'price_changed', 'The price of this change moved while you were paying. Your payment is being refunded. Please try again.');
  tx(() => {
    if (window !== day.window) assertCapacity(day.date, window, 1, { excludeOrderDay: day.id });
    /* The changed breakfast must still be makeable by a bakery with capacity (DLV §8). */
    /* Bakery capacity is per day and, where set, per delivery window (MB-B2B-001 §9). */
    if (b || window !== day.window || addressChanged) assertAllocatable(day.date, [{ kind: 'personal', window, area: address.area, boxes: 1, units: b ? personalUnits(b.cfg, b.trace.inputs) : personalUnits(parse(day.cfg), parse(day.trace).inputs) }], { exclude: [`personal:${day.id}`], seller: day.seller_fixed ? day.bakery_id : null });
    if (b) {
      db.prepare('UPDATE order_days SET cfg = ?, trace = ?, price = ?, context = ?, window = ?, safety_hold = 0, gross = ?, discount = ?, discount_lines = ?, delivery_fee = ? WHERE id = ?')
        .run(json(b.cfg), json(b.trace), b.price, b.cfg.context, window, b.gross, b.discount, json(b.discountLines), b.fee, day.id);
      /* A higher price was paid before getting here; it is recorded against the order so refunds can reach it. */
      if (b.price !== day.price) db.prepare('INSERT INTO payment_adjustments (order_day_id, amount) VALUES (?, ?)').run(day.id, roundAed(b.price - day.price));
      if (due > 0) recordPayment('personal', order.id, payment);
      /* A lower price is paid back the same way as a refund: card first up to what it paid, the rest as credit. */
      if (b.price < day.price) payBack(order.id, userId, roundAed(day.price - b.price), `price change ${day.date}`, day.date);
    } else {
      db.prepare('UPDATE order_days SET window = ? WHERE id = ?').run(window, day.id);
    }
    if (addressChanged) db.prepare('UPDATE order_days SET address = ? WHERE id = ?').run(json(address), day.id);
    if (changes.length) logEvent(order.id, day.date, 'changed', `You changed ${changes.join(', ')}`);
  });
  if (b || addressChanged) reallocateProvisional([day.date]);
  /* The bakery's invoice follows the change: credit note for the old one, a new invoice for the changed morning. */
  syncOrderInvoices('personal', order.id);
  return { order };
}
registerCheckoutHandler('personal_change', (userId, p, payment) => { editPersonalDay(userId, p.orderId, p.date, p.body, payment); return p.orderId; });

/** Response: the order, or 202 { checkout } when the change costs more and must be paid first. */
personalRouter.patch('/orders/:id/days/:date', requireUser, geoCheckChange(req => parse(ownDay(ownOrder(req.userId, req.params.id), req.params.date).address)), (req, res, next) => {
  const r = editPersonalDay(req.userId, req.params.id, req.params.date, req.body);
  if (r.order) return res.json(serializeOrder(r.order));
  const p = { orderId: req.params.id, date: req.params.date, body: req.body };
  startCheckout(req, { kind: 'personal_change', payload: p, amount: r.due, description: r.label,
    email: db.prepare('SELECT COALESCE(email, login_email) AS e FROM users WHERE id = ?').get(req.userId)?.e })
    .then(x => (x.checkout ? res.status(202).json({ checkout: x.checkout }) : res.json(serializeOrder(ownOrder(req.userId, req.params.id))))).catch(next);
});

/** Cancel before cutoff → full refund for that morning; other mornings unaffected (MB-DLV-001 §11). */
personalRouter.post('/orders/:id/days/:date/cancel', requireUser, (req, res) => {
  const order = ownOrder(req.userId, req.params.id);
  const day = ownDay(order, req.params.date);
  if (!day.cancelled) {
    assertEditable(day.date, day.stage);
    /* Only what has not been refunded already is paid back (e.g. after a bakery couldn't make it), less what the
       other mornings lose when their multi-day discount is re-calculated for one morning fewer. */
    let clawback = 0;
    const back = tx(() => {
      const eff = cancelDayDiscounts('personal', order.id, day.date);
      const due = eff.refund; clawback = eff.clawback;
      db.prepare('UPDATE order_days SET cancelled = 1, refund = ?, safety_hold = 0 WHERE id = ?').run(roundAed((day.refund || 0) + due), day.id);
      return due > 0 ? payBack(order.id, req.userId, due, `cancelled ${day.date}`, day.date) : { card: 0, credit: 0 };
    });
    logEvent(order.id, day.date, 'cancelled', `You cancelled this morning, ${paidBackText(back)}${clawback ? ` (AED ${aed(clawback)} less, as your other mornings now get a smaller multi-day discount)` : ''}`);
    notify(req.userId, `${order.id}:${day.date}`, 'refund', `Your ${prettyDate(day.date)} morning is cancelled. ${paidBackText(back)}.`);
    /* Credit note from the bakery for the cancelled morning (and for any morning whose discount changed). */
    syncOrderInvoices('personal', order.id);
  }
  res.json(serializeOrder(order));
});

/** MB-PRD-001 §12 / MB-REC-001 §14: Loved it or Not for me, with an optional
    predefined reason after Not for me. Stored as a learning signal only — it never
    changes recommendations. Feedback can be changed for 7 days after delivery. */
/* REC §14: Not for me is a preference signal — delivery problems go to Report a problem instead. */
const FEEDBACK_REASONS = ['Not my taste', 'Too much', 'Too little', 'Not fresh enough'];
const FEEDBACK_DAYS = 7;
personalRouter.post('/orders/:id/days/:date/feedback', requireUser, (req, res) => {
  const order = ownOrder(req.userId, req.params.id);
  const day = ownDay(order, req.params.date);
  const value = req.body.value;
  if (!['Loved it', 'Not for me'].includes(value)) throw bad('feedback_invalid', 'Choose Loved it or Not for me.');
  if (day.cancelled || day.stage < 3) throw bad('not_delivered', 'Feedback opens after delivery.');
  const delivered = day.delivered_at ? new Date(day.delivered_at.replace(' ', 'T') + 'Z') : null;
  if (delivered && Date.now() - delivered > FEEDBACK_DAYS * 864e5) throw bad('feedback_closed', `Feedback closes ${FEEDBACK_DAYS} days after delivery.`);
  const reasons = value === 'Not for me' && Array.isArray(req.body.reasons)
    ? req.body.reasons.filter(r => FEEDBACK_REASONS.includes(r)).slice(0, 1) : [];
  db.prepare(`UPDATE order_days SET feedback = ?, feedback_reasons = ?, feedback_tags = NULL, rating = NULL, feedback_note = NULL, feedback_at = datetime('now') WHERE id = ?`)
    .run(value, json(reasons), day.id);
  logEvent(order.id, day.date, 'feedback', `You said: ${value}`);
  res.json(serializeOrder(order));
});

/** Report a problem with a morning (missing, late, wrong items, allergy concern…).
    Each report opens an operations exception; allergy concerns are top priority. */
export const ISSUE_REASONS = {
  'Not delivered': 'Delivery Failed',
  'Arrived late': 'Delivery Delay',
  'Wrong or missing items': 'Order Accuracy',
  'Allergy concern': 'Safety Incident',
  'Quality issue': 'QC Failure',
  'Packaging issue': 'Packaging Issue',
  'Something else': 'Customer Issue'
};
personalRouter.post('/orders/:id/days/:date/issue', requireUser, (req, res) => {
  const order = ownOrder(req.userId, req.params.id);
  const day = ownDay(order, req.params.date);
  const kind = ISSUE_REASONS[req.body.reason];
  if (!kind) throw bad('issue_invalid', 'Choose what went wrong.');
  if (day.cancelled) throw bad('cancelled', 'This morning was cancelled.');
  if (day.date > dubaiTodayIso() && day.stage < 2) throw bad('issue_too_early', 'You can report a problem on the morning of delivery.');
  if (db.prepare('SELECT COUNT(*) AS n FROM customer_issues WHERE order_id = ? AND date = ?').get(order.id, day.date).n >= 5) {
    throw bad('issue_limit', 'We already have your reports for this morning. Our team will be in touch.');
  }
  const note = plain(req.body.note, 500);
  const photo = cleanPhoto(req.body.photo);
  /* Complaint data feeds partner performance (OPS §10): link it to the bakery that prepared and delivered it. */
  const bakery = day.bakery_id ? db.prepare('SELECT name FROM bakeries WHERE id = ?').get(day.bakery_id)?.name : null;
  const exceptionId = raiseException({ ref: `personal:${day.id}`, kind, note: `${req.body.reason}${note ? `: ${note}` : ''}`, customerCategory: 'personal', dedupe: false,
    owner: 'Operations', responsibleParty: bakery, action: 'Contact the customer; decide the remedy' });
  db.prepare('INSERT INTO customer_issues (user_id, order_id, date, reason, note, exception_id, photo) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(req.userId, order.id, day.date, req.body.reason, note || null, exceptionId, photo);
  logEvent(order.id, day.date, 'issue', `You reported: ${req.body.reason}`);
  notify(req.userId, `${order.id}:${day.date}`, 'issue_update', 'Thanks for telling us. Our team has your report and will contact you shortly.');
  res.json(serializeOrder(order));
});

/* ---------- Receipt & calendar ---------- */
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => (Math.round(n * 100) / 100).toFixed(2);

/** VAT receipt for a personal order (HTML). Prices include VAT; it is a "Tax Invoice" once MB_TRN is set. */
personalRouter.get('/orders/:id/receipt', requireUser, (req, res) => {
  const o = serializeOrder(ownOrder(req.userId, req.params.id));
  const parties = invoiceParties(db.prepare('SELECT * FROM order_days WHERE order_id = ? ORDER BY date').all(o.id));
  const u = db.prepare('SELECT first_name FROM users WHERE id = ?').get(req.userId);
  const vat = o.total - o.total / (1 + VAT_RATE);
  const refunded = o.days.filter(d => d.cancelled).reduce((t, d) => t + (d.refund || d.price), 0);
  const rows = o.days.map(d => `<tr><td>${esc(d.date)}</td><td>${esc(boxName(d.cfg))}, ${esc(sizeLabel(d.cfg.size))}${d.cfg.addons.length ? `<br><small>+ ${esc(extrasText(d.cfg.addons))}</small>` : ''}${d.cancelled ? '<br><small>Cancelled and refunded</small>' : ''}${parties.multiple && !d.cancelled ? `<br><small>Seller: ${esc(parties.sellerOf(d.date))}</small>` : ''}</td><td>${esc(windowLabel(d.window))}</td><td style="text-align:right">${d.cancelled ? '0.00' : d.discount ? `<s style="color:#8a7a6a">${money(d.gross)}</s><br>${money(d.price - d.deliveryFee)}<br><small>${esc(dayDiscountText(d.discountLines))}</small>` : money(d.price - d.deliveryFee)}</td></tr>`).join('');
  /* Launch delivery fee: its own line, not part of the partner bakery's price. Who invoices it (and its VAT treatment)
     is decided once the third-party delivery partner is chosen (client, 1 Dec 2026). */
  const fees = roundAed(o.days.filter(d => !d.cancelled).reduce((t, d) => t + (d.deliveryFee || 0), 0));
  const saved = roundAed(o.days.filter(d => !d.cancelled).reduce((t, d) => t + (d.discount || 0), 0));
  res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Receipt ${esc(o.id)}</title>
<style>body{font-family:Inter,Arial,sans-serif;color:#3B2D22;max-width:720px;margin:32px auto;padding:0 20px}h1{font-family:Georgia,serif;font-weight:400}table{width:100%;border-collapse:collapse;font-size:14px}td,th{border-bottom:1px solid #EADCC1;padding:8px;text-align:left;vertical-align:top}.r{text-align:right}</style>
<h1>Morning Box ${parties.taxReady ? 'Tax Invoice' : 'Receipt'}</h1>
<p>${parties.taxReady ? 'Invoice' : 'Receipt'} ${esc(o.id)}, ${esc(o.createdAt)} UTC</p>
${parties.html}
<p><b>Billed to:</b> ${esc(u?.first_name)}${o.email ? `<br>${esc(o.email)}` : ''}</p>
<table><tr><th>Date</th><th>Breakfast</th><th>Delivery</th><th class="r">AED</th></tr>${rows}</table>
<p class="r">${saved ? `Discounts: − AED ${money(saved)}${o.promoCode ? ` (includes promo code ${esc(o.promoCode)})` : ''}<br>` : ''}Delivery: ${fees ? `AED ${money(fees)}` : 'free'}<br>Total excluding VAT: AED ${money(o.total - vat)}<br>VAT ${Math.round(VAT_RATE * 100)}%: AED ${money(vat)}</p>
<p class="r" style="font-size:18px"><b>Total AED ${money(o.total)}</b></p>
${refunded ? `<p class="r">Refunded for cancelled mornings: AED ${money(refunded)}</p>` : ''}
<p style="font-size:12px">${o.creditUsed ? `Paid with Morning Box credit: AED ${money(o.creditUsed)}. Paid online: AED ${money(o.total - o.creditUsed)}.` : 'Paid online.'} Prices include VAT.</p>`);
});

/** Add the order's mornings to a calendar (.ics). Times are Dubai local (UTC+4, no daylight saving). */
personalRouter.get('/orders/:id/calendar', requireUser, (req, res) => {
  const o = serializeOrder(ownOrder(req.userId, req.params.id));
  const stamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
  const at = (date, hhmm) => { const [h, m] = hhmm.split(':').map(Number); return new Date(Date.UTC(...date.split('-').map((x, i) => (i === 1 ? x - 1 : +x)), h - 4, m)).toISOString().replace(/[-:]|\.\d{3}/g, ''); };
  const line = s => String(s).replace(/[\\,;]/g, c => `\\${c}`).replace(/\n/g, '\\n');
  const events = o.days.filter(d => !d.cancelled).map(d => {
    const w = DELIVERY_WINDOWS.find(x => x.id === d.window);
    const [from, to] = (w?.label || '8:00 – 9:00 AM').replace(/\s*AM/g, '').split(/\s*[–-]\s*/).map(t => (t.length === 4 ? `0${t}` : t));
    return ['BEGIN:VEVENT', `UID:${o.id}-${d.date}@morningbox`, `DTSTAMP:${stamp}`, `DTSTART:${at(d.date, from)}`, `DTEND:${at(d.date, to)}`,
      `SUMMARY:${line(`Morning Box, ${boxName(d.cfg)}`)}`, `LOCATION:${line(`${d.address.building}, ${d.address.unit}, ${d.address.area || 'DIFC'}, Dubai`)}`,
      `DESCRIPTION:${line(`Order ${o.id}. Delivered to ${d.address.handover === 'door' ? 'your door' : 'reception'}.`)}`, 'END:VEVENT'].join('\r\n');
  });
  res.type('text/calendar').send(['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Morning Box//EN', 'CALSCALE:GREGORIAN', ...events, 'END:VCALENDAR'].join('\r\n'));
});
