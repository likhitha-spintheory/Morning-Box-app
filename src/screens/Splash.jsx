import { useEffect, useState } from 'react';
import { Logo } from '../components/ui.jsx';
import { ACTIVE_AREAS } from '../domain/standards.js';

const KEY = 'morningbox.splash.seen';

/** Brand splash (style-1 P01), shown once per browser session while the app opens. */
export default function Splash() {
  const [show, setShow] = useState(() => { try { return !sessionStorage.getItem(KEY); } catch { return false; } });
  const [fading, setFading] = useState(false);
  useEffect(() => {
    if (!show) return undefined;
    try { sessionStorage.setItem(KEY, '1'); } catch { /* storage blocked: show once in memory */ }
    const t1 = setTimeout(() => setFading(true), 1700);
    const t2 = setTimeout(() => setShow(false), 2050);
    return () => { clearTimeout(t1); clearTimeout(t2); };
  }, [show]);
  if (!show) return null;
  return (
    <div role="presentation" onClick={() => setShow(false)}
      style={{ position: 'fixed', inset: 0, zIndex: 50, background: 'var(--ivory)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', transition: 'opacity .35s', opacity: fading ? 0 : 1 }}>
      <svg viewBox="0 0 280 60" width="280" aria-hidden="true" style={{ marginBottom: 12 }}>
        <path d="M10 56 Q140 -4 270 56" fill="none" stroke="#E6D3AE" strokeWidth="2.5" strokeDasharray="2 8" strokeLinecap="round" />
      </svg>
      <Logo width={Math.min(300, (typeof window !== 'undefined' ? window.innerWidth : 360) - 48)} to="/" />
      {/* Client design, 28 Dec 2026. The areas are the ones switched on in Admin. */}
      <div style={{ marginTop: 40, padding: '0 20px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8, textAlign: 'center', color: 'var(--text-2)' }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 14, fontSize: 14, fontWeight: 600, letterSpacing: '.18em', whiteSpace: 'nowrap' }}>
          <i style={{ width: 38, height: 1.5, background: 'var(--gold)' }} />NOW SERVING IN<i style={{ width: 38, height: 1.5, background: 'var(--gold)' }} />
        </span>
        <span className="serif" style={{ fontSize: 36, lineHeight: 1.15, color: '#8F5E12' }}>DUBAI, UAE</span>
        <span style={{ fontSize: 15, letterSpacing: '.03em', lineHeight: 1.6 }}>{ACTIVE_AREAS.map(a => a.replace(/ I$/, ' 1')).join(' · ')}</span>
      </div>
      <span className="help" style={{ position: 'absolute', bottom: 'calc(48px + var(--mb-inset-bottom))', fontSize: 17 }}>Good mornings, made for you.</span>
    </div>
  );
}
