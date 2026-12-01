/* "We've updated our Terms" notice for signed-in customers who accepted an older version.
   Shown on the personal Today screen and the Group & Business home, so business-only customers see it too.
   OK records acceptance of the current version (POST /me/accept-terms). */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { get, post } from '../api.js';
import { Icon } from './ui.jsx';

export function TermsNotice({ session }) {
  const [me, setMe] = useState(null);
  useEffect(() => { if (session) get('/me').then(setMe).catch(() => {}); }, [session]);
  if (!me || me.termsAccepted !== false) return null;
  const accept = () => post('/me/accept-terms').then(setMe).catch(() => {});
  return (
    <div className="note" role="status"><Icon name="doc" size={20} stroke={1.6} style={{ flex: 'none' }} />
      <span style={{ flex: 1 }}>We’ve updated our <Link to="/legal/terms" className="link">Terms</Link> and our <Link to="/legal/refunds" className="link">Refunds &amp; Delivery Policy</Link>.</span>
      <button type="button" className="link" onClick={accept}>OK</button></div>
  );
}
