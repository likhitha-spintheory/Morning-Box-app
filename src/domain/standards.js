/* ============================================================
   standards.js — Controlled vocabularies and decision tables
   Implements:
     MB-PER-001  Personalization & Morning Profile (the 3 questions)
     MB-BOX-001  Product & Menu (contexts, dietary/allergy rules)
     MB-REC-001  Recommendation & Decision Logic (context priority)
     MB-DLV-001  Delivery & Fulfilment (cutoff, windows)
   Every value below is taken from a LOCKED standard. Nothing here
   is invented; where a standard defers a number, it is marked.
   ============================================================ */

import { ADDON_BREAD, COMPONENTS } from './library.js';
import { volumePct } from './discounts.js';

export const CURRENCY = 'AED';

/* ---------- MB-PER-001 Q1 · Eating Style ---------- */
export const EATING_STYLES = [
  { id: 'health',   label: 'Health-Conscious',
    blurb: 'I usually prefer wholesome, balanced and less processed foods.' },
  { id: 'flexible', label: 'Flexible',
    blurb: "I enjoy a wider variety of foods and don't specifically limit myself to health-focused choices." }
];

/* ---------- MB-PER-001 Q2 · Breakfast Preference (multi-select) ---------- */
export const PREFERENCES = [
  { id: 'savory', label: 'Savory Breakfast',  blurb: 'Eggs, bread, fresh vegetables.' },
  { id: 'bakery', label: 'Bakery & Pastry',    blurb: 'Fresh bakery with spreads and fruit.' },
  { id: 'fresh',  label: 'Fresh & Wholesome', blurb: 'Yogurt, oats, granola, fruit.' },
  { id: 'sweet',  label: 'Sweet Breakfast',   blurb: 'A naturally sweeter start.' }
];

/* ---------- MB-PER-001 Q3 · Dietary requirements and allergies ----------
   Two clearly separated areas on one screen. Both multi-select.
   Safety restrictions always override preferences. */
export const DIETARY = [
  { id: 'vegetarian', label: 'Vegetarian' },
  { id: 'vegan',      label: 'Vegan' },
  { id: 'dairyFree',  label: 'Dairy-Free' },
  { id: 'glutenFree', label: 'Gluten-Free', special: true },
  { id: 'halal',      label: 'Halal only' }
];

/* An allergy is a HARD safety filter. An allergen-restricted item must not
   appear in a recommendation, a swap or an add-on (MB-BOX-001 §9). */
export const ALLERGENS = [
  { id: 'gluten',  label: 'Gluten / Wheat' },
  { id: 'dairy',   label: 'Milk / Dairy' },
  { id: 'egg',     label: 'Egg' },
  { id: 'peanut',  label: 'Peanut' },
  { id: 'treenut', label: 'Tree nuts' },
  { id: 'sesame',  label: 'Sesame' },
  { id: 'soy',     label: 'Soy' }
];

/* ---------- MB-PER-001 §2 · Daily Morning Context ---------- */
export const CONTEXTS = [
  { id: 'active',  label: 'Active Morning',    blurb: 'A more active or physically demanding morning.' },
  { id: 'regular', label: 'Regular Workday',   blurb: 'A typical workday morning.' },
  { id: 'busy',    label: 'Busy & On the Go',  blurb: 'A time-sensitive morning where convenience matters strongly.' },
  { id: 'relaxed', label: 'Relaxed Morning',   blurb: 'A less rushed morning with greater flexibility.' }
];

/* ---------- MB-REC-001 §7 · Context priority (tie-break only) ----------
   Used ONLY when the user selected multiple Breakfast Preferences and more
   than one eligible candidate remains. It never introduces a Preference the
   user did not select. */
export const CONTEXT_PRIORITY = {
  active:  ['savory', 'fresh',  'bakery', 'sweet'],
  regular: ['savory', 'fresh',  'bakery', 'sweet'],
  busy:    ['bakery', 'savory', 'sweet',  'fresh'],
  relaxed: ['savory', 'bakery', 'fresh',  'sweet']
};

/* ---------- MB-REC-001 §15.1 · Internal reason codes ----------
   Backend / analytics only. Never shown to the customer. */
export const REASON = {
  PRIMARY: 'PRIMARY_CONTEXT_PRIORITY',
  SECONDARY: 'SECONDARY_ELIGIBLE_OPTION',
  SUBSTITUTION: 'SYSTEM_DIETARY_SUBSTITUTION',
  NONE: 'NO_ELIGIBLE_RECOMMENDATION'
};

/* ---------- MB-PRO-001 §2 · Size ----------
   Size changes quantity, not composition. Regular is the reference size. */
export const SIZES = [
  { id: 'light',   label: 'Light' },
  { id: 'regular', label: 'Regular', def: true },
  { id: 'large',   label: 'Large' }
];

/* ---------- MB-DLV-001 §2–3 · Cutoff and delivery windows ---------- */
export const CUTOFF_HOUR = 21;                 // 21:00 the previous day
export const DELIVERY_WINDOWS = [
  { id: 'w1', label: '7:30 – 8:30 AM' },
  { id: 'w2', label: '8:30 – 9:30 AM' },
  { id: 'w3', label: '9:30 – 10:30 AM' }
];

/* ---------- MB-DLV-001 §5 · Customer-facing tracking ----------
   Deliberately simple. Richer states exist in operations. */
export const CUSTOMER_STATUS = ['Order Confirmed', 'Being Prepared', 'Out for Delivery', 'Delivered'];

/* ---------- MB-OPS-001 §5–7 · Operational states ---------- */
export const BAKERY_STATES   = ['Assigned', 'Confirmed', 'In Preparation', 'Ready', 'Handed Over'];
export const DELIVERY_STATES = ['Picked Up', 'Out for Delivery', 'Delivered'];
export const EXCEPTION_KINDS = [
  'Product/Ingredient Unavailable', 'Capacity Issue', 'Dietary/Allergy Issue',
  'Equipment/Operational Issue', 'Delivery Delay', 'Location Unavailable', 'Other'
];

/* ---------- MB-REC-001 §14 · Feedback ---------- */
export const FEEDBACK = ['Loved it', 'Not for me'];

/* ============================================================
   Pricing architecture — MB-BOX-001 §8
     Breakfast Base Price + Size Adjustment + Add-ons = Final Price
   The standard is explicit: "Actual AED prices remain TBD pending
   component costing, bakery economics, packaging, Morning Box margin
   and delivery economics."
   The ARCHITECTURE below is implemented exactly. The NUMBERS are
   indicative placeholders and are labelled as such everywhere they
   appear in the interface.
   ============================================================ */
export const PRICES_ARE_INDICATIVE = true;

/* "Morning Box may use a limited number of internal price levels based on
   product composition and cost; these levels are not shown as user-facing
   budget categories." (MB-BOX-001 §8) */
export const PRICE_LEVELS = { L1: 32, L2: 39, L3: 46, L4: 54 };   // AED, indicative

/* Light is below the Regular base; Large is above it. */
export const SIZE_ADJUSTMENT = { light: -7, regular: 0, large: 11 };   // AED, indicative

/* MB-BOX-001 §8 / MB-PRO-001 §14.1: every add-on has its own price, so each
   bread has its own half- and whole-loaf price (keyed by bread id).
   `bread` keeps the lowest half / whole price ("from" prices) for older screens. */
const BREAD_DEFAULT = { half: 12, whole: 20 };
export const ADDON_PRICES = {                                     // AED, indicative
  bread: { ...BREAD_DEFAULT },
  breads: Object.fromEntries(ADDON_BREAD.map(id => [id, { ...BREAD_DEFAULT }])),
  pastry: { 'Plain Croissant': 11, 'Cheese Croissant': 13, 'Pain au Chocolat': 13, 'Fruit Danish': 14, 'Gluten-Free Blueberry Muffin': 15 /* SAMPLE */ }
};

/* Launch Delivery Requirements v1.0 (client confirmed 1 Dec 2026): a fee per scheduled delivery day, the same for
   Door and Reception, Personal and Business. Free when that day's food subtotal (with extras, before discounts)
   is above the threshold. Its own line on receipts and invoices, never deducted from the bakery's share.
   VAT-inclusive; never discounted; refunded with a cancelled or failed day. Both numbers are set in Admin → Prices. */
export const DELIVERY = { fee: 3, freeOver: 100 };
export const DELIVERY_FEE = DELIVERY.fee;   // older imports
/** The delivery fee for one day, from its food subtotal before discounts. */
export const deliveryFeeFor = foodGross => (Math.round(foodGross * 100) / 100 > DELIVERY.freeOver ? 0 : DELIVERY.fee);
/** The customer-facing message, always from the current Admin settings. */
export const deliveryMessage = () => (DELIVERY.fee > 0
  ? `Only AED ${DELIVERY.fee} for delivery. Free delivery on daily orders over AED ${DELIVERY.freeOver}.`
  : 'Free delivery on every order.');

/* Volume discount tiers moved to the launch discounts (src/domain/discounts.js, Admin → Discounts). */
export const volumeDiscount = qty => volumePct('business', qty);

/* ---------- Admin-editable pricing ----------
   The numbers above are the defaults. Morning Box sets the real prices in the
   ops console (Admin → Pricing); the server stores them and sends them to the
   app, and applyPricing() updates these same objects in place so the engine,
   the screens and the server all price from one source. */
export const PRICING = { indicative: PRICES_ARE_INDICATIVE };
export const pricingSnapshot = () => ({
  indicative: PRICING.indicative,
  priceLevels: { ...PRICE_LEVELS },
  sizeAdjustment: { ...SIZE_ADJUSTMENT },
  addons: { bread: Object.fromEntries(Object.entries(ADDON_PRICES.breads).map(([id, b]) => [id, { ...b }])), pastry: { ...ADDON_PRICES.pastry } },
  delivery: { ...DELIVERY }
});
export const DEFAULT_PRICING = pricingSnapshot();
/** Bread prices per bread id. A saved/legacy { half, whole } (one price for every bread) is expanded to each bread. */
export function expandBreadPrices(b) {
  if (!b || typeof b !== 'object') return {};
  if ('half' in b || 'whole' in b) return Object.fromEntries(ADDON_BREAD.map(id => [id, { half: b.half, whole: b.whole }]));
  return b;
}
/** Price of one add-on unit by item id: a bread's half / whole loaf, or a pastry (MB-BOX-001 §8). */
export function addonPrice(group, item, unit) {
  if (group === 'bread') return ADDON_PRICES.breads[item]?.[unit] ?? ADDON_PRICES.bread[unit];
  return ADDON_PRICES.pastry[COMPONENTS[item]?.name] || 12;
}
export function applyPricing(p) {
  if (!p || typeof p !== 'object') return;
  if (typeof p.indicative === 'boolean') PRICING.indicative = p.indicative;
  for (const k of Object.keys(PRICE_LEVELS)) if (Number.isFinite(p.priceLevels?.[k])) PRICE_LEVELS[k] = p.priceLevels[k];
  for (const k of ['light', 'large']) if (Number.isFinite(p.sizeAdjustment?.[k])) SIZE_ADJUSTMENT[k] = p.sizeAdjustment[k];
  const bread = expandBreadPrices(p.addons?.bread);
  for (const id of Object.keys(ADDON_PRICES.breads)) for (const k of ['half', 'whole']) if (Number.isFinite(bread[id]?.[k])) ADDON_PRICES.breads[id][k] = bread[id][k];
  for (const k of ['half', 'whole']) ADDON_PRICES.bread[k] = Math.min(...Object.values(ADDON_PRICES.breads).map(b => b[k]));
  for (const k of Object.keys(ADDON_PRICES.pastry)) if (Number.isFinite(p.addons?.pastry?.[k])) ADDON_PRICES.pastry[k] = p.addons.pastry[k];
  if (Number.isFinite(p.delivery?.fee)) DELIVERY.fee = p.delivery.fee;
  if (Number.isFinite(p.delivery?.freeOver)) DELIVERY.freeOver = p.delivery.freeOver;
}

export const fmtAED = n =>
  new Intl.NumberFormat('en-AE', { minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(Math.round(n));

/* Dates are always shown with the exact date, never the weekday alone
   (MB-FLW-001 §3). */
export const fmtDate = d => d.toLocaleDateString('en-GB',
  { weekday: 'short', day: 'numeric', month: 'short' });
export const fmtDateLong = d => d.toLocaleDateString('en-GB',
  { weekday: 'long', day: 'numeric', month: 'long' });
/* Local calendar date — toISOString() would shift the day in any timezone
   east or west of UTC, which silently moves every cutoff. */
export const isoDate = d =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/* Cutoffs and delivery mornings are Dubai time (UTC+4, no daylight saving),
   whatever timezone the customer's phone or the server is set to. */
export const DUBAI_OFFSET_MS = 4 * 3.6e6;
function dubaiParts(now) {
  const w = new Date(now.getTime() + DUBAI_OFFSET_MS);
  return { y: w.getUTCFullYear(), m: w.getUTCMonth(), d: w.getUTCDate(), h: w.getUTCHours() };
}
/** Hour of the day (0–23) in Dubai. */
export const dubaiHour = (now = new Date()) => dubaiParts(now).h;
/** Today's calendar date in Dubai, as YYYY-MM-DD. */
export const dubaiTodayIso = (now = new Date()) => { const p = dubaiParts(now); return isoDate(new Date(p.y, p.m, p.d)); };
/** Shift an ISO calendar date by whole days. */
export const addDaysIso = (iso, n) => { const [y, m, d] = iso.split('-').map(Number); return isoDate(new Date(y, m - 1, d + n)); };
/** Dubai calendar date of an instant (e.g. a UTC timestamp from the server). */
export const dubaiIsoOf = instant => dubaiTodayIso(instant instanceof Date ? instant : new Date(instant));

/** The earliest orderable morning, honouring the 9:00 PM cutoff (Dubai time).
    Returned as a local Date at midnight of that calendar day. */
export function firstOrderableDate(now = new Date()) {
  const p = dubaiParts(now);
  return new Date(p.y, p.m, p.d + (p.h >= CUTOFF_HOUR ? 2 : 1));
}

/** The orderable horizon: the next `days` mornings from the first available. */
export function orderableDates(now = new Date(), days = 14) {
  const start = firstOrderableDate(now);
  return Array.from({ length: days }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
}

/** A planned day may be edited or cancelled until 9:00 PM (Dubai) the evening before. */
export function cutoffFor(dateIso) {
  const [y, m, d] = dateIso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1, CUTOFF_HOUR) - DUBAI_OFFSET_MS);
}
export const isBeforeCutoff = (dateIso, now = new Date()) => now < cutoffFor(dateIso);

/* ---------- MB-PRD-001 §3 · Service areas, launched sequentially ----------
   Client 7 Dec: the launch areas are Meydan One (Azizi Riviera), Sobha Hartland I and Meydan; DIFC and Downtown
   Dubai are switched off for now. Morning Box switches areas on in Admin → Company; only active areas accept
   deliveries. Ids are stored on addresses and orders, so they never change ('Meydan One' keeps its id). */
export const SERVICE_AREAS = [
  { id: 'Meydan One', label: 'Meydan One (Azizi Riviera)', phase: 1 },
  { id: 'Sobha Hartland I', label: 'Sobha Hartland I', phase: 1 },
  { id: 'Meydan', label: 'Meydan', phase: 1 },
  { id: 'DIFC', label: 'DIFC', phase: 2 },
  { id: 'Downtown Dubai', label: 'Downtown Dubai', phase: 2 }
];
export const ACTIVE_AREAS = ['DIFC'];
export function applyAreas(list) {
  const ok = Array.isArray(list) ? SERVICE_AREAS.map(a => a.id).filter(id => list.includes(id)) : [];
  if (ok.length) ACTIVE_AREAS.splice(0, ACTIVE_AREAS.length, ...ok);
}
/* Client feedback PRD-004 (Gluten-Free – MVP adjustment): the option stays visible, but until Morning Box has an
   approved gluten-free partner bakery and verified items (switched on in Admin → Company) it can't be ordered. */
export const GLUTEN_FREE = { available: false };
export const applyGlutenFree = v => { if (typeof v === 'boolean') GLUTEN_FREE.available = v; };
export const GLUTEN_FREE_MESSAGE = 'Gluten-free breakfasts are not yet available on the Morning Box menu. We’re working to introduce them soon. Please deselect Gluten-Free to continue with other breakfast options.';
export const glutenFreeBlocked = (dietary = []) => !GLUTEN_FREE.available && dietary.includes('glutenFree');
/* Client feedback 25 Dec 2026: a Gluten / Wheat allergy can be saved in the profile, but until the same switch is on
   (verified partner bakery) nothing can be ordered with it. Client wording. */
export const glutenAllergyBlocked = (allergies = []) => !GLUTEN_FREE.available && allergies.includes('gluten');
export const GLUTEN_ALLERGY_MESSAGE = {
  title: 'Gluten / Wheat options are not available yet',
  text: 'You can still save this in your profile. At the moment, Morning Box does not have a verified bakery partner that can safely accommodate gluten / wheat allergies. We’ll let you know once suitable options become available.'
};
export const NO_BREAKFASTS_MESSAGE = {
  title: 'No suitable breakfasts are available yet',
  text: 'You can still save this in your profile. At the moment, nothing on our menu safely matches your dietary needs and allergies with the breakfast types you chose.'
};
/** The area to store for a delivery: the one asked for when it is active. With one active area, an address that names
    no area (from an app version before the Area field) is that area; an area that is not active is never accepted. */
export const areaFor = requested => (ACTIVE_AREAS.includes(requested) ? requested : !requested && ACTIVE_AREAS.length === 1 ? ACTIVE_AREAS[0] : null);
export const areasText = () => (ACTIVE_AREAS.length > 1 ? `${ACTIVE_AREAS.slice(0, -1).join(', ')} & ${ACTIVE_AREAS.at(-1)}` : ACTIVE_AREAS[0] || '');
/** Short form for small headers: "DIFC & Downtown", or "3 areas in Dubai". */
export const areasShort = () => (ACTIVE_AREAS.length > 2 ? `${ACTIVE_AREAS.length} areas in Dubai` : ACTIVE_AREAS.map(a => a.split(' ')[0]).join(' & '));
