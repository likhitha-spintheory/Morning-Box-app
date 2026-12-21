/* ============================================================
   Bakery settlements and Stripe Connect payouts
   Bakery Partner Agreement §7.3, §8 and Appendix C:
   - Customers pay Morning Box (Stripe Checkout on the platform account). Each partner bakery has its own
     Stripe connected account (Accounts v2, recipient configuration, Express Dashboard) and receives its money
     by transfer ("separate charges and transfers").
   - Settlement is weekly, Monday to Sunday, for confirmed delivered mornings only. Advance payments for future
     mornings are never settled. The statement is made on Monday; the transfer follows straight away (deadline
     Wednesday).
   - Commission: Morning Box keeps the difference between the food price and the bakery's payout percentage
     (Admin → Bakeries; 85.7143% = 15% of the food price excluding 5% VAT). Stripe fees are Morning Box's.
     VAT on the commission is deducted when Studio Nest has a TRN (Admin → Company).
   - Refunds the operations team charges to the bakery (service recovery, "Charged to: bakery") are deducted,
     including any delivery fee refunded, and the commission on the refunded food is returned (§8.1: commission
     net of food refunds). Each statement comes with Studio Nest's commission invoice (commissionInvoice.js). A morning with an open issue or a reconciliation mismatch is held and
     settled in a later week once it is cleared (§8.4). A negative week is carried forward.
   ============================================================ */
import { db, tx } from './db.js';
import { ApiError, bad, raiseException } from './rules.js';
import { stripeApi, stripeV2, paymentsMode, appUrl } from './payments.js';
import { bakeryShares } from './reconcile.js';
import { getCompany } from './settings.js';
import { issueCommissionInvoice, commissionInvoiceOf, commissionInvoiceHtml, statementNo } from './commissionInvoice.js';
import { dubaiTodayIso, addDaysIso } from '../src/domain/standards.js';

const VAT = 0.05;
/* Mornings before the first live week are never settled (test orders). Override with SETTLEMENTS_FROM=YYYY-MM-DD. */
export const settlementsFrom = () => (/^\d{4}-\d{2}-\d{2}$/.test(process.env.SETTLEMENTS_FROM || '') ? process.env.SETTLEMENTS_FROM : '2026-12-28');
const r2 = n => Math.round(Number(n) * 100) / 100;
const fils = n => Math.round(Number(n) * 100);

db.exec(`
CREATE TABLE IF NOT EXISTS settlements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bakery_id INTEGER NOT NULL REFERENCES bakeries(id),
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  mornings INTEGER NOT NULL DEFAULT 0,
  food_sales REAL NOT NULL DEFAULT 0,
  vat REAL NOT NULL DEFAULT 0,
  commission REAL NOT NULL DEFAULT 0,
  commission_vat REAL NOT NULL DEFAULT 0,
  deductions REAL NOT NULL DEFAULT 0,
  carried_in REAL NOT NULL DEFAULT 0,
  net REAL NOT NULL DEFAULT 0,
  held INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  transfer_id TEXT,
  transfer_error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_attempt INTEGER,
  manual_ref TEXT,
  paid_at TEXT,
  carried_to INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (bakery_id, period_end)
);
CREATE TABLE IF NOT EXISTS settlement_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  settlement_id INTEGER NOT NULL REFERENCES settlements(id),
  bakery_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  day_kind TEXT,
  day_id INTEGER,
  date TEXT,
  order_id TEXT,
  boxes INTEGER,
  food REAL NOT NULL DEFAULT 0,
  vat REAL NOT NULL DEFAULT 0,
  commission REAL NOT NULL DEFAULT 0,
  commission_vat REAL NOT NULL DEFAULT 0,
  deduction REAL NOT NULL DEFAULT 0,
  net REAL NOT NULL DEFAULT 0,
  note TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS settlement_sale_once ON settlement_lines(day_kind, day_id, bakery_id) WHERE kind = 'sale';
CREATE INDEX IF NOT EXISTS settlement_lines_of ON settlement_lines(settlement_id);
`);
const addCol = (table, col, def) => { if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); };
addCol('bakeries', 'email', 'TEXT');
addCol('bakeries', 'stripe_account_id', 'TEXT');
addCol('bakeries', 'stripe_status', 'TEXT');
addCol('bakeries', 'stripe_due', 'INTEGER');
addCol('bakeries', 'stripe_checked_at', 'TEXT');
/* service_recovery.charged_to / charged_bakery_id / settlement_line_id are added in server/fulfilment.js. */

export const STATUS = { nothing: 'Nothing to pay', awaiting: 'Awaiting Stripe setup', pending: 'Transfer pending', failed: 'Transfer failed', paid: 'Paid', bank: 'Paid by bank transfer', carried: 'Carried forward' };
const OPEN = [STATUS.awaiting, STATUS.pending, STATUS.failed];

/* ---------- Stripe connected accounts (Accounts v2, recipient, Express Dashboard) ---------- */
const bakeryRow = id => {
  const b = db.prepare('SELECT * FROM bakeries WHERE id = ?').get(Number(id));
  if (!b) throw new ApiError(404, 'not_found', 'Bakery not found.');
  return b;
};
const stripeOn = () => paymentsMode() === 'stripe';
const transfersStatus = acct => acct?.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.status || 'unknown';

/** Creates the bakery's connected account once (idempotent). Needs the bakery's email (Admin → Bakeries). */
export async function ensureStripeAccount(bakeryId) {
  const b = bakeryRow(bakeryId);
  if (b.stripe_account_id) return b.stripe_account_id;
  if (!stripeOn()) throw new ApiError(503, 'payment_unavailable', 'Stripe is not configured.');
  if (!b.email) throw bad('email_required', 'Add the bakery’s email in Admin → Bakeries first. Stripe needs it to open the bakery’s payout account.');
  const acct = await stripeV2('POST', '/core/accounts', {
    contact_email: b.email,
    display_name: String(b.name).slice(0, 100),
    dashboard: 'express',
    identity: { country: 'ae', entity_type: 'company', business_details: { registered_name: String(b.legal_name || b.name).slice(0, 100) } },
    configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
    defaults: { currency: 'aed', locales: ['en-GB'], responsibilities: { fees_collector: 'application', losses_collector: 'application' } },
    metadata: { bakery_id: String(b.id) },
    include: ['configuration.recipient', 'requirements']
  }, `mb-bakery-account-${b.id}`);
  db.prepare("UPDATE bakeries SET stripe_account_id = ?, stripe_status = ?, stripe_checked_at = datetime('now') WHERE id = ?").run(acct.id, transfersStatus(acct), b.id);
  return acct.id;
}

/** Reads the account from Stripe and caches whether it can receive transfers. */
export async function refreshStripeStatus(bakeryId) {
  const b = bakeryRow(bakeryId);
  if (!b.stripe_account_id || !stripeOn()) return stripeOf(b);
  const acct = await stripeV2('GET', `/core/accounts/${encodeURIComponent(b.stripe_account_id)}?include[0]=configuration.recipient&include[1]=requirements`);
  const due = (acct.requirements?.entries || []).filter(e => ['currently_due', 'past_due'].includes(e.minimum_deadline?.status)).length;
  db.prepare("UPDATE bakeries SET stripe_status = ?, stripe_due = ?, stripe_checked_at = datetime('now') WHERE id = ?").run(transfersStatus(acct), due, b.id);
  return stripeOf(bakeryRow(b.id));
}

/** What staff and the bakery see about the payout account. */
export function stripeOf(b) {
  const ready = b.stripe_status === 'active';
  return {
    connected: !!b.stripe_account_id, accountId: b.stripe_account_id || null, status: b.stripe_status || null, ready, requirementsDue: b.stripe_due || 0, checkedAt: b.stripe_checked_at || null,
    label: !b.stripe_account_id ? 'Not set up' : ready ? (b.stripe_due ? 'Active, Stripe needs more details' : 'Active') : b.stripe_status === 'pending' ? 'Stripe is checking the details' : 'Setup not finished'
  };
}

/** A single-use Stripe onboarding link. Only shown to the signed-in bakery (Stripe: never send it by message or email). */
export async function onboardingLink(bakeryId, baseUrl) {
  const acct = await ensureStripeAccount(bakeryId);
  const link = await stripeV2('POST', '/core/account_links', {
    account: acct,
    use_case: { type: 'account_onboarding', account_onboarding: { configurations: ['recipient'], return_url: `${baseUrl}/#/bakery?payouts=done`, refresh_url: `${baseUrl}/#/bakery?payouts=again` } }
  });
  return { url: link.url, expiresAt: link.expires_at || null };
}

/** A one-time sign-in link to the bakery's Stripe Express Dashboard (balance, payouts to its bank). */
export async function dashboardLink(bakeryId) {
  const b = bakeryRow(bakeryId);
  if (!b.stripe_account_id) throw bad('not_connected', 'Set up payouts with Stripe first.');
  const link = await stripeApi('POST', `/accounts/${encodeURIComponent(b.stripe_account_id)}/login_links`, {});
  return { url: link.url };
}

/* ---------- Weekly statements ---------- */
/** Sunday that ends the last complete Monday–Sunday week before `today`. */
export function lastWeekEnd(today = dubaiTodayIso()) {
  const dow = new Date(`${today}T12:00:00Z`).getUTCDay();   // 0 Sunday … 6 Saturday
  return addDaysIso(today, -(dow === 0 ? 7 : dow));
}

/** Amounts for `food` AED (VAT included when the bakery has a TRN) at the bakery's payout percentage. */
export function split(food, payoutPct, { bakeryVat, commissionVat }) {
  const payable = r2(food * payoutPct / 100);
  const commission = r2(food - payable);
  const cVat = commissionVat ? r2(commission * VAT) : 0;
  return { food: r2(food), vat: bakeryVat ? r2(food - food / (1 + VAT)) : 0, commission, commissionVat: cVat, net: r2(payable - cVat) };
}

const TABLE = { personal: 'order_days', business: 'business_days' };
const openIssue = (kind, id) => !!db.prepare('SELECT 1 FROM exceptions WHERE ref = ? AND resolved = 0').get(`${kind}:${id}`);

/** Delivered mornings of this bakery up to `end` that are not settled yet: [eligible, held]. */
function deliveredFor(bakeryId, end) {
  const from = settlementsFrom();
  const out = [], held = [];
  const settled = (kind, id) => !!db.prepare("SELECT 1 FROM settlement_lines WHERE kind = 'sale' AND day_kind = ? AND day_id = ? AND bakery_id = ?").get(kind, id, bakeryId);
  const consider = (kind, d) => {
    const share = bakeryShares(kind, d).find(s => s.bakeryId === bakeryId);
    if (!share || settled(kind, d.id)) return;
    const ok = d.reconcile_status === 'Reconciled' && !openIssue(kind, d.id);
    (ok ? out : held).push({ kind, d, share });
  };
  for (const d of db.prepare('SELECT * FROM order_days WHERE bakery_id = ? AND stage = 3 AND cancelled = 0 AND date BETWEEN ? AND ? ORDER BY date, id').all(bakeryId, from, end)) consider('personal', d);
  for (const d of db.prepare('SELECT * FROM business_days WHERE stage = 3 AND cancelled = 0 AND allocation IS NOT NULL AND date BETWEEN ? AND ? ORDER BY date, id').all(from, end)) consider('business', d);
  return [out, held];
}

/** Refunds charged to this bakery on delivered mornings, not yet deducted. */
function refundsFor(bakeryId, end) {
  return db.prepare(`SELECT s.* FROM service_recovery s WHERE s.charged_to = 'bakery' AND s.charged_bakery_id = ? AND s.settlement_line_id IS NULL
    AND s.type IN ('Partial Refund', 'Full Refund') AND s.amount > 0 ORDER BY s.id`).all(bakeryId).flatMap(s => {
    const d = db.prepare(`SELECT * FROM ${TABLE[s.day_kind]} WHERE id = ?`).get(s.day_id);
    if (!d || d.stage !== 3 || d.date > end || d.date < settlementsFrom()) return [];
    return [{ s, d }];
  });
}

/**
 * Makes the statement for one bakery and week (idempotent: one per bakery and week end).
 * Returns the settlement row, or null when there is nothing for that week.
 */
export function buildSettlement(bakeryId, end) {
  const existing = db.prepare('SELECT * FROM settlements WHERE bakery_id = ? AND period_end = ?').get(bakeryId, end);
  if (existing) return existing;
  const b = bakeryRow(bakeryId);
  const opts = { bakeryVat: !!String(b.trn || '').replace(/\D/g, ''), commissionVat: !!getCompany().company.trn };
  const pct = b.payout_pct ?? 85;
  const [sales, held] = deliveredFor(b.id, end);
  const refunds = refundsFor(b.id, end);
  const carry = db.prepare(`SELECT * FROM settlements WHERE bakery_id = ? AND status = ? AND carried_to IS NULL AND period_end < ? ORDER BY period_end`).all(b.id, STATUS.carried, end);
  if (!sales.length && !refunds.length && !carry.length) return null;
  const id = tx(() => {
    const id = Number(db.prepare('INSERT INTO settlements (bakery_id, period_start, period_end, status, held) VALUES (?, ?, ?, ?, ?)').run(b.id, addDaysIso(end, -6), end, STATUS.nothing, held.length).lastInsertRowid);
    const line = db.prepare(`INSERT INTO settlement_lines (settlement_id, bakery_id, kind, day_kind, day_id, date, order_id, boxes, food, vat, commission, commission_vat, deduction, net, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const { kind, d, share } of sales) {
      const m = split(share.food, pct, opts);
      line.run(id, b.id, 'sale', kind, d.id, d.date, d.order_id, share.boxes, m.food, m.vat, m.commission, m.commissionVat, 0, m.net, null);
    }
    /* A refund the bakery bears (§5.2): the whole refund is deducted (food part plus any delivery fee refunded), and
       the commission on the refunded food comes back to the bakery, with its VAT, so the commission is net of food
       refunds (§8.1). The line is negative commission; net = −(refund − commission returned − its VAT). */
    for (const { s, d } of refunds) {
      const food = bakeryShares(s.day_kind, d).find(x => x.bakeryId === b.id)?.food || 0;
      const foodPart = r2(Math.min(s.amount, food));
      const refund = r2(s.amount);
      const full = food > 0 ? split(food, pct, opts) : null;
      const back = full ? r2(foodPart * full.commission / food) : 0;
      const backVat = opts.commissionVat ? r2(back * VAT) : 0;
      const lid = Number(line.run(id, b.id, 'refund', s.day_kind, s.day_id, d.date, d.order_id, null, 0, 0, -back, -backVat, refund, -r2(refund - back - backVat), `${s.type}: ${String(s.reason).slice(0, 120)}`).lastInsertRowid);
      db.prepare('UPDATE service_recovery SET settlement_line_id = ? WHERE id = ?').run(lid, s.id);
    }
    for (const c of carry) {
      line.run(id, b.id, 'carry', null, null, c.period_end, null, null, 0, 0, 0, 0, -c.net, c.net, `Carried from the week ending ${c.period_end}`);
      db.prepare('UPDATE settlements SET carried_to = ? WHERE id = ?').run(id, c.id);
    }
    const t = db.prepare(`SELECT COUNT(CASE WHEN kind = 'sale' THEN 1 END) AS mornings, SUM(food) AS food, SUM(vat) AS vat, SUM(commission) AS commission, SUM(commission_vat) AS cvat,
      SUM(CASE WHEN kind = 'refund' THEN deduction ELSE 0 END) AS deductions, SUM(CASE WHEN kind = 'carry' THEN net ELSE 0 END) AS carried, SUM(net) AS net FROM settlement_lines WHERE settlement_id = ?`).get(id);
    const net = r2(t.net || 0);
    const status = net < 0 ? STATUS.carried : net === 0 ? STATUS.nothing : (b.stripe_account_id && b.stripe_status === 'active' && stripeOn() ? STATUS.pending : STATUS.awaiting);
    db.prepare('UPDATE settlements SET mornings = ?, food_sales = ?, vat = ?, commission = ?, commission_vat = ?, deductions = ?, carried_in = ?, net = ?, status = ? WHERE id = ?')
      .run(t.mornings || 0, r2(t.food || 0), r2(t.vat || 0), r2(t.commission || 0), r2(t.cvat || 0), r2(t.deductions || 0), r2(t.carried || 0), net, status, id);
    issueCommissionInvoice(id);   // §7.4: Studio Nest's commission invoice for this statement, same transaction
    return id;
  });
  return db.prepare('SELECT * FROM settlements WHERE id = ?').get(id);
}

/** Monday statements: from 09:00 Dubai time on Monday, every bakery's statement for the week that just ended. */
export function runWeeklySettlements(now = new Date(), { force = false } = {}) {
  const today = dubaiTodayIso(now);
  const end = lastWeekEnd(today);
  const hour = Number(now.toLocaleString('en-GB', { timeZone: 'Asia/Dubai', hour: '2-digit', hour12: false }));
  if (!force && today === addDaysIso(end, 1) && hour < 9) return [];
  if (end < settlementsFrom()) return [];
  const made = [];
  for (const b of db.prepare('SELECT id FROM bakeries').all()) {
    if (db.prepare('SELECT 1 FROM settlements WHERE bakery_id = ? AND period_end = ?').get(b.id, end)) continue;
    const s = buildSettlement(b.id, end);
    if (s) made.push(s);
  }
  return made;
}

/* ---------- Transfers ---------- */
let transferring = false;
/** Pays open statements by Stripe transfer to the bakery's connected account. Safe to call often:
    a statement is transferred at most once (Stripe idempotency plus a check of the transfer group before retrying). */
export async function processSettlementTransfers(now = Date.now()) {
  if (transferring || !stripeOn()) return 0;
  transferring = true;
  let n = 0;
  try {
    for (const s of db.prepare(`SELECT * FROM settlements WHERE status IN (${OPEN.map(() => '?').join(',')}) AND net > 0 ORDER BY id`).all(...OPEN)) {
      if (s.last_attempt && now - s.last_attempt < 60 * 60 * 1000 && s.status === STATUS.failed) continue;   // retry failures hourly
      const b = bakeryRow(s.bakery_id);
      if (!b.stripe_account_id) { db.prepare('UPDATE settlements SET status = ? WHERE id = ?').run(STATUS.awaiting, s.id); continue; }
      let st;
      try { st = await refreshStripeStatus(b.id); } catch (e) { console.error('[settlements] status', b.id, e.message); continue; }
      if (!st.ready) { db.prepare('UPDATE settlements SET status = ? WHERE id = ?').run(STATUS.awaiting, s.id); continue; }
      const group = `mb-settlement-${s.id}`;
      try {
        /* A transfer that went through on an earlier attempt (e.g. the reply was lost) is adopted, never repeated. */
        const prior = (await stripeApi('GET', `/transfers?transfer_group=${encodeURIComponent(group)}&limit=1`)).data?.[0];
        const tr = prior || await stripeApi('POST', '/transfers', {
          amount: fils(s.net), currency: 'aed', destination: b.stripe_account_id, transfer_group: group,
          description: `Morning Box settlement ${s.period_start} to ${s.period_end}`.slice(0, 250),
          metadata: { settlement: s.id, bakery: b.id, period_end: s.period_end }
        }, `${group}-${s.attempts}`);
        db.prepare("UPDATE settlements SET status = ?, transfer_id = ?, transfer_error = NULL, paid_at = datetime('now'), last_attempt = ? WHERE id = ?").run(STATUS.paid, tr.id, now, s.id);
        n++;
      } catch (e) {
        const msg = String(e.details?.stripeMessage || e.message).slice(0, 300);
        const attempts = s.attempts + 1;
        db.prepare('UPDATE settlements SET status = ?, transfer_error = ?, attempts = ?, last_attempt = ? WHERE id = ?').run(STATUS.failed, msg, attempts, now, s.id);
        if (attempts === 3) raiseException({ ref: `settlement:${s.id}`, kind: 'Settlement Transfer Failed', category: 'Bakery', responsibleParty: b.name, owner: 'Finance',
          note: `${b.name}, week ending ${s.period_end}, AED ${s.net.toFixed(2)}: ${msg}`, action: 'Check the Stripe balance (platform payouts must leave enough for Monday transfers) and retry, or pay by bank transfer and record it' });
        console.error(`[settlements] #${s.id} transfer failed:`, msg);
      }
    }
  } finally { transferring = false; }
  return n;
}

/** Staff record a statement paid outside Stripe (bank transfer), with the bank reference. */
export function markPaidManually(id, reference) {
  const s = db.prepare('SELECT * FROM settlements WHERE id = ?').get(Number(id));
  if (!s) throw new ApiError(404, 'not_found', 'Statement not found.');
  if (!OPEN.includes(s.status)) throw bad('not_open', `This statement is ${s.status.toLowerCase()}.`);
  const ref = String(reference || '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 80);
  if (!ref) throw bad('reference_required', 'Enter the bank transfer reference.');
  db.prepare("UPDATE settlements SET status = ?, manual_ref = ?, paid_at = datetime('now') WHERE id = ?").run(STATUS.bank, ref, s.id);
  return settlementOut(db.prepare('SELECT * FROM settlements WHERE id = ?').get(s.id));
}

/* ---------- Views ---------- */
export function settlementOut(s) {
  const b = db.prepare('SELECT name FROM bakeries WHERE id = ?').get(s.bakery_id);
  const ci = commissionInvoiceOf(s.id);
  return { commissionInvoice: ci ? { no: ci.no, type: ci.type, total: ci.total, issueDate: ci.issue_date } : null, id: s.id, bakeryId: s.bakery_id, bakery: b?.name || '', periodStart: s.period_start, periodEnd: s.period_end, mornings: s.mornings, foodSales: s.food_sales, vat: s.vat,
    commission: s.commission, commissionVat: s.commission_vat, deductions: s.deductions, carriedIn: s.carried_in, net: s.net, held: s.held, status: s.status,
    transferId: s.transfer_id, transferError: s.transfer_error, manualRef: s.manual_ref, paidAt: s.paid_at, createdAt: s.created_at };
}
export const settlementsList = (bakeryId = null) => (bakeryId
  ? db.prepare('SELECT * FROM settlements WHERE bakery_id = ? ORDER BY period_end DESC, id DESC LIMIT 60').all(bakeryId)
  : db.prepare('SELECT * FROM settlements ORDER BY period_end DESC, id DESC LIMIT 200').all()).map(settlementOut);

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => Number(n || 0).toFixed(2);
const ukDate = iso => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** Printable weekly statement (§8.3: food sales, taxes, commission, refunds, adjustments and net amount payable). */
export function statementHtml(id, { bakeryId = null } = {}) {
  const s = db.prepare('SELECT * FROM settlements WHERE id = ?').get(Number(id));
  if (!s || (bakeryId && s.bakery_id !== bakeryId)) throw new ApiError(404, 'not_found', 'Statement not found.');
  const b = bakeryRow(s.bakery_id);
  const co = getCompany().company;
  const lines = db.prepare('SELECT * FROM settlement_lines WHERE settlement_id = ? ORDER BY kind DESC, date, id').all(s.id);
  const sales = lines.filter(l => l.kind === 'sale'), other = lines.filter(l => l.kind !== 'sale');
  /* The agreed rate, from the bakery's payout percentage (per-line rounding would show e.g. 14.99%). */
  const pct = s.food_sales > 0 ? (1 - (b.payout_pct ?? 85) / 100) * (s.vat > 0 ? 1 + VAT : 1) * 100 : null;
  const row = l => `<tr><td>${esc(ukDate(l.date))}</td><td>${esc(l.order_id || '')}</td><td style="text-align:right">${l.boxes ?? ''}</td><td style="text-align:right">${money(l.food)}</td><td style="text-align:right">${money(l.commission)}</td>${s.commission_vat ? `<td style="text-align:right">${money(l.commission_vat)}</td>` : ''}<td style="text-align:right">${money(l.net)}</td></tr>`;
  const notes = [pct != null && `${pct.toFixed(2)}% of food sales excluding VAT`, s.deductions && 'net of food refunds'].filter(Boolean);
  const commissionNote = notes.length ? ` (${notes.join(', ')})` : '';
  const ci = commissionInvoiceOf(s.id);
  const ciLine = ci ? `<br><b>Commission ${ci.type === 'credit' ? 'credit note' : 'invoice'}:</b> ${esc(ci.no)}` : '';
  const refundRow = l => `<tr><td>${esc(ukDate(l.date))}</td><td>${esc(l.order_id || '')}</td><td>${esc(l.note || '')}</td><td style="text-align:right">${l.kind === 'refund' ? `−${money(l.deduction)}` : ''}</td><td style="text-align:right">${l.kind === 'refund' ? money(-(l.commission + l.commission_vat)) : ''}</td><td style="text-align:right">${money(l.net)}</td></tr>`;
  const paid = s.status === STATUS.paid ? `Paid by Stripe transfer ${esc(s.transfer_id)} on ${esc(s.paid_at)}` : s.status === STATUS.bank ? `Paid by bank transfer, reference ${esc(s.manual_ref)}, on ${esc(s.paid_at)}` : esc(s.status);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Settlement statement ${esc(s.period_end)} · ${esc(b.name)}</title>
<style>body{font:14px/1.5 -apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#222;max-width:860px;margin:24px auto;padding:0 16px}h1{font-size:22px;margin:0 0 4px}table{width:100%;border-collapse:collapse;margin:12px 0}th,td{border-bottom:1px solid #ddd;padding:6px 4px;text-align:left;vertical-align:top}th{font-size:12px;text-transform:uppercase;color:#555}.tot td{border:0;padding:3px 4px}.big td{font-weight:700;font-size:16px;border-top:2px solid #222}.muted{color:#666;font-size:12px}@media print{button{display:none}}</style></head><body>
<button onclick="window.print()" style="float:right">Print</button>
<h1>Weekly settlement statement</h1>
<div class="muted">Morning Box (${esc(co.name || 'Studio Nest L.L.C-FZ')}) to ${esc(b.legal_name || b.name)}${b.trn ? `, TRN ${esc(b.trn)}` : ''}</div>
<p><b>Period:</b> ${esc(ukDate(s.period_start))} to ${esc(ukDate(s.period_end))} (Monday to Sunday)<br><b>Statement no.:</b> ${statementNo(s.id)}${ciLine}<br><b>Status:</b> ${paid}</p>
<h3>Delivered mornings</h3>
<table><tr><th>Date</th><th>Order</th><th style="text-align:right">Boxes</th><th style="text-align:right">Food sales AED (incl. VAT)</th><th style="text-align:right">Commission AED</th>${s.commission_vat ? '<th style="text-align:right">VAT on commission AED</th>' : ''}<th style="text-align:right">Payable AED</th></tr>
${sales.map(row).join('') || '<tr><td colspan="7">No delivered mornings in this statement.</td></tr>'}</table>
${other.length ? `<h3>Refunds and adjustments</h3><table><tr><th>Date</th><th>Order</th><th>Detail</th><th style="text-align:right">Refund AED</th><th style="text-align:right">Commission returned AED</th><th style="text-align:right">Net AED</th></tr>${other.map(refundRow).join('')}</table>` : ''}
<table class="tot">
<tr><td>Food sales (VAT included)</td><td style="text-align:right">${money(s.food_sales)}</td></tr>
${s.vat ? `<tr><td>of which VAT 5% (the bakery's output VAT)</td><td style="text-align:right">${money(s.vat)}</td></tr>` : ''}
<tr><td>Morning Box commission${commissionNote}</td><td style="text-align:right">${s.commission < 0 ? '+' : '−'}${money(Math.abs(s.commission))}</td></tr>
${s.commission_vat ? `<tr><td>VAT 5% on commission</td><td style="text-align:right">${s.commission_vat < 0 ? '+' : '−'}${money(Math.abs(s.commission_vat))}</td></tr>` : ''}
${s.deductions ? `<tr><td>Refunds borne by the bakery (§5.2)</td><td style="text-align:right">−${money(s.deductions)}</td></tr>` : ''}
${s.carried_in ? `<tr><td>Carried from earlier weeks</td><td style="text-align:right">${money(s.carried_in)}</td></tr>` : ''}
<tr class="big"><td>Net amount payable</td><td style="text-align:right">AED ${money(s.net)}</td></tr></table>
${s.held ? `<p class="muted">${s.held} delivered morning${s.held === 1 ? ' is' : 's are'} held because of an open issue or a record that doesn’t match yet. ${s.held === 1 ? 'It is' : 'They are'} settled in a later statement once cleared (§8.4).</p>` : ''}
<p class="muted">Only mornings confirmed as delivered are settled (§8.3). Stripe processing fees are borne by Morning Box (§8.2). Payment goes to the bakery's Stripe account and from there to its bank account.</p>
</body></html>`;
}

/* ---------- Routes ---------- */
const later = fn => (req, res, next) => Promise.resolve(fn(req, res)).then(v => res.json(v)).catch(next);

/** Admin (operations key): statements, manual payment, retries, and each bakery's Stripe account. */
export function settlementAdminRoutes(router) {
  router.get('/settlements', (_req, res) => res.json({ items: settlementsList(), from: settlementsFrom(), stripe: stripeOn() }));
  router.get('/settlements/:id/statement', (req, res) => res.json({ html: statementHtml(req.params.id) }));
  router.get('/settlements/:id/commission-invoice', (req, res) => res.json({ html: commissionInvoiceHtml(req.params.id) }));
  /* Make last week's statements now (they are also made automatically every Monday from 09:00). */
  router.post('/settlements/run', later(async () => { const made = runWeeklySettlements(new Date(), { force: true }); await processSettlementTransfers(); return { made: made.length }; }));
  router.post('/settlements/:id/paid', (req, res) => res.json(markPaidManually(req.params.id, req.body?.reference)));
  router.post('/settlements/:id/retry', later(async req => {
    db.prepare('UPDATE settlements SET last_attempt = NULL WHERE id = ?').run(Number(req.params.id));
    await processSettlementTransfers();
    return settlementOut(db.prepare('SELECT * FROM settlements WHERE id = ?').get(Number(req.params.id)));
  }));
  router.get('/bakeries/:id/stripe', later(req => refreshStripeStatus(req.params.id)));
}

/** Bakery View (bakery access code): payout setup, the Stripe dashboard and weekly statements. */
export function settlementBakeryRoutes(router) {
  router.get('/payouts', later(async req => {
    let stripe = stripeOf(req.bakery);
    if (req.bakery.stripe_account_id && stripeOn()) stripe = await refreshStripeStatus(req.bakery.id).catch(() => stripe);
    return { available: stripeOn(), stripe, statements: settlementsList(req.bakery.id) };
  }));
  router.post('/payouts/onboard', later(req => onboardingLink(req.bakery.id, appUrl(req))));
  router.post('/payouts/dashboard', later(req => dashboardLink(req.bakery.id)));
  router.get('/statements/:id', (req, res) => res.json({ html: statementHtml(req.params.id, { bakeryId: req.bakery.id }) }));
  router.get('/statements/:id/commission-invoice', (req, res) => res.json({ html: commissionInvoiceHtml(req.params.id, { bakeryId: req.bakery.id }) }));
}
