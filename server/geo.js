/* Delivery area validation (client feedback FLW-023, high priority).
   The Area dropdown alone is not proof of where an address is: "Azizi Riviera 46" with Area = DIFC used to reach
   Review & Pay. Two checks, both on the server (the app runs the same check before Review, and every order and
   address change is checked again before payment):
     1. Place names (always on, no external service): a building or street that names a known Dubai place in a
        different area (Meydan, Business Bay, Marina, …) is refused. The rule itself lives in src/domain/places.js.
     2. Location (Google Geocoding, GOOGLE_MAPS_SERVER_KEY): a building Google finds must stand inside the chosen area.
   Client, 28 Dec 2026 (critical launch requirement): an address is only accepted when it is CONFIRMED to be inside an
   active area, by its location or because it names the chosen community. An unknown address is refused, never let
   through. Results are cached in the database. */
import { db } from './db.js';
import { ApiError } from './rules.js';
import { SERVICE_AREAS, areaFor } from '../src/domain/standards.js';
import { activeAreaAt, areaMessage, identifiesBuilding, inBounds, placeArea, placeProblem, withoutAreaSuffix } from '../src/domain/places.js';

db.exec(`CREATE TABLE IF NOT EXISTS geocode_cache (
  query TEXT PRIMARY KEY, lat REAL, lng REAL, precise INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);

const KEY = () => process.env.GOOGLE_MAPS_SERVER_KEY || '';
export const geocodingConfigured = () => !!KEY();

/** The service area whose boundary contains the point, or null. */
export const areaAt = (lat, lng) => SERVICE_AREAS.find(a => inBounds(a.id, lat, lng))?.id || null;

/* { lat, lng, precise } | null when nothing was found | { down: true } when the map service can't answer. */
async function geocode(text) {
  if (!geocodingConfigured()) return { down: true };
  const query = 'v2:' + text.toLowerCase().replace(/\s+/g, ' ').trim();
  const hit = db.prepare("SELECT lat, lng, precise FROM geocode_cache WHERE query = ? AND created_at > datetime('now', '-90 days')").get(query);
  if (hit) return hit.lat == null ? null : hit;
  const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(`${text}, Dubai, United Arab Emirates`)}&components=country:AE&key=${encodeURIComponent(KEY())}`;
  let data;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    data = await res.json();
  } catch (e) {
    console.error('[geo] geocoding failed:', e.message);
    return { down: true };
  }
  if (data.status !== 'OK' && data.status !== 'ZERO_RESULTS') { console.error('[geo] geocoding:', data.status, data.error_message || ''); return { down: true }; }
  const r = data.results?.[0];
  /* Precise: a building or street address, not just a district/the city ("partial" matches are not trusted). */
  const precise = !!r && !r.partial_match && ['ROOFTOP', 'RANGE_INTERPOLATED', 'GEOMETRIC_CENTER'].includes(r.geometry?.location_type)
    && r.types?.some(t => ['premise', 'subpremise', 'street_address', 'establishment', 'point_of_interest'].includes(t));
  const row = r ? { lat: r.geometry.location.lat, lng: r.geometry.location.lng, precise: precise ? 1 : 0 } : { lat: null, lng: null, precise: 0 };
  db.prepare('INSERT OR REPLACE INTO geocode_cache (query, lat, lng, precise) VALUES (?, ?, ?, ?)').run(query, row.lat, row.lng, row.precise);
  return r ? row : null;
}

const labelOf = id => SERVICE_AREAS.find(x => x.id === id)?.label || id;

/** Checks that one address ({ building, unit|office, area }) really is in the active area chosen.
    Throws area_unavailable, area_mismatch, address_unconfirmed or address_check_failed. */
export async function checkCoordinates(a) {
  const building = String(a?.building || '').trim().slice(0, 120);
  if (!building) return;   // refused by validateAddress / validateBusinessDelivery
  const area = areaFor(a.area);
  if (!area) throw new ApiError(400, 'area_unavailable', areaMessage());
  const named = placeProblem({ ...a, area });   // names a place somewhere else
  if (named) throw new ApiError(400, named.code, named.message);
  const g = identifiesBuilding(building) ? await geocode(building) : null;
  if (g?.precise) {
    if (inBounds(area, g.lat, g.lng)) return;
    const at = activeAreaAt(g.lat, g.lng);
    if (!at) throw new ApiError(400, 'area_unavailable', areaMessage());
    throw new ApiError(400, 'area_mismatch', `This building looks like it’s in ${labelOf(at)}. Choose that area, or check the building name.`);
  }
  /* Google can't pinpoint it: accepted only when the address names the chosen community… */
  if (placeArea([building, a.unit, a.office].filter(Boolean).join(' , ')) === area) {
    /* …and the name wasn't just added to a building that stands somewhere else ("Princess Tower, Meydan"). */
    const rest = withoutAreaSuffix(building);
    const r = rest ? await geocode(rest) : null;
    if (r?.precise && !activeAreaAt(r.lat, r.lng)) throw new ApiError(400, 'area_unavailable', areaMessage());
    return;
  }
  if (g?.down && geocodingConfigured()) throw new ApiError(503, 'address_check_failed', 'We couldn’t check this address just now. Please try again in a moment.');
  throw new ApiError(400, 'address_unconfirmed', `We couldn’t confirm that this address is in ${labelOf(area)}. Please enter the full building name with its community, e.g. “Azizi Riviera 12”, or choose another address in our delivery areas.`);
}

/** Every delivery address in an order or change request body (personal and business shapes). */
export function addressesIn(body = {}) {
  const out = [];
  const add = x => { if (x && typeof x === 'object' && x.building) out.push(x); };
  add(body.address); add(body.delivery);
  for (const d of Array.isArray(body.days) ? body.days.slice(0, 28) : []) { add(d?.address); add(d?.delivery); }
  return out;
}

/** Express middleware: coordinate-check the addresses in the request body before the handler runs. */
export const geoCheck = (req, _res, next) => {
  Promise.all([...new Map(addressesIn(req.body).map(a => [`${a.building}|${a.area}`, a])).values()].map(checkCoordinates))
    .then(() => next(), next);
};

/** The same for a change to a booked day: `stored(req)` gives its current address, so a partial change (only the
    building, say) is checked as the full new address. A change that leaves the place as it was isn't checked again. */
export const geoCheckChange = stored => (req, _res, next) => {
  const sent = req.body?.address || req.body?.delivery;
  if (!sent || typeof sent !== 'object') return next();
  let old;
  try { old = stored(req) || {}; } catch (e) { return next(e); }
  const now = { ...old, ...sent };
  if (['building', 'unit', 'office', 'area'].every(k => String(now[k] || '').trim() === String(old[k] || '').trim())) return next();
  checkCoordinates(now).then(() => next(), next);
};
