import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.TZ = 'Asia/Dubai';
process.env.DB_FILE = ':memory:';
const { createApp } = await import('../server/app.js');
const { orderableDates, isoDate } = await import('../src/domain/standards.js');
const { recommendDay } = await import('../src/domain/app.js');

let server, base;
before(async () => { server = createApp().listen(0); await new Promise(r => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}/api`; });
after(() => server.close());
const call = async (method, path, body, token, headers = {}) => {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const ops = (m, p, b) => call(m, `/ops${p}`, b, null, { 'x-ops-key': 'dev-ops-key' });
const profile = { healthConsent: true, eatingStyle: 'flexible', preferences: ['bakery'], dietary: [], allergies: [] };
const date = orderableDates(new Date(), 14).map(isoDate)[2];
const day = () => { const r = recommendDay(profile, 'regular'); return { date, context: 'regular', recipeId: r.primary.recipeId, components: r.primary.components, size: 'regular', addons: [], window: 'w2' }; };

test('service areas: DIFC only at launch; Phase 2 area accepted once switched on', async () => {
  const { devCode } = (await call('POST', '/auth/otp', { mobile: '500000301' })).body;
  const token = (await call('POST', '/auth/verify', { mobile: '500000301', code: devCode, firstName: 'Rana' })).body.token;
  await call('PUT', '/me/profile', profile, token);
  assert.deepEqual((await call('GET', '/config')).body.areas, ['DIFC']);
  assert.equal((await ops('GET', '/admin/areas')).body.areas.find(a => a.id === 'Downtown Dubai').active, false);
  const downtown = { building: 'Boulevard Plaza', unit: 'Tower 1, 12', area: 'Downtown Dubai', handover: 'reception' };
  /* Client feedback FLW-023: an area that isn't active is refused, never stored as another area. */
  const one = await call('POST', '/orders', { days: [day()], address: downtown }, token);
  assert.equal(one.body.error, 'area_unavailable', JSON.stringify(one.body));
  const noArea = await call('POST', '/orders', { days: [day()], address: { building: 'Gate Village 4', unit: '2', handover: 'reception' } }, token);
  assert.equal(noArea.status, 201, 'an address without an area (older app) is the only active area');
  assert.equal(noArea.body.days[0].address.area, 'DIFC');
  assert.equal((await ops('PUT', '/admin/areas', { active: [] })).status, 400, 'at least one area stays on');
  assert.equal((await ops('PUT', '/admin/areas', { active: ['DIFC', 'Downtown Dubai'] })).status, 200);
  assert.deepEqual((await call('GET', '/config')).body.areas, ['DIFC', 'Downtown Dubai']);
  const ok = await call('POST', '/orders', { days: [{ ...day(), date: orderableDates(new Date(), 14).map(isoDate)[3] }], address: downtown }, token);
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.days[0].address.area, 'Downtown Dubai');
  const meydan = await call('POST', '/orders', { days: [{ ...day(), date: orderableDates(new Date(), 14).map(isoDate)[4] }], address: { ...downtown, area: 'Meydan One' } }, token);
  assert.equal(meydan.body.error, 'area_unavailable', 'an area that is off is refused');
  await ops('PUT', '/admin/areas', { active: ['DIFC'] });
});

test('launch areas (client 7 Dec): Meydan One, Sobha Hartland I and Meydan; DIFC and Downtown off', async () => {
  const { placeArea, placeProblem } = await import('../src/domain/places.js');
  const { areaAt } = await import('../server/geo.js');
  assert.equal(placeArea('Azizi Riviera 46'), 'Meydan One');
  assert.equal(placeArea('Meydan One Mall'), 'Meydan One');
  assert.equal(placeArea('Sobha Hartland, Creek Vistas A'), 'Sobha Hartland I');
  assert.equal(placeArea('Hartland Greens'), 'Sobha Hartland I');
  assert.equal(placeArea('Sobha Hartland II, Tower 3'), 'outside');
  assert.equal(placeArea('Meydan Grandstand'), 'Meydan');
  assert.equal(placeArea('Nad Al Sheba 1 villa 12'), 'Meydan');
  assert.equal(placeArea('District One villa 4'), 'outside');
  assert.equal(areaAt(25.1617, 55.3044), 'Meydan One');
  assert.equal(areaAt(25.1800, 55.3100), 'Sobha Hartland I');
  assert.equal(areaAt(25.1450, 55.2800), 'Meydan');
  const launch = ['Meydan One', 'Sobha Hartland I', 'Meydan'];
  assert.equal((await ops('PUT', '/admin/areas', { active: launch })).status, 200);
  assert.deepEqual((await call('GET', '/config')).body.areas, launch);
  assert.equal(placeProblem({ building: 'Gate Village 3', area: 'Meydan' })?.code, 'area_unavailable', 'DIFC is off');
  assert.equal(placeProblem({ building: 'Azizi Riviera 12', area: 'Meydan' })?.code, 'area_mismatch');
  assert.equal(placeProblem({ building: 'Azizi Riviera 12', area: 'Meydan One' }), null);
  const { devCode } = (await call('POST', '/auth/otp', { mobile: '500000302' })).body;
  const token = (await call('POST', '/auth/verify', { mobile: '500000302', code: devCode, firstName: 'Sara' })).body.token;
  await call('PUT', '/me/profile', profile, token);
  const at = i => ({ ...day(), date: orderableDates(new Date(), 14).map(isoDate)[i] });
  const ok = await call('POST', '/orders', { days: [at(5)], address: { building: 'Sobha Hartland, Creek Vistas A', unit: '1203', area: 'Sobha Hartland I', handover: 'reception' } }, token);
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.days[0].address.area, 'Sobha Hartland I');
  const difc = await call('POST', '/orders', { days: [at(6)], address: { building: 'Index Tower', unit: '12', area: 'DIFC', handover: 'reception' } }, token);
  assert.equal(difc.body.error, 'area_unavailable');
  assert.match(difc.body.message, /Meydan One \(Azizi Riviera\), Sobha Hartland I and Meydan only/);
  await ops('PUT', '/admin/areas', { active: ['DIFC'] });
});
