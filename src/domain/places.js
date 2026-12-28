/* Delivery area check by place name (client feedback FLW-023): shared by the app (instant message on the Delivery
   step) and the server (refuses the order). An address whose building / street text names a known Dubai place in a
   different area than the one chosen is refused, e.g. "Azizi Riviera 46" with Area = DIFC.
   Only distinctive names are listed, so ordinary building names never trigger it. Add names here as new areas open. */
import { ACTIVE_AREAS, SERVICE_AREAS } from './standards.js';

/* Names that identify each service area (used to spot an address in another area). */
/* Checked in this order: Meydan One and Sobha Hartland before the plain "Meydan" names. */
const AREA_NAMES = {
  'Meydan One': ['meydan one', 'azizi riviera', 'riviera', 'meydan one mall', 'meydan avenue'],
  'Sobha Hartland I': ['sobha hartland 1', 'sobha hartland i', 'sobha hartland', 'hartland', 'hartland greens', 'creek vistas', 'sobha creek vistas'],
  Meydan: ['meydan', 'the meydan', 'meydan hotel', 'meydan grandstand', 'meydan racecourse', 'grandstand', 'nad al sheba'],
  DIFC: ['difc', 'dubai international financial centre', 'dubai international financial center', 'gate village', 'the gate building', 'index tower', 'burj daman', 'currency house', 'icd brookfield', 'liberty house', 'limestone house', 'central park towers', 'sky gardens', 'park towers difc'],
  'Downtown Dubai': ['downtown dubai', 'downtown', 'burj khalifa', 'dubai mall', 'boulevard plaza', 'mohammed bin rashid boulevard', 'souk al bahar', 'old town', 'opera district', 'dubai opera', 'burj views', 'south ridge', 'the lofts', 'act one act two', 'burj royale', 'vida residence downtown', 'address downtown', 'emaar square'],
};
/* Next to a service area but not in it: checked before the area names (Sobha Hartland II is not Sobha Hartland I). */
const NEARBY_OUTSIDE = ['sobha hartland 2', 'sobha hartland ii', 'hartland 2', 'hartland ii', 'district one', 'district 1'];
/* Dubai and UAE places outside every service area. */
const OUTSIDE = [
  'business bay', 'dubai marina', 'marina', 'jlt', 'jumeirah lake towers', 'jumeirah lakes towers', 'jbr', 'jumeirah beach residence',
  'palm jumeirah', 'the palm', 'deira', 'bur dubai', 'karama', 'al barsha', 'barsha', 'tecom', 'internet city', 'media city',
  'knowledge park', 'al quoz', 'jvc', 'jumeirah village', 'jvt', 'motor city', 'sports city', 'arabian ranches', 'silicon oasis',
  'mirdif', 'al nahda', 'qusais', 'festival city', 'creek harbour', 'dubai creek harbour', 'dubai hills', 'city walk', 'al wasl',
  'satwa', 'al jaddaf', 'jaddaf', 'healthcare city', 'al furjan', 'discovery gardens', 'dubai south', 'international city',
  'umm suqeim', 'al sufouh', 'al mankhool', 'oud metha', 'garhoud', 'al rigga', 'al barari', 'dubailand', 'al warqa',
  'muhaisnah', 'rashidiya', 'al mizhar', 'damac hills', 'town square', 'emirates hills', 'jumeirah golf estates',
  'sharjah', 'abu dhabi', 'ajman', 'ras al khaimah', 'umm al quwain', 'fujairah', 'al ain'
];

/* Approximate boundaries for the coordinate check on the server (degrees; confirm with operations before relying on
   them for a new area). DIFC: Sheikh Zayed Rd / Al Saada St / Financial Centre Rd; Downtown: around Burj Khalifa and
   the Boulevard; Meydan One: Azizi Riviera and Meydan One along the canal; Sobha Hartland I: between Al Khail Rd and
   Ras Al Khor; Meydan: the racecourse, Grandstand and Nad Al Sheba side. The three Meydan-side boxes overlap on
   purpose (neighbouring communities): an address inside the area the customer chose is always accepted. */
export const AREA_BOUNDS = {
  'Meydan One': { south: 25.1450, north: 25.1750, west: 55.2900, east: 55.3250 },
  'Sobha Hartland I': { south: 25.1680, north: 25.1920, west: 55.2950, east: 55.3250 },
  Meydan: { south: 25.1350, north: 25.1750, west: 55.2700, east: 55.3150 },
  DIFC: { south: 25.2055, north: 25.2195, west: 55.2745, east: 55.2875 },
  'Downtown Dubai': { south: 25.1850, north: 25.2050, west: 55.2620, east: 55.2900 }
};

/* ~300 m allowance around each boundary so a building on the edge is not refused. */
const MARGIN = 0.003;
export const inBounds = (id, lat, lng) => { const b = AREA_BOUNDS[id]; return !!b && lat >= b.south - MARGIN && lat <= b.north + MARGIN && lng >= b.west - MARGIN && lng <= b.east + MARGIN; };
/** The active delivery area containing the point, or null (boundaries overlap, so inactive areas never hide an active one). */
export const activeAreaAt = (lat, lng) => ACTIVE_AREAS.find(id => inBounds(id, lat, lng)) || null;
/** Could a location this imprecise (accuracy in metres) really be inside an active area? */
export const nearActiveArea = (lat, lng, accuracy = 0) => {
  const d = (Number(accuracy) || 0) / 100000;   // about 100 km per degree in Dubai
  return ACTIVE_AREAS.some(id => { const b = AREA_BOUNDS[id]; return !!b && lat >= b.south - MARGIN - d && lat <= b.north + MARGIN + d && lng >= b.west - MARGIN - d && lng <= b.east + MARGIN + d; });
};

const norm = s => ` ${String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim()} `;
const has = (text, name) => text.includes(` ${name} `);

/** Client wording, listing the areas that are active (Admin → Company → Delivery areas). */
export function areaMessage() {
  const l = ACTIVE_AREAS.map(id => (id === 'DIFC' ? 'DIFC' : SERVICE_AREAS.find(a => a.id === id)?.label || id));
  const list = l.length > 1 ? `${l.slice(0, -1).join(', ')} and ${l[l.length - 1]}` : l[0];
  return `Sorry, Morning Box is currently available for delivery in ${list} only. Please choose a delivery address in one of these areas. More areas are coming soon!`;
}

/** The area a piece of address text names: an area id, 'outside', or null when it names no known place. */
export function placeArea(text) {
  const t = norm(text);
  if (NEARBY_OUTSIDE.some(n => has(t, n))) return 'outside';
  for (const [area, names] of Object.entries(AREA_NAMES)) if (names.some(n => has(t, n))) return area;
  return OUTSIDE.some(n => has(t, n)) ? 'outside' : null;
}

/* Words that don't identify a building on their own ("Tower 3", "Villa 12", "Office 402"). */
const GENERIC = new Set('the a an al at in on by no number near next to my our home house building bldg tower towers block villa villas apartment apartments flat unit office floor level room residence residences street road st rd gate door entrance reception lobby phase cluster azizi sobha dubai uae united arab emirates'.split(' '));
/** True when the text could identify a real building (more than numbers and general words). */
export const identifiesBuilding = text => norm(text).trim().split(' ').some(w => w.length > 1 && !/\d/.test(w) && !GENERIC.has(w));
/** "Princess Tower, Meydan" → "princess tower": the text without a delivery area's name added at its end.
    Null when no area name was added, or nothing that identifies a building is left. */
export function withoutAreaSuffix(text) {
  const t = norm(text).trim().replace(/( (dubai|uae|united arab emirates))+$/, '');
  const names = Object.values(AREA_NAMES).flat().sort((x, y) => y.length - x.length);
  const n = names.find(x => t.endsWith(` ${x}`));
  const rest = n ? t.slice(0, -n.length).trim() : '';
  return rest.includes(' ') && identifiesBuilding(rest) ? rest : null;   // one word alone is too vague to look up
}

/** Problem with an address ({ building, unit|office, notes, area }): { code, message } or null. */
export function placeProblem(a) {
  if (!a) return null;
  const named = placeArea([a.building, a.unit, a.office].filter(Boolean).join(' , '));
  if (!named || named === a.area) return null;
  if (named === 'outside' || !ACTIVE_AREAS.includes(named)) return { code: 'area_unavailable', message: areaMessage() };
  const label = SERVICE_AREAS.find(x => x.id === named)?.label || named;
  return { code: 'area_mismatch', message: `This building looks like it’s in ${label}. Choose ${label} as the area, or check the building name.` };
}
