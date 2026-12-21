/* Weekly bakery settlements and Stripe Connect payouts (Bakery Partner Agreement §5.2, §7.3, §8, Appendix C). */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.TZ = 'Asia/Dubai';
process.env.DB_FILE = ':memory:';
process.env.SETTLEMENTS_FROM = '2027-01-04';
const { db } = await import('../server/db.js');
const { createApp } = await import('../server/app.js');
const S = await import('../server/settlement.js');
const { applyRemedy } = await import('../server/fulfilment.js');

/* ---------- A fake Stripe ---------- */
const realFetch = globalThis.fetch;
let calls = [];
let transfersOk = true;
let capability = 'active';
const transfers = [];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (!u.startsWith('https://api.stripe.com/')) return realFetch(url, init);
  const ok = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  const fail = (status, message) => new Response(JSON.stringify({ error: { message, code: 'x' } }), { status });
  const path = u.replace('https://api.stripe.com', '');
  calls.push({ method: init.method, path, headers: init.headers, body: init.body });
  if (init.method === 'POST' && path === '/v2/core/accounts') { const b = JSON.parse(init.body); return ok({ id: 'acct_test_1', contact_email: b.contact_email, configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: 'pending' } } } } } }); }
  if (init.method === 'GET' && path.startsWith('/v2/core/accounts/')) return ok({ id: 'acct_test_1', configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: capability } } } } }, requirements: { entries: [] } });
  if (init.method === 'POST' && path === '/v2/core/account_links') return ok({ url: 'https://connect.stripe.test/onboard', expires_at: '2027-01-01T00:00:00Z' });
  if (init.method === 'POST' && /^\/v1\/accounts\/[^/]+\/login_links$/.test(path)) return ok({ url: 'https://connect.stripe.test/express' });
  if (init.method === 'GET' && path.startsWith('/v1/transfers?')) { const g = decodeURIComponent(path.match(/transfer_group=([^&]+)/)[1]); return ok({ data: transfers.filter(t => t.transfer_group === g) }); }
  if (init.method === 'POST' && path === '/v1/transfers') {
    if (!transfersOk) return fail(400, 'Insufficient funds in Stripe balance');
    const p = Object.fromEntries(new URLSearchParams(String(init.body)));
    const t = { id: `tr_${transfers.length + 1}`, ...p, amount: Number(p.amount) }; transfers.push(t); return ok(t);
  }
  return fail(400, `unexpected ${init.method} ${path}`);
};

let server, base;
before(async () => { server = createApp().listen(0); await new Promise(r => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}/api`; });
after(() => { server.close(); globalThis.fetch = realFetch; delete process.env.STRIPE_SECRET_KEY; });
beforeEach(() => { process.env.STRIPE_SECRET_KEY = 'sk_test_x'; calls = []; transfersOk = true; capability = 'active'; });

/* ---------- Fixtures ---------- */
const bakery = (over = {}) => Number(db.prepare(`INSERT INTO bakeries (name, area, distance_km, daily_capacity, status, payout_pct, trn, legal_name, email, licence_no)
  VALUES (?, 'Sobha Hartland I', 1, 50, 'Active', ?, ?, ?, ?, '1')`).run(over.name || 'La Vue Restaurant', over.payout ?? 85.7143, over.trn ?? '104623180700003', 'LA VUE RESTAURANT L.L.C', over.email ?? 'lavue@example.com').lastInsertRowid);
const user = Number(db.prepare("INSERT INTO users (mobile, first_name) VALUES ('+971500009999', 'Test')").run().lastInsertRowid);
let orderNo = 0;
/** A personal morning: food 32 (before any discount), delivery fee 3. */
function morning(bakeryId, date, { stage = 3, reconciled = true, gross = 32, price = 35, fee = 3 } = {}) {
  const id = `MB-T${++orderNo}`;
  db.prepare("INSERT INTO orders (id, user_id, payment_method, payment_ref, total) VALUES (?, ?, 'card', 'pi_x', ?)").run(id, user, price);
  const r = db.prepare(`INSERT INTO order_days (order_id, date, window, context, cfg, trace, price, address, gross, delivery_fee, bakery_id, stage, reconcile_status)
    VALUES (?, ?, 'w1', 'regular', '{}', '{}', ?, '{}', ?, ?, ?, ?, ?)`).run(id, date, price, gross, fee, bakeryId, stage, reconciled ? 'Reconciled' : 'Mismatch');
  return { orderId: id, dayId: Number(r.lastInsertRowid) };
}
const lines = id => db.prepare('SELECT * FROM settlement_lines WHERE settlement_id = ? ORDER BY id').all(id);
const r2 = n => Math.round(n * 100) / 100;
const { SUPPLIER } = await import('../server/company.js');
const CI = await import('../server/commissionInvoice.js');
const invoiceOf = id => { const row = CI.commissionInvoiceOf(id); return row && { ...row, d: CI.commissionInvoiceData(row) }; };

test('commission invoice: one per statement, matching it exactly; no VAT while Studio Nest has no TRN', () => {
  const was = SUPPLIER.trn; SUPPLIER.trn = '';
  try {
    const b = bakery({ name: 'Invoice Bakery One' });
    morning(b, '2027-01-04'); morning(b, '2027-01-05');
    const s = S.buildSettlement(b, '2027-01-10');
    const inv = invoiceOf(s.id);
    assert.match(inv.no, /^SN-COM-\d{5}$/);
    assert.equal(inv.type, 'invoice');
    assert.equal(inv.d.totals.taxable, s.commission);
    assert.equal(inv.d.totals.vat, 0);
    assert.equal(inv.d.totals.total, 9.14);       // 2 × 4.57
    assert.equal(inv.d.buyer.legalName, 'LA VUE RESTAURANT L.L.C');
    assert.equal(inv.d.buyer.trn, '104623180700003');
    assert.equal(inv.d.seller.name, SUPPLIER.name);
    assert.equal(inv.d.settlementNo, CI.statementNo(s.id));
    const html = CI.commissionInvoiceHtml(s.id);
    assert.match(html, /Commission Invoice/);
    assert.doesNotMatch(html, /Tax Invoice/);
    assert.match(html, /Nothing to pay/);
    assert.match(S.statementHtml(s.id), new RegExp(inv.no));
    assert.equal(S.settlementsList(b)[0].commissionInvoice.no, inv.no);
    assert.equal(S.buildSettlement(b, '2027-01-10').id, s.id);
    assert.equal(CI.issueCommissionInvoice(s.id).no, inv.no, 'never issued twice for one statement');
  } finally { SUPPLIER.trn = was; }
});

test('commission invoice with a Studio Nest TRN is a Tax Invoice with VAT 5% on the commission, equal to the statement', () => {
  const was = SUPPLIER.trn; SUPPLIER.trn = '100000000000003';
  try {
    const b = bakery({ name: 'Invoice Bakery Two' });
    const a = morning(b, '2027-01-04'); morning(b, '2027-01-05');
    applyRemedy('personal', a.dayId, { type: 'Partial Refund', amount: 10, reason: 'Missing item', chargedTo: 'bakery' });
    const s = S.buildSettlement(b, '2027-01-10');
    const inv = invoiceOf(s.id);
    assert.equal(inv.d.vatApplies, true);
    assert.equal(inv.d.seller.trn, '100000000000003');
    assert.equal(inv.d.lines.length, 2, 'commission line and the commission returned on the refund');
    assert.equal(inv.d.lines[1].taxable, -1.43);  // 10 × 4.57 / 32
    assert.equal(inv.d.totals.taxable, s.commission);
    assert.equal(inv.d.totals.vat, s.commission_vat);
    assert.equal(inv.d.totals.total, r2(s.commission + s.commission_vat));
    assert.equal(r2(s.food_sales - s.commission - s.commission_vat - s.deductions), s.net, 'the statement adds up');
    assert.match(CI.commissionInvoiceHtml(s.id), /Tax Invoice/);
  } finally { SUPPLIER.trn = was; }
});

test('a week where refunds outweigh the commission gets a credit note against the last invoice', () => {
  const b = bakery({ name: 'Invoice Bakery Three' });
  const a = morning(b, '2027-01-04');
  const first = invoiceOf(S.buildSettlement(b, '2027-01-10').id);
  applyRemedy('personal', a.dayId, { type: 'Full Refund', reason: 'Complaint after payout', chargedTo: 'bakery' });
  const s2 = S.buildSettlement(b, '2027-01-17');
  const cn = invoiceOf(s2.id);
  assert.match(cn.no, /^SN-COM-CN-\d{5}$/);
  assert.equal(cn.type, 'credit');
  assert.equal(cn.ref_no, first.no);
  assert.equal(cn.d.totals.total, 4.57);         // the commission credited back
  assert.ok(cn.seq > first.seq, 'one running number sequence');
});

test('commission invoices: admin can open any; a bakery only its own', async () => {
  const { createHash } = await import('node:crypto');
  const b = bakery({ name: 'Invoice Bakery Four' });
  const other = bakery({ name: 'Invoice Bakery Five' });
  morning(b, '2027-01-04');
  const s = S.buildSettlement(b, '2027-01-10');
  db.prepare('UPDATE bakeries SET access_hash = ? WHERE id = ?').run(createHash('sha256').update('444455556666').digest('hex'), b);
  db.prepare('UPDATE bakeries SET access_hash = ? WHERE id = ?').run(createHash('sha256').update('777788889999').digest('hex'), other);
  const own = await fetch(`${base}/bakery/statements/${s.id}/commission-invoice`, { headers: { 'x-bakery-code': '444455556666' } });
  assert.equal(own.status, 200);
  assert.match((await own.json()).html, /SN-COM-/);
  assert.equal((await fetch(`${base}/bakery/statements/${s.id}/commission-invoice`, { headers: { 'x-bakery-code': '777788889999' } })).status, 404);
  assert.equal((await fetch(`${base}/bakery/statements/${s.id}/commission-invoice`)).status, 401);
});

/* ---------- Money ---------- */
test('commission is 15% of the food price excluding VAT; VAT on commission only with a Studio Nest TRN', () => {
  const m = S.split(32, 85.7143, { bakeryVat: true, commissionVat: false });
  assert.equal(m.vat, 1.52);                    // 32 − 32/1.05
  assert.equal(m.commission, 4.57);             // 15% × 30.48
  assert.equal(m.net, 27.43);
  assert.equal(Math.round(m.commission / (32 - m.vat) * 1000) / 10, 15);
  const v = S.split(32, 85.7143, { bakeryVat: true, commissionVat: true });
  assert.equal(v.commissionVat, 0.23);
  assert.equal(v.net, 27.2);
});

test('week end is the Sunday of the last complete Monday–Sunday week', () => {
  assert.equal(S.lastWeekEnd('2027-01-11'), '2027-01-10');   // Monday → yesterday
  assert.equal(S.lastWeekEnd('2027-01-10'), '2027-01-03');   // Sunday → the Sunday before
  assert.equal(S.lastWeekEnd('2027-01-13'), '2027-01-10');
});

test('only delivered, reconciled mornings of the week are settled; open issues and mismatches are held, future mornings never', () => {
  const b = bakery({ name: 'Bakery One' });
  morning(b, '2027-01-04');                                   // Monday, delivered
  morning(b, '2027-01-10');                                   // Sunday, delivered
  morning(b, '2027-01-06', { stage: 1 });                     // not delivered
  morning(b, '2027-01-07', { reconciled: false });            // record mismatch → held
  const disputed = morning(b, '2027-01-08');                  // open issue → held
  db.prepare("INSERT INTO exceptions (ref, kind) VALUES (?, 'Complaint')").run(`personal:${disputed.dayId}`);
  morning(b, '2027-01-12');                                   // next week: not in this statement
  morning(b, '2027-01-02');                                   // before settlements start: never
  const s = S.buildSettlement(b, '2027-01-10');
  assert.equal(s.mornings, 2);
  assert.equal(s.held, 2);
  assert.equal(s.food_sales, 64);
  assert.equal(s.net, 54.86);
  assert.equal(s.status, S.STATUS.awaiting, 'no Stripe account yet');
  /* Idempotent: the same week is never made twice, and a settled morning never appears again. */
  assert.equal(S.buildSettlement(b, '2027-01-10').id, s.id);
  db.prepare("UPDATE exceptions SET resolved = 1 WHERE ref = ?").run(`personal:${disputed.dayId}`);
  const next = S.buildSettlement(b, '2027-01-17');
  assert.equal(next.mornings, 2, 'the cleared morning and the next week’s morning');
  assert.equal(next.held, 1, 'the mismatch is still held');
});

test('a refund charged to the bakery is deducted in full and its food commission returned (§8.1 net of food refunds); Morning Box refunds are not', () => {
  const b = bakery({ name: 'Bakery Two' });
  const a = morning(b, '2027-01-04');
  const c = morning(b, '2027-01-05');
  applyRemedy('personal', a.dayId, { type: 'Full Refund', reason: 'Wrong items', chargedTo: 'bakery' });          // 35 = 32 food + 3 fee
  applyRemedy('personal', c.dayId, { type: 'Partial Refund', amount: 10, reason: 'Late delivery', chargedTo: 'morning_box' });
  const s = S.buildSettlement(b, '2027-01-10');
  const refund = lines(s.id).find(l => l.kind === 'refund');
  assert.equal(refund.deduction, 35);           // the whole refund: 32 food + 3 delivery fee
  assert.equal(refund.commission, -4.57);       // the commission on the 32 refunded food comes back
  assert.equal(refund.net, -30.43);             // the bakery's real cost: 27.43 + 3.00
  assert.equal(s.commission, 4.57);             // 2 × 4.57 on sales − 4.57 returned: commission on net food only
  assert.equal(s.deductions, 35);
  assert.equal(s.net, 24.43);                   // 64 − 4.57 − 35
  assert.equal(r2(s.food_sales - s.commission - s.commission_vat - s.deductions), s.net, 'the statement adds up');
  assert.throws(() => applyRemedy('personal', morning(b, '2027-01-06', { stage: 1 }).dayId, { type: 'Full Refund', reason: 'x', chargedTo: 'bakery' }), /delivered morning/);
});

test('a negative week is carried forward into the next statement', () => {
  const b = bakery({ name: 'Bakery Three' });
  const a = morning(b, '2027-01-04');
  S.buildSettlement(b, '2027-01-10');
  applyRemedy('personal', a.dayId, { type: 'Full Refund', reason: 'Complaint after payout', chargedTo: 'bakery' });
  const s2 = S.buildSettlement(b, '2027-01-17');
  assert.equal(s2.status, S.STATUS.carried);
  assert.equal(s2.net, -30.43);
  morning(b, '2027-01-18'); morning(b, '2027-01-19');
  const s3 = S.buildSettlement(b, '2027-01-24');
  assert.equal(s3.carried_in, -30.43);
  assert.equal(s3.net, 24.43);
});

test('transfers: one Stripe transfer per statement once the bakery’s account is active; failures retry without paying twice', async () => {
  const b = bakery({ name: 'Bakery Four', email: 'four@example.com' });
  morning(b, '2027-01-04'); morning(b, '2027-01-05');
  /* Onboarding creates a recipient account with Express dashboard; Morning Box pays the fees and owns losses. */
  const link = await S.onboardingLink(b, 'https://morningbox.ae');
  assert.equal(link.url, 'https://connect.stripe.test/onboard');
  const create = JSON.parse(calls.find(c => c.path === '/v2/core/accounts').body);
  assert.equal(create.dashboard, 'express');
  assert.deepEqual(create.defaults.responsibilities, { fees_collector: 'application', losses_collector: 'application' });
  assert.equal(create.configuration.recipient.capabilities.stripe_balance.stripe_transfers.requested, true);
  assert.equal(create.identity.country, 'ae');
  const linkReq = JSON.parse(calls.find(c => c.path === '/v2/core/account_links').body);
  assert.deepEqual(linkReq.use_case.account_onboarding.configurations, ['recipient']);
  assert.equal(calls.find(c => c.path === '/v2/core/accounts').headers['stripe-version'], '2026-11-18.endive');

  capability = 'pending';
  const s = S.buildSettlement(b, '2027-01-10');
  await S.processSettlementTransfers();
  assert.equal(db.prepare('SELECT status FROM settlements WHERE id = ?').get(s.id).status, S.STATUS.awaiting, 'waits until Stripe activates the account');

  capability = 'active'; transfersOk = false;
  await S.processSettlementTransfers();
  const failed = db.prepare('SELECT * FROM settlements WHERE id = ?').get(s.id);
  assert.equal(failed.status, S.STATUS.failed);
  assert.match(failed.transfer_error, /Insufficient funds/);

  transfersOk = true;
  await S.processSettlementTransfers();          // within the hour: not retried yet
  assert.equal(db.prepare('SELECT status FROM settlements WHERE id = ?').get(s.id).status, S.STATUS.failed);
  await S.processSettlementTransfers(Date.now() + 2 * 3600e3);
  const paid = db.prepare('SELECT * FROM settlements WHERE id = ?').get(s.id);
  assert.equal(paid.status, S.STATUS.paid);
  const tr = transfers.filter(t => t.transfer_group === `mb-settlement-${s.id}`);
  assert.equal(tr.length, 1);
  assert.equal(tr[0].amount, 5486);
  assert.equal(tr[0].currency, 'aed');
  assert.equal(tr[0].destination, 'acct_test_1');
  /* Running again never pays twice. */
  db.prepare('UPDATE settlements SET status = ? WHERE id = ?').run(S.STATUS.pending, s.id);
  await S.processSettlementTransfers(Date.now() + 4 * 3600e3);
  assert.equal(transfers.filter(t => t.transfer_group === `mb-settlement-${s.id}`).length, 1);
});

test('bank transfer can be recorded for an open statement; statements are only visible to their own bakery', async () => {
  const b = bakery({ name: 'Bakery Five' });
  const other = bakery({ name: 'Bakery Six' });
  morning(b, '2027-01-04');
  const s = S.buildSettlement(b, '2027-01-10');
  assert.throws(() => S.markPaidManually(s.id, ''), /reference/);
  const out = S.markPaidManually(s.id, 'CBD-12345');
  assert.equal(out.status, S.STATUS.bank);
  assert.throws(() => S.markPaidManually(s.id, 'again'), /paid by bank transfer/);
  assert.match(S.statementHtml(s.id, { bakeryId: b }), /Net amount payable/);
  assert.throws(() => S.statementHtml(s.id, { bakeryId: other }), /not found/i);
});

test('Monday run makes statements only from 09:00 Dubai time, once', () => {
  const b = bakery({ name: 'Bakery Seven' });
  morning(b, '2027-02-01');
  const early = S.runWeeklySettlements(new Date('2027-02-08T08:30:00+04:00'));
  assert.equal(early.filter(s => s.bakery_id === b).length, 0);
  const made = S.runWeeklySettlements(new Date('2027-02-08T09:05:00+04:00'));
  assert.equal(made.filter(s => s.bakery_id === b).length, 1);
  assert.equal(S.runWeeklySettlements(new Date('2027-02-08T10:00:00+04:00')).filter(s => s.bakery_id === b).length, 0);
});

test('bakery panel: payouts status, Stripe setup link and statements need the bakery access code', async () => {
  const { createHash } = await import('node:crypto');
  const b = bakery({ name: 'Bakery Eight', email: 'eight@example.com' });
  db.prepare('UPDATE bakeries SET access_hash = ? WHERE id = ?').run(createHash('sha256').update('111122223333').digest('hex'), b);
  const h = { 'x-bakery-code': '111122223333', 'content-type': 'application/json' };
  assert.equal((await fetch(`${base}/bakery/payouts`)).status, 401);
  const p = await (await fetch(`${base}/bakery/payouts`, { headers: h })).json();
  assert.equal(p.stripe.connected, false);
  assert.equal(p.available, true);
  process.env.APP_URL = 'https://morningbox.ae';
  const link = await (await fetch(`${base}/bakery/payouts/onboard`, { method: 'POST', headers: h })).json();
  delete process.env.APP_URL;
  assert.equal(link.url, 'https://connect.stripe.test/onboard');
  const req = JSON.parse(calls.filter(c => c.path === '/v2/core/account_links').pop().body);
  assert.equal(req.use_case.account_onboarding.return_url, 'https://morningbox.ae/#/bakery?payouts=done');
});
