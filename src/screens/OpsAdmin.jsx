import { Fragment, useEffect, useState } from 'react';
import { SERVICE_AREAS } from '../domain/standards.js';

/* Admin for the Morning Box team: partner bakeries (MB-BKY-001), prices
   (MB-BOX-001 §8, MB-B2B-001 §7) and company / support details. */

const CAP_LABEL = { glutenFree: 'Gluten-free', nutFree: 'Tree-nut-free', peanutFree: 'Peanut-free', dairyFree: 'Dairy-free', eggFree: 'Egg-free', vegan: 'Vegan', sesameFree: 'Sesame-free', soyFree: 'Soy-free' };
const ONBOARDING_LABEL = { allergenRecords: 'Ingredient, allergen and dietary records received', packaging: 'Packaging meets separation and protection requirements', systemReady: 'Order receipt, confirmation, status and exception workflow tested', pilotPassed: 'Controlled production and handoff test passed' };
const STATUS_CLASS = { Active: 'ok', 'Under Review': 'prep', Suspended: 'off' };
const small = { width: 'auto', padding: '0 16px', minHeight: 40 };
const WINDOWS = [['w1', '7:30–8:30'], ['w2', '8:30–9:30'], ['w3', '9:30–10:30']];
const windowCaps = wc => (wc ? `, per window ${WINDOWS.filter(([w]) => wc[w] != null).map(([w, label]) => `${label}: ${wc[w]}`).join(', ')}` : '');
/* Service areas after DIFC: each bakery can have its own distance to them, so the nearest bakery is chosen per delivery area. */
const LATER_AREAS = SERVICE_AREAS.filter(a => a.id !== 'DIFC');
const Field = ({ label, children }) => <div className="field" style={{ gap: 6, justifyContent: 'flex-end' }}><label>{label}</label>{children}</div>;

/* ---------- Bakeries ---------- */
export function Bakeries({ items, call, act, busy }) {
  const [catalog, setCatalog] = useState(null);
  const [adding, setAdding] = useState(false);
  useEffect(() => { call('GET', '/admin/catalog').then(setCatalog).catch(() => {}); }, [call]);
  if (!catalog) return <p className="help">Loading…</p>;
  return (
    <section className="stack gap-16">
      <div className="row"><span className="strong">{items.filter(b => b.status === 'Active').length} active of {items.length} partner bakeries</span>
        <button type="button" className="btn-secondary" style={small} onClick={() => setAdding(a => !a)}>{adding ? 'Cancel' : 'Add a bakery'}</button></div>
      <p className="help" style={{ margin: 0 }}>Only <b>Active</b> bakeries receive orders. Allocation goes to the nearest eligible bakery that can make every item, meets the allergy needs and has capacity left (MB-BKY-001).</p>
      {adding && <BakeryForm catalog={catalog} busy={busy} onSave={v => act('POST', '/admin/bakeries', v).then(ok => ok && setAdding(false))} />}
      {items.map(b => <Bakery key={b.id} b={b} catalog={catalog} call={call} act={act} busy={busy} />)}
    </section>
  );
}

/* Weekly payouts by Stripe Connect: the bakery sets up its own Stripe account from its Bakery View (Payments). */
function StripeLine({ b, call }) {
  const [s, setS] = useState(b.stripe);
  const [state, setState] = useState({ busy: false, error: '' });
  const check = async () => {
    setState({ busy: true, error: '' });
    try { setS(await call('GET', `/admin/bakeries/${b.id}/stripe`)); setState({ busy: false, error: '' }); } catch (e) { setState({ busy: false, error: e.message }); }
  };
  return (
    <span className="xs row" style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'flex-start' }}>
      <span>Stripe payouts: <b>{s?.label || 'Not set up'}</b>{s?.connected ? '' : b.email ? ' (the bakery starts it from Bakery View, Payments)' : ' (add the bakery email first)'}</span>
      {s?.connected && <button type="button" className="btn-text" disabled={state.busy} onClick={check}>{state.busy ? 'Checking…' : 'Check with Stripe'}</button>}
      {state.error && <span style={{ color: 'var(--err)' }}>{state.error}</span>}
    </span>
  );
}

function Bakery({ b, catalog, call, act, busy }) {
  const [mode, setMode] = useState(null);   // edit | status | condition
  const [status, setStatus] = useState({ status: b.status, note: '', verification: '' });
  const [sample, setSample] = useState({ product: '', result: catalog.sampleResults[0], note: '' });
  const [cond, setCond] = useState({ date: '', kind: catalog.conditions[0], item: '', capacity: '', need: 'glutenFree', note: '' });
  const [code, setCode] = useState('');
  const perf = b.performance;
  const approved = b.products ? `${b.products.length} approved products` : 'All Morning Box products';
  const [codeState, setCodeState] = useState({ busy: false, error: '' });
  const issueCode = async () => {
    if (codeState.busy) return;
    if (b.hasAccessCode && !window.confirm(`Issue a new access code for ${b.name}? The current code stops working straight away, so give the bakery the new one before their next shift.`)) return;
    setCodeState({ busy: true, error: '' });
    try { setCode((await call('POST', `/admin/bakeries/${b.id}/access-code`)).code); setCodeState({ busy: false, error: '' }); }
    catch (e) { setCodeState({ busy: false, error: e.message }); }
  };
  return (
    <article className={`card stack gap-10${b.status === 'Suspended' ? ' warn' : ''}`} style={{ padding: 18 }}>
      <div className="row" style={{ flexWrap: 'wrap', gap: 10 }}>
        <span className="row" style={{ gap: 10 }}><b style={{ fontSize: 18 }}>{b.name}</b><span className={`status ${STATUS_CLASS[b.status]}`}>{b.status}</span></span>
        <span className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
          {[['edit', 'Edit'], ['status', 'Change status'], ['samples', 'Samples'], ['condition', 'Report a condition']].map(([m, label]) =>
            <button key={m} type="button" className="btn-text" onClick={() => setMode(mode === m ? null : m)}>{mode === m ? 'Close' : label}</button>)}
          <button type="button" className="btn-text" disabled={busy || codeState.busy} onClick={issueCode}>{codeState.busy ? 'Creating…' : b.hasAccessCode ? 'New access code' : 'Create access code'}</button>
        </span>
      </div>
      {codeState.error && <div className="banner-err" role="alert">{codeState.error}</div>}
      {b.statusNote && <span className="help">{b.statusNote}</span>}
      {b.openSafety > 0 && <div className="banner-warn" role="status"><span><b>{b.openSafety} open safety incident{b.openSafety > 1 ? 's' : ''}</b> linked to this bakery. Consider Under Review (MB-BKY-001 §10).</span></div>}
      <span className="xs">Licence {b.licenceNo || 'not recorded'}{b.licenceExpiry ? ` (expires ${b.licenceExpiry})` : ''}, {b.bakesOwnBread ? 'bakes its own bread in-house' : 'own bread NOT confirmed'}, ready {b.readyLeadMinutes} min before each window</span>
      <span className="xs">{b.area}, {b.distanceKm} km, capacity {b.effectiveCapacity ?? b.dailyCapacity}{b.effectiveCapacity != null ? ` (stated ${b.dailyCapacity})` : ''} boxes/day{windowCaps(b.windowCapacity)}, {b.upcomingBoxes} upcoming, {approved}{b.danishFlavours.length ? `, Danish: ${b.danishFlavours.join(', ')}` : ''}</span>
      <span className="xs">Can handle: {Object.entries(b.capabilities).filter(([, v]) => v).map(([k]) => CAP_LABEL[k]).join(', ') || 'no special requirements'}{b.glutenFreeCertified ? ', gluten-free certified' : ''}</span>
      {(b.contactName || b.contactPhone || b.email) && <span className="xs">Contact: {b.contactName} {b.contactPhone}{b.email ? `, ${b.email}` : ''}</span>}
      <StripeLine b={b} call={call} />
      <span className="xs">So far: {perf.mornings} mornings, {perf.onTime} on time, {perf.late} late, {perf.unableToFulfil} not fulfilled, Loved it {perf.loved} / Not for me {perf.notForMe}</span>
      {code && <div className="note"><span>Bakery View access code for {b.name}: <b style={{ fontSize: 18, letterSpacing: '.1em' }}>{code}</b>. Share it with the bakery now; it isn’t shown again. They sign in at <b>#/bakery</b>.</span></div>}
      {b.conditions.length > 0 && (
        <table className="ops-table"><tbody>{b.conditions.map(c => (
          <tr key={c.id} className="warn"><td>{c.date}</td><td>{c.kind}{c.itemName ? `: ${c.itemName}` : ''}{c.capacity != null ? `, ${c.capacity} boxes` : ''}{c.need ? `, ${CAP_LABEL[c.need]}` : ''}{c.note ? `, ${c.note}` : ''}</td>
            <td><button type="button" className="btn-text" disabled={busy} onClick={() => act('DELETE', `/admin/conditions/${c.id}`)}>Clear</button></td></tr>
        ))}</tbody></table>
      )}
      {mode === 'edit' && <BakeryForm b={b} catalog={catalog} busy={busy} onSave={v => act('PUT', `/admin/bakeries/${b.id}`, v).then(ok => ok && setMode(null))} />}
      {mode === 'status' && (
        <div className="stack gap-8">
          <div className="row" style={{ gap: 8, justifyContent: 'flex-start', flexWrap: 'wrap' }}>
            {catalog.statuses.map(s => <button key={s} type="button" className={`status ${status.status === s ? STATUS_CLASS[s] : 'done'}`} style={{ border: 0, cursor: 'pointer' }} onClick={() => setStatus(x => ({ ...x, status: s }))}>{s}</button>)}
          </div>
          <input className="input" placeholder={status.status === 'Active' ? 'Note (optional)' : 'Issue and corrective action (required)'} value={status.note} onChange={e => setStatus(x => ({ ...x, note: e.target.value }))} />
          {status.status === 'Active' && b.status !== 'Active' && <input className="input" placeholder="Verification: how the corrective action was checked" value={status.verification} onChange={e => setStatus(x => ({ ...x, verification: e.target.value }))} />}
          <button type="button" className="btn-secondary" style={{ ...small, alignSelf: 'flex-start' }} disabled={busy} onClick={() => (status.status === 'Active' || window.confirm(`Set ${b.name} to ${status.status}? It stops receiving orders, and its unstarted orders for allocated dates will need to be re-allocated.`)) && act('POST', `/admin/bakeries/${b.id}/status`, status).then(ok => ok && setMode(null))}>Save status</button>
          <span className="xs">Suspended or Under Review bakeries stop receiving new allocations. Re-run allocation for dates already allocated to them.</span>
        </div>
      )}
      {mode === 'samples' && (
        <div className="stack gap-8">
          <span className="xs">Onboarding sample production: taste, portion, appearance, packaging, delivery suitability. Approval can be per product (MB-BKY-001 §8).</span>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'flex-start' }}>
            <select className="input" style={{ width: 240 }} aria-label="Product" value={sample.product} onChange={e => setSample(x => ({ ...x, product: e.target.value }))}><option value="">Product…</option>{catalog.items.map(i => <option key={i.id} value={i.id}>{i.name}</option>)}</select>
            <select className="input" style={{ width: 200 }} aria-label="Result" value={sample.result} onChange={e => setSample(x => ({ ...x, result: e.target.value }))}>{catalog.sampleResults.map(r => <option key={r}>{r}</option>)}</select>
            <input className="input" style={{ width: 240 }} placeholder="Notes" aria-label="Notes" value={sample.note} onChange={e => setSample(x => ({ ...x, note: e.target.value }))} />
            <button type="button" className="btn-secondary" style={small} disabled={busy || !sample.product} onClick={() => act('POST', `/admin/bakeries/${b.id}/samples`, sample).then(ok => ok && setSample(x => ({ ...x, product: '', note: '' })))}>Record</button>
          </div>
          {b.samples.map(x => <span key={x.id} className="xs">{x.created_at.slice(0, 10)}, {x.productName}: <b>{x.result}</b>{x.note ? ` (${x.note})` : ''}</span>)}
        </div>
      )}
      {mode === 'condition' && (
        <div className="row" style={{ gap: 8, flexWrap: 'wrap', justifyContent: 'flex-start' }}>
          <input className="input" type="date" style={{ width: 170 }} aria-label="Date" value={cond.date} onChange={e => setCond(x => ({ ...x, date: e.target.value }))} />
          <select className="input" style={{ width: 260 }} aria-label="Condition" value={cond.kind} onChange={e => setCond(x => ({ ...x, kind: e.target.value }))}>{catalog.conditions.map(k => <option key={k}>{k}</option>)}</select>
          {cond.kind === 'Item Unavailable' && <select className="input" style={{ width: 240 }} aria-label="Item" value={cond.item} onChange={e => setCond(x => ({ ...x, item: e.target.value }))}><option value="">Choose item</option>{catalog.items.map(i => <option key={i.id} value={i.id}>{i.name}</option>)}</select>}
          {cond.kind === 'Reduced Capacity' && <input className="input" style={{ width: 120 }} inputMode="numeric" placeholder="Boxes" aria-label="Reduced capacity" value={cond.capacity} onChange={e => setCond(x => ({ ...x, capacity: e.target.value }))} />}
          {cond.kind === 'Special Requirement Unavailable' && <select className="input" style={{ width: 200 }} aria-label="Requirement" value={cond.need} onChange={e => setCond(x => ({ ...x, need: e.target.value }))}>{catalog.capabilities.map(k => <option key={k} value={k}>{CAP_LABEL[k]}</option>)}</select>}
          <input className="input" style={{ width: 220 }} placeholder="Note" aria-label="Note" value={cond.note} onChange={e => setCond(x => ({ ...x, note: e.target.value }))} />
          <button type="button" className="btn-secondary" style={small} disabled={busy || !cond.date || (cond.kind === 'Reduced Capacity' && !/^\d+$/.test(String(cond.capacity).trim()))} onClick={() => act('POST', `/admin/bakeries/${b.id}/conditions`, { ...cond, capacity: cond.kind === 'Reduced Capacity' ? Number(cond.capacity) : undefined }).then(ok => ok && setMode(null))}>Add</button>
        </div>
      )}
      {b.log.length > 0 && <details><summary className="xs" style={{ cursor: 'pointer' }}>History</summary>{b.log.map((l, i) => <div key={i} className="xs">{l.created_at}, {l.message}</div>)}</details>}
    </article>
  );
}

function BakeryForm({ b, catalog, busy, onSave }) {
  const [v, setV] = useState(() => ({
    name: b?.name || '', area: b?.area || 'DIFC', distanceKm: b?.distanceKm ?? '', dailyCapacity: b?.dailyCapacity ?? '', effectiveCapacity: b?.effectiveCapacity ?? '',
    /* A new bakery starts with no approved products; each is added as its onboarding sample is approved (MB-BKY-001 §8). */
    windowCapacity: Object.fromEntries(WINDOWS.map(([w]) => [w, b?.windowCapacity?.[w] ?? ''])),
    areaDistances: Object.fromEntries(LATER_AREAS.map(a => [a.id, b?.areaDistances?.[a.id] ?? ''])),
    glutenFreeCertified: !!b?.glutenFreeCertified, capabilities: b?.capabilities || {}, allProducts: b ? !b.products : false, products: b?.products || [],
    danishFlavours: b?.danishFlavours || [], contactName: b?.contactName || '', contactPhone: b?.contactPhone || '', email: b?.email || '',
    licenceNo: b?.licenceNo || '', legalName: b?.legalName || '', legalAddress: b?.legalAddress || '', trn: b?.trn || '', licenceExpiry: b?.licenceExpiry || '', bakesOwnBread: !!b?.bakesOwnBread, onboarding: { ...(b?.onboarding || {}) }, readyLeadMinutes: b?.readyLeadMinutes ?? 30, payoutPct: b?.payoutPct ?? 85, nameAr: b?.nameAr || '', legalNameAr: b?.legalNameAr || '', legalAddressAr: b?.legalAddressAr || ''
  }));
  const set = k => e => setV(x => ({ ...x, [k]: e.target.value }));
  const toggle = (k, id) => setV(x => ({ ...x, [k]: x[k].includes(id) ? x[k].filter(y => y !== id) : [...x[k], id] }));
  const categories = [...new Set(catalog.items.map(i => i.category))];
  const save = () => onSave({
    ...v, distanceKm: Number(v.distanceKm), dailyCapacity: Number(v.dailyCapacity), readyLeadMinutes: Number(v.readyLeadMinutes), payoutPct: Number(v.payoutPct), licenceExpiry: v.licenceExpiry || null, effectiveCapacity: v.effectiveCapacity === '' ? null : Number(v.effectiveCapacity),
    products: v.allProducts ? null : v.products,
    /* Blank = no limit for that window; all blank = only the daily capacity applies. */
    windowCapacity: Object.fromEntries(WINDOWS.map(([w]) => [w, v.windowCapacity[w] === '' ? '' : Number(v.windowCapacity[w])])),
    areaDistances: Object.fromEntries(LATER_AREAS.map(a => [a.id, v.areaDistances[a.id] === '' ? '' : Number(v.areaDistances[a.id])]))
  });
  return (
    <div className="stack gap-12" style={{ borderTop: '1px solid var(--line-soft)', paddingTop: 12 }}>
      <div className="grid-2">
        <Field label="Name"><input className="input" value={v.name} onChange={set('name')} /></Field>
        <Field label="Area"><input className="input" value={v.area} onChange={set('area')} /></Field>
        <Field label="Distance to DIFC (km)"><input className="input" inputMode="decimal" value={v.distanceKm} onChange={set('distanceKm')} /></Field>
        {LATER_AREAS.map(a => <Field key={a.id} label={`Delivers to ${a.label}: distance (km)`}><input className="input" inputMode="decimal" placeholder="Empty = doesn’t deliver there" value={v.areaDistances[a.id]} onChange={e => setV(x => ({ ...x, areaDistances: { ...x.areaDistances, [a.id]: e.target.value } }))} /></Field>)}
        <Field label="Stated daily capacity (boxes)"><input className="input" inputMode="numeric" value={v.dailyCapacity} onChange={set('dailyCapacity')} /></Field>
        <Field label="Effective capacity we allocate (optional)"><input className="input" inputMode="numeric" placeholder="Same as stated" value={v.effectiveCapacity} onChange={set('effectiveCapacity')} /></Field>
        {WINDOWS.map(([w, label]) => <Field key={w} label={`Capacity ${label} (optional)`}><input className="input" inputMode="numeric" placeholder="No window limit" value={v.windowCapacity[w]} onChange={e => setV(x => ({ ...x, windowCapacity: { ...x.windowCapacity, [w]: e.target.value } }))} /></Field>)}
        <Field label="Contact name"><input className="input" value={v.contactName} onChange={set('contactName')} /></Field>
        <Field label="Contact phone"><input className="input" value={v.contactPhone} onChange={set('contactPhone')} /></Field>
        <Field label="Bakery email (weekly statements; Stripe payout account contact)"><input className="input" type="email" value={v.email} onChange={set('email')} /></Field>
        <Field label="Arabic name (on invoices, optional)"><input className="input" dir="rtl" value={v.nameAr} onChange={set('nameAr')} /></Field>
        <Field label="Legal name (seller on customer invoices)"><input className="input" placeholder={v.name} value={v.legalName} onChange={set('legalName')} /></Field>
        <Field label="Registered address (on invoices)"><input className="input" value={v.legalAddress} onChange={set('legalAddress')} /></Field>
        <Field label="Legal name in Arabic (as on the trade licence)"><input className="input" dir="rtl" value={v.legalNameAr} onChange={set('legalNameAr')} /></Field>
        <Field label="Registered address in Arabic"><input className="input" dir="rtl" value={v.legalAddressAr} onChange={set('legalAddressAr')} /></Field>
        <Field label="VAT TRN (15 digits, if registered)"><input className="input" inputMode="numeric" value={v.trn} onChange={set('trn')} /></Field>
        <Field label="Food business licence no."><input className="input" value={v.licenceNo} onChange={set('licenceNo')} /></Field>
        <Field label="Licence expiry"><input className="input" type="date" value={v.licenceExpiry} onChange={set('licenceExpiry')} /></Field>
        <Field label="Ready-by: minutes before each window"><input className="input" inputMode="numeric" value={v.readyLeadMinutes} onChange={set('readyLeadMinutes')} /></Field>
        <Field label="Bakery payout (% of breakfast price; 85% = 15% Studio Nest commission)"><input className="input" inputMode="decimal" value={v.payoutPct} onChange={set('payoutPct')} /></Field>
      </div>
      <label className="row" style={{ gap: 8, justifyContent: 'flex-start' }}><input type="checkbox" checked={v.bakesOwnBread} onChange={e => setV(x => ({ ...x, bakesOwnBread: e.target.checked }))} /> Bakes its own bread in-house (required, MB-BKY-001 §1)</label>
      <span className="label">Onboarding gate (Master Plan §6.1): all required before the first Active</span>
      {Object.entries(ONBOARDING_LABEL).map(([k, label]) => (
        <label key={k} className="row" style={{ gap: 8, justifyContent: 'flex-start' }}><input type="checkbox" checked={!!v.onboarding[k]} onChange={e => setV(x => ({ ...x, onboarding: { ...x.onboarding, [k]: e.target.checked } }))} /> {label}</label>
      ))}
      <span className="label">Allergy & dietary capability (from the audit)</span>
      <div className="chips">
        {catalog.capabilities.map(k => <button key={k} type="button" className={`chip${v.capabilities[k] ? ' on' : ''}`} aria-pressed={!!v.capabilities[k]} onClick={() => setV(x => ({ ...x, capabilities: { ...x.capabilities, [k]: !x.capabilities[k] } }))}>{CAP_LABEL[k]}</button>)}
        <button type="button" className={`chip${v.glutenFreeCertified ? ' on' : ''}`} aria-pressed={v.glutenFreeCertified} onClick={() => setV(x => ({ ...x, glutenFreeCertified: !x.glutenFreeCertified }))}>Gluten-free certified</button>
      </div>
      <span className="label">Fruit Danish variants it makes</span>
      <div className="chips">{catalog.danishFlavours.map(f => <button key={f} type="button" className={`chip${v.danishFlavours.includes(f) ? ' on' : ''}`} aria-pressed={v.danishFlavours.includes(f)} onClick={() => toggle('danishFlavours', f)}>{f}</button>)}</div>
      <label className="row" style={{ gap: 8, justifyContent: 'flex-start' }}><input type="checkbox" checked={v.allProducts} onChange={e => setV(x => ({ ...x, allProducts: e.target.checked }))} /> Approved for every Morning Box product</label>
      {!v.allProducts && categories.map(cat => (
        <div key={cat} className="stack gap-6"><span className="xs">{cat}</span>
          <div className="chips">{catalog.items.filter(i => i.category === cat).map(i => <button key={i.id} type="button" className={`chip${v.products.includes(i.id) ? ' on' : ''}`} aria-pressed={v.products.includes(i.id)} onClick={() => toggle('products', i.id)}>{i.name}</button>)}</div></div>
      ))}
      <button type="button" className="btn" style={{ alignSelf: 'flex-start', width: 'auto', padding: '0 28px' }} disabled={busy || !v.name.trim()} onClick={save}>{b ? 'Save bakery' : 'Add bakery (starts Under Review)'}</button>
    </div>
  );
}

/* ---------- Products & allergens (read-only, MB-PRO-001 §15.1) ---------- */
export function Products({ data }) {
  const [q, setQ] = useState('');
  const allergen = Object.fromEntries(data.allergens.map(a => [a.id, a.label]));
  const diet = Object.fromEntries(data.dietary.map(d => [d.id, d.label]));
  const list = ids => ids.map(id => allergen[id] || diet[id] || id).join(', ');
  const items = data.items.filter(i => !q.trim() || `${i.name} ${i.category}`.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <section className="stack gap-12">
      <div className="row" style={{ flexWrap: 'wrap', gap: 10 }}>
        <span className="strong">{data.items.length} products, ingredient &amp; allergen record</span>
        <input className="input" style={{ width: 240, minHeight: 40 }} placeholder="Search products" aria-label="Search products" value={q} onChange={e => setQ(e.target.value)} />
      </div>
      <p className="help" style={{ margin: 0 }}>Read-only. No product enters a recommendation, swap or add-on without this record (MB-PRO-001 §15.1). SAMPLE items are for testing until approved.</p>
      <table className="ops-table">
        <thead><tr><th>Product</th><th>Category</th><th>Contains</th><th>Suitable for</th><th>Approved variants</th></tr></thead>
        <tbody>{items.map(i => (
          <tr key={i.id} className={i.sample ? 'warn' : ''}>
            <td><b>{i.name}</b>{i.sample ? <small>, SAMPLE</small> : null}{i.note ? <><br /><small>{i.note}</small></> : null}</td>
            <td>{i.category}</td>
            <td>{i.allergens.length ? <b>{list(i.allergens)}</b> : 'None of the 7 listed allergens'}</td>
            <td>{list(i.diet) || '—'}</td>
            <td>{i.variants.length ? i.variants.map(v => <div key={v.id}><small>{v.label}{v.sample ? ' (sample)' : ''}: contains {v.allergens.length ? list(v.allergens) : 'none listed'}, suits {list(v.diet) || '—'}</small></div>) : '—'}</td>
          </tr>
        ))}</tbody>
      </table>
    </section>
  );
}

/* ---------- Pricing ---------- */
export function Pricing({ data, act, busy }) {
  const [p, setP] = useState(() => structuredClone(data.pricing));
  useEffect(() => setP(structuredClone(data.pricing)), [data]);
  const num = (path, v) => setP(x => { const n = structuredClone(x); let o = n; path.slice(0, -1).forEach(k => { o = o[k]; }); o[path.at(-1)] = v === '' ? '' : Number(v); return n; });
  const box = (path, value, label, hint) => (
    <Field label={label}><input className="input" inputMode="decimal" value={value} onChange={e => num(path, e.target.value)} />{hint && <span className="xs">{hint}</span>}</Field>
  );
  const save = () => act('PUT', '/admin/pricing', p);
  const regular = Object.values(p.priceLevels);
  return (
    <section className="stack gap-16">
      <div className="card stack gap-12" style={{ padding: 18 }}>
        <h2 className="h3">Breakfast price levels (Regular size, AED incl. VAT)</h2>
        <span className="xs">Customers only see one price per breakfast. These levels are internal (MB-BOX-001 §8). Swaps never change the price.</span>
        <div className="grid-2">{Object.keys(p.priceLevels).map(k => (
          <div key={k} className="stack gap-6">{box(['priceLevels', k], p.priceLevels[k], `Level ${k.slice(1)}`)}
            <details><summary className="xs" style={{ cursor: 'pointer' }}>{data.levels[k]?.length || 0} breakfasts</summary><span className="xs">{(data.levels[k] || []).join(', ')}</span></details></div>
        ))}</div>
      </div>
      <div className="card stack gap-12" style={{ padding: 18 }}>
        <h2 className="h3">Size</h2>
        <div className="grid-2">
          {box(['sizeAdjustment', 'light'], p.sizeAdjustment.light, 'Light (vs Regular)', `e.g. −7 → Light from AED ${Math.min(...regular) + (Number(p.sizeAdjustment.light) || 0)}`)}
          {box(['sizeAdjustment', 'large'], p.sizeAdjustment.large, 'Large (vs Regular)', `e.g. +11 → Large from AED ${Math.min(...regular) + (Number(p.sizeAdjustment.large) || 0)}`)}
        </div>
      </div>
      <div className="card stack gap-12" style={{ padding: 18 }}>
        <h2 className="h3">Add-ons (AED each)</h2>
        <span className="xs">Each bread has its own price, multiplied by the quantity ordered (MB-BOX-001 §8).</span>
        <table className="ops-table">
          <thead><tr><th>Bread</th><th>Half loaf</th><th>Whole loaf</th></tr></thead>
          <tbody>{Object.keys(p.addons.bread).map(id => (
            <tr key={id}>
              <td>{data.breads?.find(b => b.id === id)?.name || id}{data.breads?.find(b => b.id === id)?.sample ? <small> (sample)</small> : null}</td>
              {['half', 'whole'].map(u => <td key={u}><input className="input" style={{ minHeight: 40, maxWidth: 110 }} inputMode="decimal" aria-label={`${data.breads?.find(b => b.id === id)?.name || id} ${u} loaf`} value={p.addons.bread[id][u]} onChange={e => num(['addons', 'bread', id, u], e.target.value)} /></td>)}
            </tr>
          ))}</tbody>
        </table>
        <div className="grid-2">
          {Object.keys(p.addons.pastry).map(k => <Fragment key={k}>{box(['addons', 'pastry', k], p.addons.pastry[k], k)}</Fragment>)}
        </div>
      </div>
      {p.delivery && (
        <div className="card stack gap-12" style={{ padding: 18 }}>
          <h2 className="h3">Delivery fee (AED incl. VAT)</h2>
          <span className="xs">Per delivery day, personal and business, door or reception. Free when the day’s food subtotal (with extras, before discounts) is above the threshold. Shown as its own line on receipts and invoices; never part of the bakery’s share and never discounted. The homepage, checkout and legal pages show these numbers. Set the fee to 0 for free delivery.</span>
          <div className="grid-2">
            {box(['delivery', 'fee'], p.delivery.fee, 'Fee per delivery day')}
            {box(['delivery', 'freeOver'], p.delivery.freeOver, 'Free delivery above (food per day)')}
          </div>
          <span className="xs">Customers see: “Only AED {p.delivery.fee} for delivery. Free delivery on daily orders over AED {p.delivery.freeOver}.”</span>
        </div>
      )}
      <p className="xs" style={{ margin: 0 }}>Discounts (first order, multi-day, business volume) and promo codes are in Admin → Discounts.</p>
      <label className="card row" style={{ gap: 10, justifyContent: 'flex-start', padding: 18 }}>
        <input type="checkbox" checked={p.indicative} onChange={e => setP(x => ({ ...x, indicative: e.target.checked }))} />
        <span><b>Prices are indicative</b><br /><span className="xs">While on, customers see “Prices are indicative during our pilot”. Turn off once the client has approved the final prices.</span></span>
      </label>
      <div className="row" style={{ gap: 12, justifyContent: 'flex-start' }}>
        <button type="button" className="btn" style={{ width: 'auto', padding: '0 28px' }} disabled={busy} onClick={save}>Save prices</button>
        <button type="button" className="btn-text" disabled={busy} onClick={() => window.confirm('Reset all prices, sizes, add-ons and the delivery fee to the defaults? Your saved prices are replaced.') && act('POST', '/admin/pricing/reset')}>Reset to defaults</button>
      </div>
      <span className="xs">New prices apply to new orders and edits right away. Orders already paid keep their price.</span>
      {data.history.length > 0 && <details><summary className="xs" style={{ cursor: 'pointer' }}>Change history</summary>{data.history.map((h, i) => <div key={i} className="xs">{h.at}, levels {Object.values(h.pricing.priceLevels).join('/')}, Light {h.pricing.sizeAdjustment.light}, Large +{h.pricing.sizeAdjustment.large}</div>)}</details>}
    </section>
  );
}
/* ---------- Company & support details ---------- */
export function Company({ data, act, busy, call }) {
  const [v, setV] = useState(() => structuredClone(data));
  const [lib, setLib] = useState(null);
  const [cap, setCap] = useState(null);
  const [cost, setCost] = useState('0');
  const [areas, setAreas] = useState(null);
  useEffect(() => { call('GET', '/admin/areas').then(d => setAreas(d.areas)).catch(() => {}); }, [call]);
  /* Client feedback PRD-004: gluten-free stays off until an approved gluten-free partner bakery and verified items exist. */
  const [gf, setGf] = useState(null);
  useEffect(() => { call('GET', '/admin/gluten-free').then(d => setGf(d.available)).catch(() => {}); }, [call]);
  useEffect(() => { call('GET', '/admin/library').then(setLib).catch(() => {}); call('GET', '/admin/delivery').then(d => { setCap(d.capacity); setCost(String(d.costPerDelivery)); }).catch(() => {}); }, [call]);
  const set = (group, k) => e => setV(x => ({ ...x, [group]: { ...x[group], [k]: e.target.value } }));
  return (
    <section className="card stack gap-12" style={{ padding: 18 }}>
      <h2 className="h3">On receipts, invoices and the legal pages</h2>
      <div className="grid-2">
        <Field label="Legal company name"><input className="input" value={v.company.name} onChange={set('company', 'name')} /></Field>
        <Field label="TRN (15 digits)"><input className="input" inputMode="numeric" value={v.company.trn} onChange={set('company', 'trn')} /></Field>
      </div>
      <Field label="Registered address"><input className="input" value={v.company.address} onChange={set('company', 'address')} /></Field>
      <h2 className="h3">Customer support (shown in Help)</h2>
      <div className="grid-2">
        <Field label="Email"><input className="input" value={v.support.email} onChange={set('support', 'email')} /></Field>
        <Field label="Phone"><input className="input" value={v.support.phone} onChange={set('support', 'phone')} /></Field>
        <Field label="WhatsApp number"><input className="input" inputMode="tel" value={v.support.whatsapp} onChange={set('support', 'whatsapp')} /></Field>
        <Field label="Hours"><input className="input" value={v.support.hours} onChange={set('support', 'hours')} /></Field>
      </div>
      <button type="button" className="btn" style={{ width: 'auto', padding: '0 28px', alignSelf: 'flex-start' }} disabled={busy} onClick={() => act('PUT', '/admin/company', v)}>Save details</button>
      {areas && <>
        <h2 className="h3">Service areas</h2>
        <span className="xs">Morning Box launches area by area (MB-PRD-001 §3). Customers can only choose areas that are on. Before opening a new area, add each partner bakery’s distance to it (Bakeries → Edit); otherwise its DIFC distance is used.</span>
        <div className="stack gap-8">{areas.map(a => (
          <label key={a.id} className="row xs" style={{ gap: 8, justifyContent: 'flex-start' }}>
            <input type="checkbox" checked={a.active} onChange={e => setAreas(list => list.map(x => (x.id === a.id ? { ...x, active: e.target.checked } : x)))} />
            <b>{a.label}</b>
          </label>
        ))}</div>
        <button type="button" className="btn-secondary" style={{ width: 'auto', alignSelf: 'flex-start' }} disabled={busy || !areas.some(a => a.active)}
          onClick={() => act('PUT', '/admin/areas', { active: areas.filter(a => a.active).map(a => a.id) })}>Save service areas</button>
      </>}
      {gf !== null && <>
        <h2 className="h3">Gluten-free breakfasts</h2>
        <span className="xs">While this is off, customers who choose Gluten-Free (personal and business) are asked to deselect it and can’t order. Switch it on only once an approved gluten-free partner bakery and verified menu items are in place.</span>
        <label className="row xs" style={{ gap: 8, justifyContent: 'flex-start' }}>
          <input type="checkbox" checked={gf} onChange={e => setGf(e.target.checked)} /><b>Gluten-free breakfasts are available</b>
        </label>
        <button type="button" className="btn-secondary" style={{ width: 'auto', alignSelf: 'flex-start' }} disabled={busy}
          onClick={() => act('PUT', '/admin/gluten-free', { available: gf })}>Save gluten-free setting</button>
      </>}
      {cap && <>
        <h2 className="h3">Delivery capacity per window (boxes)</h2>
        <span className="xs">How many boxes the bakeries can deliver in each window. When a window is full it can’t be chosen (MB-DLV-001 §8).</span>
        <div className="grid-2">{[['w1', '7:30 – 8:30 AM'], ['w2', '8:30 – 9:30 AM'], ['w3', '9:30 – 10:30 AM']].map(([w, label]) => (
          <Field key={w} label={label}><input className="input" inputMode="numeric" value={cap[w]} onChange={e => setCap(c => ({ ...c, [w]: e.target.value }))} /></Field>
        ))}
          <Field label="Delivery cost per delivery (AED, for the margin report)"><input className="input" inputMode="decimal" value={cost} onChange={e => setCost(e.target.value)} /></Field></div>
        <button type="button" className="btn-secondary" style={{ ...small, alignSelf: 'flex-start' }} disabled={busy} onClick={() => act('PUT', '/admin/delivery', { capacity: Object.fromEntries(Object.entries(cap).map(([k, v]) => [k, Number(v)])), costPerDelivery: Number(cost) })}>Save delivery settings</button>
      </>}
      {lib && <>
        <h2 className="h3">Menu: SAMPLE items</h2>
        <span className="xs">These test items have no approved ingredient &amp; allergen record yet (MB-PRO-001 §15.1): {lib.items.join(', ')}. Without them, some vegan and gluten-free profiles get no match.</span>
        <label className="row" style={{ gap: 10, justifyContent: 'flex-start' }}>
          <input type="checkbox" checked={lib.samples} disabled={busy} onChange={e => { const samples = e.target.checked; act('PUT', '/admin/library', { samples }).then(ok => ok && setLib(l => ({ ...l, samples }))); }} />
          Offer SAMPLE items to customers (keep off in production until the client approves them)
        </label>
      </>}
    </section>
  );
}
