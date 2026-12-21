import { useState } from 'react';

/* Weekly bakery settlements (Bakery Partner Agreement §8, Appendix C): one statement per bakery for each
   Monday–Sunday week, delivered mornings only, made every Monday from 09:00 and paid by Stripe transfer to the
   bakery's connected account. Staff can open a statement, retry a failed transfer, or record a bank transfer. */
const small = { width: 'auto', padding: '0 14px', minHeight: 38 };
const STATUS_CLASS = { Paid: 'ok', 'Paid by bank transfer': 'ok', 'Transfer pending': 'prep', 'Awaiting Stripe setup': 'prep', 'Transfer failed': 'off', 'Carried forward': 'done', 'Nothing to pay': 'done' };
const money = n => Number(n || 0).toFixed(2);

/** Opens a statement or commission invoice. In the phone app (Capacitor) pop-up windows don't work, so the
    document is saved and the share sheet opens (save, email, print), as for customer invoices. */
export async function openStatement(html, filename = 'Morning Box document') {
  if (window.Capacitor?.isNativePlatform?.()) {
    const [{ Filesystem, Directory, Encoding }, { Share }] = await Promise.all([import('@capacitor/filesystem'), import('@capacitor/share')]);
    const name = `${filename.replace(/[^\w .-]+/g, ' ').trim() || 'document'}.html`;
    const { uri } = await Filesystem.writeFile({ path: name, data: html, directory: Directory.Cache, encoding: Encoding.UTF8 });
    await Share.share({ title: filename, url: uri, dialogTitle: 'Save or share' });
    return true;
  }
  const w = window.open('', '_blank');
  if (!w) return false;
  w.document.open(); w.document.write(html); w.document.close();
  return true;
}

export function Settlements({ data, call, act, busy }) {
  const [refs, setRefs] = useState({});
  const [err, setErr] = useState('');
  const open = async (id, what = 'statement') => {
    setErr('');
    try { const { html } = await call('GET', `/admin/settlements/${id}/${what}`); if (!(await openStatement(html, what === 'statement' ? `Settlement statement ${id}` : `Commission invoice ${id}`))) setErr('Allow pop-ups for this site to open it.'); }
    catch (e) { setErr(e.message); }
  };
  const items = data.items || [];
  return (
    <section className="stack gap-16">
      <p className="help" style={{ margin: 0 }}>
        Every Monday from 09:00 (Dubai) each partner bakery gets a statement for the Monday to Sunday week just ended: delivered and reconciled mornings only,
        less the Morning Box commission and any refunds charged to the bakery (the commission on refunded food is returned). Each statement comes with
        Studio Nest’s commission invoice to the bakery. The net amount is sent straight away by Stripe transfer to the bakery’s Stripe account.
        Mornings with an open issue are held and settled once cleared. Settlements start with mornings from {data.from}.
      </p>
      {!data.stripe && <div className="banner-warn" role="status"><span>Stripe is not configured on this server, so statements wait as “Awaiting Stripe setup”. They can be paid by bank transfer and recorded here.</span></div>}
      <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <span className="strong">{items.length} statements</span>
        <button type="button" className="btn-secondary" style={small} disabled={busy} onClick={() => act('POST', '/admin/settlements/run')}>Make last week’s statements now</button>
      </div>
      {err && <div className="banner-err" role="alert">{err}</div>}
      {items.length === 0 ? <p className="help">No statements yet. The first ones are made on the Monday after the first delivered week.</p> : (
        <div style={{ overflowX: 'auto' }}>
          <table className="ops-table">
            <thead><tr><th>Week</th><th>Bakery</th><th style={{ textAlign: 'right' }}>Mornings</th><th style={{ textAlign: 'right' }}>Food sales</th><th style={{ textAlign: 'right' }}>Commission</th><th style={{ textAlign: 'right' }}>Refunds</th><th style={{ textAlign: 'right' }}>Net AED</th><th>Status</th><th /></tr></thead>
            <tbody>{items.map(s => (
              <tr key={s.id}>
                <td>{s.periodStart} to {s.periodEnd}{s.held ? <div className="xs">{s.held} held</div> : null}</td>
                <td>{s.bakery}</td>
                <td style={{ textAlign: 'right' }}>{s.mornings}</td>
                <td style={{ textAlign: 'right' }}>{money(s.foodSales)}</td>
                <td style={{ textAlign: 'right' }}>{money(s.commission + s.commissionVat)}</td>
                <td style={{ textAlign: 'right' }}>{money(s.deductions)}</td>
                <td style={{ textAlign: 'right' }}><b>{money(s.net)}</b></td>
                <td><span className={`status ${STATUS_CLASS[s.status] || ''}`}>{s.status}</span>
                  {s.transferError && <div className="xs" style={{ color: 'var(--err)' }}>{s.transferError}</div>}
                  {s.manualRef && <div className="xs">Ref {s.manualRef}</div>}</td>
                <td className="stack gap-6" style={{ minWidth: 200 }}>
                  <button type="button" className="btn-text" onClick={() => open(s.id)}>Statement</button>
                  {s.commissionInvoice && <button type="button" className="btn-text" onClick={() => open(s.id, 'commission-invoice')}>{s.commissionInvoice.type === 'credit' ? 'Commission credit note' : 'Commission invoice'} {s.commissionInvoice.no}</button>}
                  {s.status === 'Transfer failed' && <button type="button" className="btn-text" disabled={busy} onClick={() => act('POST', `/admin/settlements/${s.id}/retry`)}>Retry transfer</button>}
                  {['Awaiting Stripe setup', 'Transfer failed', 'Transfer pending'].includes(s.status) && (
                    <span className="row" style={{ gap: 6 }}>
                      <input className="input" style={{ width: 130, minHeight: 36 }} placeholder="Bank ref" aria-label="Bank transfer reference" value={refs[s.id] || ''} onChange={e => setRefs(r => ({ ...r, [s.id]: e.target.value }))} />
                      <button type="button" className="btn-text" disabled={busy || !(refs[s.id] || '').trim()} onClick={() => window.confirm(`Record that AED ${money(s.net)} was paid to ${s.bakery} by bank transfer? No Stripe transfer will be made for this statement.`) && act('POST', `/admin/settlements/${s.id}/paid`, { reference: refs[s.id].trim() })}>Paid by bank</button>
                    </span>
                  )}
                </td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
    </section>
  );
}
