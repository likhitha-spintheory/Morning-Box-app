/* Client, 28 Dec 2026 (critical launch requirement): no payment for an address we can't deliver to. */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.TZ = 'Asia/Dubai';
process.env.DB_FILE = ':memory:';
process.env.GOOGLE_MAPS_SERVER_KEY = 'test-key';

/* Google's real answers (28 Dec 2026), without calling it. */
const poi = (lat, lng, extra = {}) => ({ types: ['establishment', 'point_of_interest'], geometry: { location: { lat, lng }, location_type: 'GEOMETRIC_CENTER' }, ...extra });
const city = { types: ['locality', 'political'], partial_match: true, geometry: { location: { lat: 25.2048, lng: 55.2708 }, location_type: 'APPROXIMATE' } };
const PLACES = {
  'princess tower': poi(25.0888, 55.1469), 'princess tower, meydan one': poi(25.18, 55.2977, { types: ['route'], partial_match: true }),
  'wilton terraces': poi(25.1781, 55.3104), 'azizi riviera 12': poi(25.1477, 55.3312, { partial_match: true }), 'polo residence': poi(25.151, 55.2975)
};
let down = false;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (!String(url).startsWith('https://maps.googleapis.com/')) return realFetch(url, opts);
  if (down) throw new Error('offline');
  const q = new URL(url).searchParams.get('address').replace(', Dubai, United Arab Emirates', '').toLowerCase();
  return { json: async () => ({ status: 'OK', results: [PLACES[q] || city] }) };
};

const { createApp } = await import('../server/app.js');
const { db } = await import('../server/db.js');
const { orderableDates, isoDate } = await import('../src/domain/standards.js');
const { recommendDay } = await import('../src/domain/app.js');
let server, base, token;
const LAUNCH = ['Meydan One', 'Sobha Hartland I', 'Meydan'];
const call = async (method, path, body, headers = {}) => {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const areas = active => call('PUT', '/ops/admin/areas', { active }, { 'x-ops-key': 'dev-ops-key' });
const dates = orderableDates(new Date(), 14).map(isoDate);
const profile = { healthConsent: true, eatingStyle: 'flexible', preferences: ['bakery'], dietary: [], allergies: [] };
const rec = () => recommendDay(profile, 'regular').primary;
const day = i => { const r = rec(); return { date: dates[i], context: 'regular', recipeId: r.recipeId, components: r.components, size: 'regular', addons: [], window: 'w2' }; };
const addr = (building, area = 'Meydan One', unit = '1203') => ({ building, unit, area, handover: 'reception' });
const place = (building, area) => ({ building, office: '4', area, contact: 'Sara', mobile: '501234567', notes: '' });
const bday = (i, delivery) => ({ date: dates[i], window: 'w2', people: 5, lines: [{ recipeId: rec().recipeId, size: 'regular', qty: 5 }], specials: [], delivery });
const count = t => db.prepare(`SELECT count(*) AS n FROM ${t}`).get().n;

before(async () => {
  server = createApp().listen(0); await new Promise(r => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}/api`;
  assert.equal((await areas(LAUNCH)).status, 200);
  const { devCode } = (await call('POST', '/auth/otp', { mobile: '500000401' })).body;
  token = (await call('POST', '/auth/verify', { mobile: '500000401', code: devCode, firstName: 'Sara' })).body.token;
  await call('PUT', '/me/profile', profile);
  assert.ok((await call('POST', '/business/account', { firstName: 'Sara', company: 'Test Co', email: 'sara@example.com' })).status < 300);
});
after(() => { globalThis.fetch = realFetch; server.close(); });

const REFUSED = [['Princess Tower', 'area_unavailable'], ['Princess Tower, Meydan One', 'area_unavailable'], ['London', 'address_unconfirmed'],
  ['Etihad Towers', 'address_unconfirmed'], ['Building 3', 'address_unconfirmed'], ['Dubai Marina', 'area_unavailable']];

test('individual orders: an address outside, or not confirmed inside, an active area never reaches payment', async () => {
  for (const [b, code] of REFUSED) {
    assert.equal((await call('POST', '/address/check', { address: addr(b) })).body.error, code, `check: ${b}`);
    assert.equal((await call('POST', '/orders', { days: [day(2)], address: addr(b) })).body.error, code, `order: ${b}`);
    assert.equal((await call('POST', '/orders', { days: [{ ...day(2), address: addr(b) }], address: addr('Azizi Riviera 12') })).body.error, code, `one day: ${b}`);
  }
  assert.equal(count('orders'), 0); assert.equal(count('checkouts'), 0);
});

test('group & business orders: same rule, on the main address and on any single day', async () => {
  for (const [b, code] of REFUSED) {
    const r = await call('POST', '/business/orders', { orderType: 'family', days: [bday(3, place('Azizi Riviera 12', 'Meydan One')), bday(4, place(b, 'Meydan One'))] });
    assert.equal(r.body.error, code, `${b}: ${JSON.stringify(r.body)}`);
  }
  assert.equal(count('business_orders'), 0); assert.equal(count('checkouts'), 0);
});

test('real addresses in the areas are accepted, and a changed address is checked again', async () => {
  for (const a of [addr('Azizi Riviera 12'), addr('Wilton Terraces', 'Sobha Hartland I'), addr('Polo Residence', 'Meydan'), addr('Tower 3', 'Meydan One', 'Azizi Riviera, 402')]) {
    assert.equal((await call('POST', '/address/check', { address: a })).status, 200, a.building);
  }
  const o = await call('POST', '/orders', { days: [day(5)], address: addr('Azizi Riviera 12') });
  assert.equal(o.status, 201, JSON.stringify(o.body));
  const path = `/orders/${o.body.id}/days/${dates[5]}`;
  assert.equal((await call('PATCH', path, { address: addr('Princess Tower') })).body.error, 'area_unavailable');
  assert.equal((await call('PATCH', path, { address: addr('Wilton Terraces', 'Sobha Hartland I') })).status, 200);

  const b = await call('POST', '/business/orders', { orderType: 'family', days: [bday(6, place('Azizi Riviera 12', 'Meydan One'))] });
  assert.equal(b.status, 201, JSON.stringify(b.body));
  const bp = `/business/orders/${b.body.id}/days/${dates[6]}`;
  assert.equal((await call('PATCH', bp, { delivery: { building: 'Princess Tower' } })).body.error, 'area_unavailable', 'only the building sent');
  assert.equal((await call('PATCH', bp, { delivery: { building: 'London' } })).body.error, 'address_unconfirmed');
  assert.equal((await call('PATCH', bp, { delivery: { notes: 'Ring the bell' } })).status, 200, 'same place: no new check');
  assert.equal((await call('PATCH', bp, { delivery: { building: 'Wilton Terraces', area: 'Sobha Hartland I' } })).status, 200);
});

test('switching an area off in Admin stops orders there at once', async () => {
  await areas(['Meydan']);
  assert.equal((await call('POST', '/orders', { days: [day(7)], address: addr('Azizi Riviera 12') })).body.error, 'area_unavailable');
  assert.equal((await call('POST', '/orders', { days: [day(7)], address: addr('Wilton Terraces', 'Meydan') })).body.error, 'area_unavailable', 'an area that is off is not covered by choosing another');
  await areas(LAUNCH);
});

test('map service down: only an address naming its community is accepted', async () => {
  down = true;
  assert.equal((await call('POST', '/address/check', { address: addr('Some New Tower') })).body.error, 'address_check_failed');
  assert.equal((await call('POST', '/address/check', { address: addr('Azizi Riviera 77') })).status, 200);
  down = false;
});

test('location hint: an approximate location near our areas is never called outside', async () => {
  const { activeAreaAt, nearActiveArea } = await import('../src/domain/places.js');
  assert.equal(activeAreaAt(25.18, 55.31), 'Sobha Hartland I');
  assert.equal(activeAreaAt(51.5, -0.12), null); assert.equal(nearActiveArea(51.5, -0.12, 3000), false);
  assert.equal(activeAreaAt(25.205, 55.31), null);
  assert.equal(nearActiveArea(25.205, 55.31, 20), false); assert.equal(nearActiveArea(25.205, 55.31, 2000), true);
});
