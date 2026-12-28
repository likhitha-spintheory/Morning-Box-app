import { useEffect, useState } from 'react';
import { Icon } from './ui.jsx';
import { activeAreaAt } from '../domain/places.js';

/** Optional location hint on the Delivery steps (client, 28 Dec 2026). Information only: the delivery address decides
    whether we can deliver, never the phone's location, because breakfast can be ordered for someone else.
    The location is compared on the device; it is never sent or saved. Without permission nothing is blocked. */
export default function LocationCheck({ onChoose }) {
  /* The phone apps don't ask for the location permission, so there the address is simply entered by hand. */
  const possible = typeof navigator !== 'undefined' && !!navigator.geolocation && !window.Capacitor?.isNativePlatform?.();
  const [at, setAt] = useState('idle');   // idle | checking | in | out | unknown
  const detect = () => {
    setAt('checking');
    navigator.geolocation.getCurrentPosition(
      ({ coords: c }) => setAt(activeAreaAt(c.latitude, c.longitude) ? 'in' : c.accuracy > 3000 ? 'unknown' : 'out'),
      () => setAt('unknown'), { timeout: 8000, maximumAge: 300000 });
  };
  /* Already allowed: check straight away. Otherwise the customer is only asked if they tap the button. */
  useEffect(() => {
    if (possible) navigator.permissions?.query({ name: 'geolocation' }).then(p => { if (p.state === 'granted') detect(); }).catch(() => {});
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
