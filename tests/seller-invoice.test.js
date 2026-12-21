/* The partner bakery's invoice to the customer (client, 9 Dec 2026): the bakery serving the delivery area is chosen
   before payment and shown as "Sold by"; it stays the seller and issues the invoice right after payment.
   Arabic and English; VAT and TRN only when the bakery is VAT-registered. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.TZ = 'Asia/Dubai';
process.env.DB_FILE = ':memory:';
const { createApp } = await import('../server/app.js');
const { db } = await import('../server/db.js');
const { allocate } = await import('../server/allocation.js');
const { issueSellerInvoices } = await import('../server/sellerInvoice.js');
const { orderableDates, isoDate } = await import('../src/domain/standards.js');
const { recommendDay } = await import('../src/domain/app.js');

let server, base;
before(async () => { server = createApp().listen(0); await new Promise(r => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}/api`; });
after(() => server.close());
const call = async (method, path, body, token) => {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, body: type.includes('json') ? await res.json() : await res.text() };
};
const signIn = async mobile => {
  const { devCode } = (await call('POST', '/auth/otp', { mobile })).body;
  return (await call('POST', '/auth/verify', { mobile, code: devCode, firstName: 'Layla' })).body.token;
};
const profile = { eatingStyle: 'flexible', preferences: ['savory'], dietary: [], allergies: [] };
const dates = orderableDates(new Date(), 14).map(isoDate);
const address = { building: 'Gate Village 4', unit: 'Floor 2', area: 'DIFC', handover: 'reception' };
const bodyFor = date => {
  const r = recommendDay(profile, 'regular');
  return { days: [{ date, context: 'regular', recipeId: r.primary.recipeId, components: r.primary.components, size: 'regular', addons: [], window: 'w2' }], address };
};
/* The nearest active bakery is the one chosen; give it invoice details first. */
const nearest = () => db.prepare("SELECT id FROM bakeries WHERE status = 'Active' ORDER BY distance_km LIMIT 1").get().id;

test('the seller is shown before payment, kept on the order, and issues a Tax Invoice in Arabic and English', async () => {
  const id0 = nearest();
  db.prepare("UPDATE bakeries SET name = 'Lavu Restaurant', name_ar = 'مطعم لافو', legal_name = 'Lavu Restaurant L.L.C', trn = '100123456700003', legal_address = 'Al Quoz 1, Dubai' WHERE id = ?").run(id0);
  const date = dates[3];
  const t = await signIn('500000971');
  await call('PUT', '/me/profile', profile, t);

  const preview = await call('POST', '/orders/sellers', bodyFor(date), t);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body.days[0].sellers.map(s => [s.name, s.nameAr]), [['Lavu Restaurant', 'مطعم لافو']]);

  const placed = await call('POST', '/orders', bodyFor(date), t);
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const id = placed.body.id;
  const day = db.prepare('SELECT bakery_id, seller_fixed FROM order_days WHERE order_id = ?').get(id);
  assert.equal(day.bakery_id, id0, 'the bakery shown at checkout is the seller');
  assert.equal(day.seller_fixed, 1);

  /* Issued at payment, not at the cutoff. */
  const order = (await call('GET', `/orders/${id}`, null, t)).body;
  assert.equal(order.days[0].invoices.length, 1);
  const no = order.days[0].invoices[0];
  assert.match(no, /^LAVU-B\d+-\d{5}$/);
  assert.equal(issueSellerInvoices(), 0, 'never issued twice');

  /* The allocation keeps the seller, provisional or final. */
  allocate(date, { final: false });
  allocate(date, { final: true });
  assert.equal(db.prepare('SELECT bakery_id FROM order_days WHERE order_id = ?').get(id).bakery_id, id0);

  const page = await call('GET', `/invoices/${no}`, null, t);
  assert.equal(page.status, 200);
  for (const re of [/Tax Invoice/, /فاتورة ضريبية/, /Lavu Restaurant L\.L\.C/, /مطعم لافو/, /VAT TRN: 100123456700003/, /Subtotal excl\. VAT/, /VAT \(5%\)/, /Ordered via Morning Box/, /Platform operator: Studio Nest L\.L\.C-FZ/]) assert.match(page.body, re);

  /* The amounts add up, and the delivery fee is not part of the bakery's sale. */
  const inv = JSON.parse(db.prepare('SELECT data FROM seller_invoices WHERE no = ?').get(no).data);
  const d = db.prepare('SELECT price, delivery_fee FROM order_days WHERE order_id = ?').get(id);
  assert.equal(inv.total, Math.round((d.price - d.delivery_fee) * 100) / 100);
  assert.equal(Math.round((inv.excl + inv.vat) * 100) / 100, inv.total);

  const other = await signIn('500000972');
  assert.equal((await call('GET', `/invoices/${no}`, null, other)).status, 404, 'only the customer can open it');
});

test('a bakery without a TRN issues a plain Invoice with no VAT lines', async () => {
  db.prepare('UPDATE bakeries SET trn = NULL WHERE id = ?').run(nearest());
  const date = dates[4];
  const t = await signIn('500000973');
  await call('PUT', '/me/profile', profile, t);
  const placed = await call('POST', '/orders', bodyFor(date), t);
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const no = db.prepare('SELECT no FROM seller_invoices WHERE order_id = ?').get(placed.body.id).no;
  const page = (await call('GET', `/invoices/${no}`, null, t)).body;
  assert.doesNotMatch(page, /Tax Invoice/);
  assert.doesNotMatch(page, /VAT TRN/);
  assert.doesNotMatch(page, /Subtotal excl\. VAT/);
  assert.match(page, />Invoice</);
  assert.match(page, /Not registered for VAT/);
});

test('only bakeries serving the delivery area can be the seller', async () => {
  const { pickSellers } = await import('../server/allocation.js');
  const bakeries = db.prepare("SELECT id FROM bakeries WHERE status = 'Active' ORDER BY distance_km").all().map(b => b.id);
  assert.ok(bakeries.length >= 2);
  /* Only the farthest active bakery records a distance to Meydan, so only it serves Meydan. */
  const far = bakeries[bakeries.length - 1];
  db.prepare("UPDATE bakeries SET area_distances = ? WHERE id = ?").run(JSON.stringify({ Meydan: 3 }), far);
  const units = [{ entry: 0, qty: 1, special: false, needs: [], glutenFree: false, items: [], flavours: [] }];
  const [parts] = pickSellers([{ kind: 'personal', date: dates[5], window: 'w2', area: 'Meydan', boxes: 1, units }]);
  assert.equal(parts[0].bakeryId, far);
  db.prepare("UPDATE bakeries SET area_distances = NULL WHERE id = ?").run(far);
});

test('bakeries are paid 85% by default (Studio Nest takes 15% commission)', () => {
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bakeries WHERE payout_pct = 60').get().n, 0);
});

test('one bakery for the whole order: if the closest cannot take every morning, the next closest that can takes it all', async () => {
  const { pickSellers } = await import('../server/allocation.js');
  const ids = db.prepare("SELECT id FROM bakeries WHERE status = 'Active' ORDER BY distance_km").all().map(b => b.id);
  const [d1, d2] = [dates[9], dates[10]];
  /* The closest bakery is unavailable on the second morning. */
  db.prepare("INSERT INTO bakery_conditions (bakery_id, date, kind) VALUES (?, ?, 'Temporarily Unavailable')").run(ids[0], d2);
  const units = [{ entry: 0, qty: 1, special: false, needs: [], glutenFree: false, items: [], flavours: [] }];
  const rows = [d1, d2].map(date => ({ kind: 'personal', date, window: 'w2', area: 'DIFC', boxes: 1, units }));
  const parts = pickSellers(rows);
  assert.equal(new Set(parts.map(p => p[0].bakeryId)).size, 1, 'never two sellers on one order');
  assert.equal(parts[0][0].bakeryId, ids[1], 'the next closest bakery takes both mornings');
  db.prepare("DELETE FROM bakery_conditions WHERE bakery_id = ? AND date = ?").run(ids[0], d2);
});

test('menu coverage (client, 18 Dec 2026): the closest bakery that can make EVERY chosen breakfast takes the whole order', async () => {
  const { pickSellers } = await import('../server/allocation.js');
  const ids = db.prepare("SELECT id FROM bakeries WHERE status = 'Active' ORDER BY distance_km").all().map(b => b.id);
  const [near, far] = ids;
  const keep = db.prepare('SELECT id, products FROM bakeries WHERE id IN (?, ?)').all(near, far);
  /* The closer bakery covers part of the menu (no "special_item"); the further one covers all of it. */
  db.prepare("UPDATE bakeries SET products = ? WHERE id = ?").run(JSON.stringify(['common_item']), near);
  db.prepare("UPDATE bakeries SET products = NULL WHERE id = ?").run(far);
  try {
    const unit = items => [{ entry: 0, qty: 1, special: false, needs: [], glutenFree: false, items, flavours: [] }];
    const row = (date, items) => ({ kind: 'personal', date, window: 'w2', area: 'DIFC', boxes: 1, units: unit(items) });
    /* 1. A breakfast both can make: distance decides, the closer bakery. */
    assert.equal(pickSellers([row(dates[5], ['common_item'])])[0][0].bakeryId, near);
    /* 2. A breakfast only the full-menu bakery makes: the whole order goes there. */
    assert.equal(pickSellers([row(dates[5], ['special_item'])])[0][0].bakeryId, far);
    /* 3. Several mornings, only one with that breakfast: still one bakery for the whole order, the full-menu one. */
    const parts = pickSellers([row(dates[5], ['common_item']), row(dates[6], ['special_item']), row(dates[7], ['common_item'])]);
    assert.deepEqual([...new Set(parts.map(p => p[0].bakeryId))], [far], 'never split, all mornings with the bakery that can make everything');
    /* 4. The full-menu bakery doesn't deliver to that address: nothing is charged, the customer is told before payment. */
    db.prepare("UPDATE bakeries SET status = 'Suspended' WHERE id IN (" + ids.filter(id => id !== near).join(',') + ')').run();
    try {
      assert.throws(() => pickSellers([row(dates[5], ['special_item'])]), e => e.code === 'capacity_full');
    } finally { db.prepare("UPDATE bakeries SET status = 'Active' WHERE id IN (" + ids.filter(id => id !== near).join(',') + ')').run(); }
  } finally { for (const k of keep) db.prepare('UPDATE bakeries SET products = ? WHERE id = ?').run(k.products, k.id); }
});

test('when no bakery can take a morning, the date is unavailable with dates offered instead (before payment)', async () => {
  const { pickSellers } = await import('../server/allocation.js');
  const ids = db.prepare("SELECT id FROM bakeries WHERE status = 'Active'").all().map(b => b.id);
  const date = dates[11];
  for (const id of ids) db.prepare("INSERT INTO bakery_conditions (bakery_id, date, kind) VALUES (?, ?, 'Temporarily Unavailable')").run(id, date);
  const units = [{ entry: 0, qty: 1, special: false, needs: [], glutenFree: false, items: [], flavours: [] }];
  assert.throws(() => pickSellers([{ kind: 'personal', date, window: 'w2', area: 'DIFC', boxes: 1, units }]), e => {
    assert.equal(e.code, 'capacity_full');
    assert.deepEqual(e.details.dates, [date]);
    assert.ok(e.details.alternatives.length >= 1 && !e.details.alternatives.includes(date));
    assert.match(e.message, /unavailable.*Available instead/);
    return true;
  });
  db.prepare('DELETE FROM bakery_conditions WHERE date = ?').run(date);
});

const invoiceRows = orderId => db.prepare('SELECT no, type, ref_no, voided, total, day_date FROM seller_invoices WHERE order_id = ? ORDER BY seq').all(orderId);

test('credit notes: a cancelled morning is credited; the other mornings are re-invoiced when their discount changes', async () => {
  const t = await signIn('500000981');
  await call('PUT', '/me/profile', profile, t);
  const r = recommendDay(profile, 'regular');
  const day = date => ({ date, context: 'regular', recipeId: r.primary.recipeId, components: r.primary.components, size: 'regular', addons: [], window: 'w2' });
  const [a, b] = [dates[6], dates[7]];
  const placed = await call('POST', '/orders', { days: [day(a), day(b)], address }, t);
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const id = placed.body.id;
  const before = invoiceRows(id);
  assert.equal(before.length, 2);
  const invA = before.find(x => x.day_date === a);

  assert.equal((await call('POST', `/orders/${id}/days/${a}/cancel`, null, t)).status, 200);
  const after = invoiceRows(id);
  const cnA = after.find(x => x.type === 'credit' && x.ref_no === invA.no);
  assert.ok(cnA, 'credit note against the cancelled morning');
  assert.match(cnA.no, /-CN-\d{5}$/);
  assert.equal(cnA.total, invA.total, 'credited in full');
  assert.equal(after.find(x => x.no === invA.no).voided, 1);
  /* B lost its multi-day discount: its first invoice is credited and a new one issued at the new price. */
  const dayB = db.prepare('SELECT price, delivery_fee FROM order_days WHERE order_id = ? AND date = ?').get(id, b);
  const liveB = after.filter(x => x.day_date === b && x.type === 'invoice' && !x.voided);
  assert.equal(liveB.length, 1);
  assert.equal(liveB[0].total, Math.round((dayB.price - dayB.delivery_fee) * 100) / 100);
  const credited = after.filter(x => x.type === 'credit').reduce((s, x) => s + x.total, 0);
  const live = after.filter(x => x.type === 'invoice' && !x.voided).reduce((s, x) => s + x.total, 0);
  const issued = after.filter(x => x.type === 'invoice').reduce((s, x) => s + x.total, 0);
  assert.equal(Math.round((issued - credited) * 100) / 100, Math.round(live * 100) / 100, 'invoices less credit notes = what is still sold');

  const page = await call('GET', `/invoices/${cnA.no}`, null, t);
  assert.match(page.body, /Credit Note/);
  assert.match(page.body, /إشعار دائن/);
  assert.match(page.body, /Original invoice/); assert.ok(page.body.includes(invA.no), "names the original invoice");
  assert.match(page.body, /Morning cancelled/);
  const order = (await call('GET', `/orders/${id}`, null, t)).body;
  assert.ok(order.days.find(d => d.date === a).invoices.includes(cnA.no), 'the credit note is on the order screen');
});

test('credit notes: a refund from Operations is credited for that amount', async () => {
  const { applyRemedy } = await import('../server/fulfilment.js');
  const t = await signIn('500000982');
  await call('PUT', '/me/profile', profile, t);
  const placed = await call('POST', '/orders', bodyFor(dates[8]), t);
  assert.equal(placed.status, 201, JSON.stringify(placed.body));
  const dayId = db.prepare('SELECT id FROM order_days WHERE order_id = ?').get(placed.body.id).id;
  applyRemedy('personal', dayId, { type: 'Partial Refund', amount: 5, reason: 'Croissant missing' });
  const cn = invoiceRows(placed.body.id).find(x => x.type === 'credit');
  assert.ok(cn);
  assert.equal(cn.total, 5);
  const inv = JSON.parse(db.prepare('SELECT data FROM seller_invoices WHERE no = ?').get(cn.no).data);
  assert.equal(inv.lines[0].desc, 'Refund: Croissant missing');
  assert.equal(invoiceRows(placed.body.id).find(x => x.type === 'invoice').voided, 0, 'a partial refund keeps the invoice live');
});

test('Arabic is the main language of the invoice; English is the translation', async () => {
  const { invoiceHtml } = await import('../server/sellerInvoice.js');
  const html = invoiceHtml({ no: 'LAVU-B1-00001', type: 'invoice', vatApplies: true, vatRate: 0.05, orderId: 'MB-1', supplyDate: '2026-12-11', issueDate: '2026-12-09',
    seller: { name: 'Lavu Restaurant', nameAr: 'مطعم لافو', legalName: 'Lavu Restaurant L.L.C', legalNameAr: 'مطعم لافو ش.ذ.م.م', address: 'Al Quoz', addressAr: 'القوز', trn: '100123456700003' },
    billedTo: { name: 'Layla', email: 'l@example.com' }, platform: { operator: 'Studio Nest L.L.C-FZ' },
    lines: [{ desc: 'Personalized Breakfast Box', descAr: 'فطور يوم العمل المالح', qty: 1, unit: 40, amount: 40 }], discount: 0, excl: 40, vat: 2, total: 42 }, { page: true });
  assert.match(html, /<html lang="ar" dir="rtl">/);
  assert.ok(html.indexOf('فاتورة ضريبية') < html.indexOf('Tax Invoice'), 'Arabic title first');
  assert.ok(html.indexOf('البائع') < html.indexOf('SELLER'));
  assert.match(html, /الاسم القانوني: مطعم لافو ش\.ذ\.م\.م/);
  assert.match(html, /العنوان: القوز/);
  assert.match(html, /فطور يوم العمل المالح/);
});

test('after payment the bakery’s invoice is emailed automatically (to the sign-in email when none was typed)', async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith('https://api.resend.com')) { sent.push(JSON.parse(opts.body)); return new Response('{"id":"x"}', { status: 200 }); }
    return realFetch(url, opts);
  };
  Object.assign(process.env, { RESEND_API_KEY: 'test', EMAIL_FROM: 'Morning Box <orders@morningbox.ae>', APP_URL: 'https://morningbox.ae' });
  try {
    const t = await signIn('500000991');
    await call('PUT', '/me/profile', profile, t);
    const uid = db.prepare("SELECT id FROM users WHERE mobile LIKE '%500000991'").get().id;
    db.prepare("UPDATE users SET login_email = 'layla@example.com' WHERE id = ?").run(uid);
    const placed = await call('POST', '/orders', { ...bodyFor(dates[9]), email: '' }, t);
    assert.equal(placed.status, 201, JSON.stringify(placed.body));
    await new Promise(r => setTimeout(r, 50));
    const mail = sent.find(m => /invoice/i.test(m.subject) && m.subject.includes(placed.body.id));
    assert.ok(mail, `invoice email sent (got: ${sent.map(m => m.subject).join(' | ')})`);
    assert.deepEqual(mail.to, ['layla@example.com']);
    assert.match(mail.html, /فاتورة/);
    assert.match(mail.html, /https:\/\/morningbox\.ae\/assets\/morningbox-invoice-logo\.png/, 'the email links the logo');
    assert.ok(db.prepare('SELECT emailed_at FROM seller_invoices WHERE order_id = ?').get(placed.body.id).emailed_at, 'marked as sent');
    /* Cancelling sends the credit note. */
    await call('POST', `/orders/${placed.body.id}/days/${dates[9]}/cancel`, null, t);
    await new Promise(r => setTimeout(r, 50));
    assert.ok(sent.some(m => /Credit note/.test(m.subject) && m.subject.includes(placed.body.id)), 'credit note emailed');
  } finally {
    globalThis.fetch = realFetch;
    for (const k of ['RESEND_API_KEY', 'EMAIL_FROM', 'APP_URL']) delete process.env[k];
  }
});
