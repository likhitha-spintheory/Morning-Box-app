import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { post } from '../api.js';

/** "Sold by" on the order summary before payment (client, 9 Dec 2026): the nearest bakery serving the delivery
    address that accepts the whole order. The same bakery is the seller on the invoice. When no bakery can take the
    whole order, the unavailable date and the dates available instead are shown here, before payment. */
export default function SoldBy({ path, body, changeTo, onUnavailable }) {
  const key = JSON.stringify(body);
  const [state, setState] = useState(null);
  useEffect(() => {
    let live = true;
    setState(null);
    const t = setTimeout(() => {
      post(path, body).then(r => {
        if (!live) return;
        const all = new Map();
        (r.days || []).forEach(d => d.sellers.forEach(s => all.set(s.id, s)));
        setState({ sellers: [...all.values()] });
      }).catch(e => { if (live) setState(e.code === 'capacity_full' ? { unavailable: e.message } : null); });
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [path, key]); // eslint-disable-line react-hooks/exhaustive-deps
  /* Pay stays off while no bakery can take the whole order. */
  const blocked = !!state?.unavailable;
  useEffect(() => { onUnavailable?.(blocked); }, [blocked]); // eslint-disable-line react-hooks/exhaustive-deps
  if (state?.unavailable) {
    return (
      <div className="banner-err stack" role="alert" style={{ gap: 8, alignItems: 'flex-start' }}>
        <span>{state.unavailable}</span>
        {changeTo && <Link to={changeTo} className="link strong">Change dates</Link>}
      </div>
    );
  }
  const sellers = state?.sellers;
  if (!sellers?.length) return null;
  const en = sellers.map(s => s.name).join(' & ');
  const ar = sellers.map(s => s.nameAr || s.name).join(' و ');
  return (
    <p className="sold-by xs" style={{ margin: 0 }}>
      Sold by <span className="strong">{en}</span> · <span dir="rtl" lang="ar">البائع: {ar}</span>
    </p>
  );
}
