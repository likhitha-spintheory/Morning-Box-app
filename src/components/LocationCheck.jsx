import { useEffect, useState } from 'react';
import { Icon } from './ui.jsx';
import { activeAreaAt, nearActiveArea } from '../domain/places.js';

const inApp = () => typeof window !== 'undefined' && !!window.Capacitor?.isNativePlatform?.();
/* The phone apps ask through the Capacitor plugin (one system question). App versions built before it was added can't
   ask, so the button isn't shown there and the address is simply entered by hand. */
const supported = () => (inApp() ? !!window.Capacitor.isPluginAvailable?.('Geolocation') : typeof navigator !== 'undefined' && !!navigator.geolocation);
/** Already allowed by the customer? Never asks. */
async function allowed() {
  if (inApp()) {
    const p = await (await import('@capacitor/geolocation')).Geolocation.checkPermissions();
    return p.location === 'granted' || p.coarseLocation === 'granted';
  }
  return (await navigator.permissions?.query({ name: 'geolocation' }))?.state === 'granted';
}
async function position() {
  if (inApp()) return (await (await import('@capacitor/geolocation')).Geolocation.getCurrentPosition({ timeout: 10000, maximumAge: 300000 })).coords;
  return new Promise((ok, no) => navigator.geolocation.getCurrentPosition(p => ok(p.coords), no, { timeout: 8000, maximumAge: 300000 }));
}

/** Optional location hint on the Delivery steps (client, 28 Dec 2026). Information only: the delivery address decides
    whether we can deliver, never the phone's location, because breakfast can be ordered for someone else.
    The location is compared on the device; it is never sent or saved. Without permission nothing is blocked. */
export default function LocationCheck({ onChoose }) {
  const possible = supported();
  const [at, setAt] = useState('idle');   // idle | checking | in | out | unknown
  const detect = () => {
    setAt('checking');
    /* An approximate location near one of our areas is "unknown", never a wrong "not delivering here". */
    position().then(c => setAt(activeAreaAt(c.latitude, c.longitude) ? 'in' : nearActiveArea(c.latitude, c.longitude, c.accuracy) ? 'unknown' : 'out'))
      .catch(() => setAt('unknown'));
  };
  /* Already allowed: check straight away. Otherwise the customer is only asked if they tap the button. */
  useEffect(() => {
    if (possible) allowed().then(yes => { if (yes) detect(); }).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!possible) return null;
  if (at === 'out') {
    return (
      <div className="note" role="status"><Icon name="pin" size={20} stroke={1.6} style={{ flex: 'none' }} />
        <span className="stack gap-8"><b>We’re not delivering to your area yet.</b>
          <span>Morning Box is currently available in selected areas of Dubai. You can still place an order for an address within our delivery zones.</span>
          <button type="button" className="link" style={{ alignSelf: 'flex-start' }} onClick={onChoose}>Choose a Delivery Address</button></span></div>
    );
  }
  if (at === 'in') return <div className="note" role="status"><Icon name="pin" size={20} stroke={1.6} style={{ flex: 'none' }} /><span>Good news, we deliver where you are. Add your delivery address below.</span></div>;
  if (at === 'unknown') return <span className="help" role="status">We couldn’t check your location. No problem, just enter your delivery address below.</span>;
  return <button type="button" className="link" style={{ alignSelf: 'flex-start' }} disabled={at === 'checking'} onClick={detect}>{at === 'checking' ? 'Checking your location…' : 'Do you deliver where I am now?'}</button>;
}

/** Bring the customer to the first address field. */
export const focusField = id => setTimeout(() => { const el = document.getElementById(id); el?.scrollIntoView({ block: 'center', behavior: 'smooth' }); el?.focus({ preventScroll: true }); }, 60);
/** Address problems the server can report: the customer needs to change the delivery address. */
export const ADDRESS_ERRORS = ['area_unavailable', 'area_mismatch', 'address_unconfirmed', 'address_check_failed', 'address_invalid', 'delivery_invalid'];
