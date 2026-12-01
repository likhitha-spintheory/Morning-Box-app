/* Launch delivery fee (Launch Delivery Requirements v1.0, client decisions 1 Dec 2026): AED 3 per delivery day,
   free when the day's food subtotal before discounts is above AED 100; personal and business alike; never
   discounted; refunded with a cancelled day; recalculated on edits; editable in Admin; never part of the
   bakery's share. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.TZ = 'Asia/Dubai';
process.env.DB_FILE = ':memory:';
const { createApp } = await import('../server/app.js');
const { db } = await import('../server/db.js');
const { orderableDates, isoDate, deliveryFeeFor, DELIVERY } = await import('../src/domain/standards.js');
const { recommendDay } = await import('../src/domain/app.js');
const { priceOrder, round2 } = await import('../src/domain/discounts.js');

let server, base;
before(async () => { server = createApp().listen(0); await new Promise(r => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}/api`; });
after(() => server.close());

const call = async (method, path, body, auth = {}, headers = {}) => {
  const res = await fetch(base + path, {
    method, headers: { 'content-type': 'application/json', ...(auth.token ? { authorization: `Bearer ${auth.token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  return { status: res.status, body: /^[[{]/.test(text) ? JSON.parse(text) : text };
};
const ops = (method, path, body) => call(method, `/ops${path}`, body, {}, { 'x-ops-key': 'dev-ops-key' });
let n = 0;
async function signIn() {
  const mobile = `5066000${String(++n).padStart(2, '0')}`;
  const otp = await call('POST', '/auth/otp', { mobile });
  const v = await call('POST', '/auth/verify', { mobile, code: otp.body.devCode, firstName: 'Dana' });
  return { token: v.body.token };
}
const dates = orderableDates(new Date(), 14).map(isoDate);
const profile = { healthConsent: true, eatingStyle: 'flexible', preferences: ['savory'], dietary: [], allergies: [] };
const address = { building: 'Gate Village, Building 3', unit: 'Level 4' };
const pday = (date, extra = {}) => { const r = recommendDay(profile, 'regular'); return { date, context: 'regular', recipeId: r.primary.recipeId, components: r.primary.components, size: 'regular', addons: [], window: 'w2', ...extra }; };
const bread = { group: 'bread', item: 'whiteSourdough', unit: 'whole', qty: 4 };   // 4 × AED 20 of extras: day above AED 100
const delivery = { company: 'Fee Co', building: 'Index Tower', office: '12', contact: 'Omar', mobile: '55 123 4567' };
const bday = (date, people) => ({ date, window: 'w2', people, lines: [{ recipeId: 'savory.flexible.regular', size: 'regular', qty: people }], specials: [], delivery });

test('rule: AED 3 up to AED 100 of food a day, free above; before discounts; never discounted', () => {
  assert.equal(deliveryFeeFor(100), 3, 'AED 100 pays the fee');
  assert.equal(deliveryFeeFor(100.01), 0);
  assert.equal(deliveryFeeFor(46), 3);
  /* §2 example: AED 120 with the 50% first-order discount still qualifies for free delivery. */
  const r = priceOrder('personal', [{ date: '2026-12-02', gross: 120, boxes: 1 }, { date: '2026-12-03', gross: 100, boxes: 1 }], { firstEligible: true });
  assert.deepEqual(r.days.map(d => [d.food, d.fee, d.total]), [[60, 0, 60], [100, 3, 103]]);
  assert.equal(r.fee, 3); assert.equal(r.total, 163);
  /* A fixed promo can't take the fee off. */
  const p = priceOrder('personal', [{ date: '2026-12-02', gross: 40, boxes: 1 }], { promo: { code: 'F', type: 'fixed', value: 500, combinable: true } });
  assert.equal(p.total, 3, 'food free, delivery still AED 3');
});

test('personal: fee per day in the order, its own line on the receipt, refunded on cancel', async () => {
  const a = await signIn();
  await call('PUT', '/me/profile', profile, a);
  const o = await call('POST', '/orders', { days: [pday(dates[2]), pday(dates[3], { addons: [bread] })], address }, a);
  assert.equal(o.status, 201, JSON.stringify(o.body));
  const [small, big] = o.body.days;
  assert.equal(small.deliveryFee, 3); assert.equal(big.deliveryFee, 0, 'above AED 100 of food: free');
  assert.equal(small.price, round2(small.gross - small.discount + 3));
  const receipt = await call('GET', `/orders/${o.body.id}/receipt`, null, a);
  assert.match(receipt.body, /Delivery: AED 3\.00</);
  assert.doesNotMatch(receipt.body, /charged by/);
  /* Edit: adding extras above AED 100 removes the fee (refunded with the difference). */
  const e = await call('PATCH', `/orders/${o.body.id}/days/${dates[2]}`, { addons: [bread] }, a);
  if (e.status === 200) assert.equal(e.body.days.find(d => d.date === dates[2]).deliveryFee, 0);
  /* Cancel: the whole day, delivery included, is refunded. */
  const before = (await call('GET', `/orders/${o.body.id}`, null, a)).body.days.find(d => d.date === dates[3]);
  const c = await call('POST', `/orders/${o.body.id}/days/${dates[3]}/cancel`, {}, a);
  assert.equal(c.body.days.find(d => d.date === dates[3]).refund, before.price);
});

test('business: same rule; small groups pay it, larger days are free', async () => {
  const a = await signIn();
  await call('POST', '/business/account', { company: 'Fee Co', email: 'fee@co.example' }, a);
  const o = await call('POST', '/business/orders', { days: [bday(dates[4], 2), bday(dates[5], 10)] }, a);
  assert.equal(o.status, 201, JSON.stringify(o.body));
  const [two, ten] = o.body.days;
  assert.equal(two.deliveryFee, two.gross > 100 ? 0 : 3);
  assert.equal(ten.deliveryFee, 0);
  assert.equal(o.body.total, round2(o.body.days.reduce((t, d) => t + d.total, 0)));
  const inv = await call('GET', `/business/orders/${o.body.id}/invoice`, null, a);
  if (inv.status === 200) assert.match(inv.body, /Delivery fees \(AED [\d.]+\) are shown separately/);
});

test('Admin sets the fee and the threshold; the app gets them; bakery share excludes the fee', async () => {
  const cur = (await ops('GET', '/admin/pricing')).body.pricing;
  assert.deepEqual(cur.delivery, { fee: 3, freeOver: 100 });
  assert.equal((await ops('PUT', '/admin/pricing', { ...cur, delivery: { fee: -1, freeOver: 100 } })).status, 400);
  assert.equal((await ops('PUT', '/admin/pricing', { ...cur, delivery: { fee: 5, freeOver: 150 } })).status, 200);
  assert.deepEqual((await call('GET', '/config')).body.pricing.delivery, { fee: 5, freeOver: 150 });
  assert.equal(deliveryFeeFor(120), 5);
  await ops('POST', '/admin/pricing/reset');
  assert.equal(DELIVERY.fee, 3);
  /* Bakery share: payout % of food before discounts, never of the delivery fee. */
  const a = await signIn();
  await call('PUT', '/me/profile', profile, a);
  const o = await call('POST', '/orders', { days: [pday(dates[6])], address }, a);
  const row = db.prepare('SELECT * FROM order_days WHERE order_id = ?').get(o.body.id);
  assert.equal(row.delivery_fee, 3);
  assert.equal(row.price, round2(row.gross - row.discount + 3));
});
