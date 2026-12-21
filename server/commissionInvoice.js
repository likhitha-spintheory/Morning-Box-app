/* ============================================================
   Commission invoices: Studio Nest L.L.C-FZ (Morning Box) to each partner bakery
   Bakery Partner Agreement §7.4 ("Morning Box shall issue its own commission invoice to the Provider"),
   §8.1 (15% commission on food value excluding VAT, net of food refunds) and §8.2 (VAT on commission
   separately identified where legally applicable).
   - One invoice per weekly settlement statement, issued with the statement in the same database transaction,
     so the amounts always match the statement exactly.
   - Lines: the commission on that week's delivered mornings, less the commission returned on food refunds the
     bakery bore that week. If the refunds outweigh the commission the document is a credit note instead.
   - "Tax Invoice" with VAT 5% only when Studio Nest's TRN is set (MB_TRN or Admin → Company); otherwise a
     commission invoice without VAT.
   - Paid by deduction: the commission is kept back from the weekly transfer, so nothing is due.
   - Stored as a structured snapshot (seller, buyer, lines, VAT, totals) when issued: later edits to the bakery
     or the company never change it, and the same data can be sent to an accredited UAE e-invoicing provider.
   - Numbers: one running sequence for Studio Nest, SN-COM-00001; credit notes SN-COM-CN-00002.
   ============================================================ */
import { db, json, parse } from './db.js';
import { SUPPLIER, VAT_RATE } from './company.js';
import { ApiError } from './rules.js';
import { dubaiTodayIso } from '../src/domain/standards.js';

db.exec(`CREATE TABLE IF NOT EXISTS commission_invoices (
  no TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  type TEXT NOT NULL,
  settlement_id INTEGER NOT NULL UNIQUE,
  bakery_id INTEGER NOT NULL,
  ref_no TEXT,
  issue_date TEXT NOT NULL,
  total REAL NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);

const r2 = n => Math.round(Number(n) * 100) / 100;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => r2(n).toFixed(2);
const ukDate = iso => { const [y, m, d] = String(iso).slice(0, 10).split('-'); return `${d}/${m}/${y}`; };
const ltr = s => `<span dir="ltr">${s}</span>`;
/* Arabic text with dates and amounts kept left to right inside it. */
const arText = s => `<div class="ar" dir="rtl">${esc(s).replace(/([A-Za-z0-9](?:[A-Za-z0-9/.,-]*[A-Za-z0-9])?)/g, '<bdi dir="ltr">$1</bdi>')}</div>`;
/* A sentence in Arabic first, then English, each on its own line. */
const both = (en, ar) => `${arText(ar)}<div class="en">${esc(en)}</div>`;
export const statementNo = id => `MB-ST-${String(id).padStart(5, '0')}`;

function nextNumber(type) {
  const seq = (db.prepare('SELECT MAX(seq) AS m FROM commission_invoices').get()?.m || 0) + 1;
  return { seq, no: `SN-COM-${type === 'credit' ? 'CN-' : ''}${String(seq).padStart(5, '0')}` };
}

/**
 * Issues the commission invoice (or credit note) for one settlement statement. Idempotent: at most one per
 * statement. Returns the row, or null when the statement has no commission (e.g. only a carried balance).
 * Call it after the statement's totals are written (buildSettlement does, inside its transaction).
 */
export function issueCommissionInvoice(settlementId) {
  const existing = db.prepare('SELECT * FROM commission_invoices WHERE settlement_id = ?').get(settlementId);
  if (existing) return existing;
  const s = db.prepare('SELECT * FROM settlements WHERE id = ?').get(settlementId);
  if (!s) return null;
  const lines = db.prepare('SELECT * FROM settlement_lines WHERE settlement_id = ?').all(s.id);
  const sales = lines.filter(l => l.kind === 'sale'), refunds = lines.filter(l => l.kind === 'refund' && (l.commission || l.commission_vat));
  const sum = (arr, k) => r2(arr.reduce((a, l) => a + (l[k] || 0), 0));
  const taxable = r2(s.commission), vat = r2(s.commission_vat), total = r2(taxable + vat);
  if (total === 0 && taxable === 0) return null;

  const b = db.prepare('SELECT * FROM bakeries WHERE id = ?').get(s.bakery_id);
  const vatApplies = !!SUPPLIER.trn;
  const rate = vatApplies ? VAT_RATE : 0;
  /* The agreed rate as on the statement: from the bakery's payout percentage (per-line rounding would show 14.99%). */
  const foodExVat = r2(s.food_sales - s.vat);
  const pct = s.food_sales > 0 ? r2((1 - (b.payout_pct ?? 85) / 100) * (s.vat > 0 ? 1 + VAT_RATE : 1) * 100) : null;
  const period = `${ukDate(s.period_start)} to ${ukDate(s.period_end)}`;
  const items = [];
  if (sales.length) {
    items.push({
      code: 'commission',
      description: `Morning Box platform commission on delivered food orders, ${period}: ${sales.length} delivered morning${sales.length === 1 ? '' : 's'}, food value excluding VAT AED ${money(foodExVat)}${pct != null ? `, at ${pct.toFixed(2)}%` : ''}`,
      descriptionAr: `عمولة منصة مورنينغ بوكس على طلبات الطعام المسلّمة من ${ukDate(s.period_start)} إلى ${ukDate(s.period_end)}، عدد الطلبات الصباحية المسلّمة ${sales.length}، قيمة الطعام دون ضريبة القيمة المضافة ${money(foodExVat)} درهم`,
      taxable: sum(sales, 'commission'), vatRate: rate, vat: sum(sales, 'commission_vat')
    });
  }
  if (refunds.length) {
    items.push({
      code: 'refund_commission',
      description: `Less: commission returned on food refunds borne by the bakery (${refunds.length} refund${refunds.length === 1 ? '' : 's'}, Agreement §8.1)`,
      descriptionAr: `ناقص: العمولة المستردة على مبالغ الطعام المستردة التي يتحملها المخبز (${refunds.length})`,
      taxable: sum(refunds, 'commission'), vatRate: rate, vat: sum(refunds, 'commission_vat')
    });
  }
  /* A credit note shows the same lines with the sign turned, so its total is the positive amount credited. */
  const credit = total < 0;
  const sign = credit ? -1 : 1;
  for (const it of items) { it.taxable = r2(it.taxable * sign); it.vat = r2(it.vat * sign); it.total = r2(it.taxable + it.vat); }
  const refNo = credit ? db.prepare("SELECT no FROM commission_invoices WHERE bakery_id = ? AND type = 'invoice' ORDER BY seq DESC LIMIT 1").get(b.id)?.no || null : null;
  const { no, seq } = nextNumber(credit ? 'credit' : 'invoice');
  const data = {
    no, type: credit ? 'credit' : 'invoice', refNo, currency: 'AED', issueDate: dubaiTodayIso(),
    supplyPeriod: { start: s.period_start, end: s.period_end }, settlementId: s.id, settlementNo: statementNo(s.id),
    vatApplies, vatRate: rate,
    seller: { name: SUPPLIER.name, address: SUPPLIER.address, trn: SUPPLIER.trn || '', licence: SUPPLIER.licence || '', country: 'AE' },
    buyer: { bakeryId: b.id, legalName: b.legal_name || b.name, legalNameAr: b.legal_name_ar || '', address: b.legal_address || '', addressAr: b.legal_address_ar || '',
      trn: String(b.trn || '').replace(/\D/g, ''), licence: b.licence_no || '', country: 'AE' },
    lines: items,
    totals: { taxable: r2(taxable * sign), vat: r2(vat * sign), total: r2(total * sign) },
    settledBy: 'deduction'
  };
  db.prepare('INSERT INTO commission_invoices (no, seq, type, settlement_id, bakery_id, ref_no, issue_date, total, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(no, seq, data.type, s.id, b.id, refNo, data.issueDate, data.totals.total, json(data));
  return db.prepare('SELECT * FROM commission_invoices WHERE no = ?').get(no);
}

export const commissionInvoiceOf = settlementId => db.prepare('SELECT * FROM commission_invoices WHERE settlement_id = ?').get(Number(settlementId)) || null;
export const commissionInvoiceData = row => parse(row.data);

/** The printable invoice, from the stored snapshot. `bakeryId` limits it to that bakery's own invoices. */
export function commissionInvoiceHtml(settlementId, { bakeryId = null } = {}) {
  const row = commissionInvoiceOf(settlementId);
  if (!row || (bakeryId && row.bakery_id !== bakeryId)) throw new ApiError(404, 'not_found', 'Commission invoice not found.');
  const d = commissionInvoiceData(row);
  const credit = d.type === 'credit';
  const [title, titleAr] = credit
    ? (d.vatApplies ? ['Tax Credit Note', 'إشعار دائن ضريبي'] : ['Credit Note', 'إشعار دائن'])
    : (d.vatApplies ? ['Tax Invoice', 'فاتورة ضريبية'] : ['Commission Invoice', 'فاتورة عمولة']);
  const label = (en, ar) => `<span class="ar">${ar}</span> <span class="en">${en}</span>`;
  const party = (p, ar) => [
    `<b>${esc(p.name || p.legalName)}</b>`, ar && p.legalNameAr ? `<span class="ar">${esc(p.legalNameAr)}</span>` : '',
    esc(p.address), ar && p.addressAr ? `<span class="ar">${esc(p.addressAr)}</span>` : '',
    p.trn ? `${label('TRN', 'رقم التسجيل الضريبي')}: ${ltr(esc(p.trn))}` : '',
    p.licence ? `${label('Licence no.', 'رقم الرخصة')}: ${ltr(esc(p.licence))}` : ''
  ].filter(Boolean).join('<br>');
  const vatCols = d.vatApplies;
  const rows = d.lines.map(l => `<tr><td>${arText(l.descriptionAr)}<div class="en">${esc(l.description)}</div></td><td class="n">${money(l.taxable)}</td>${vatCols ? `<td class="n">${(l.vatRate * 100).toFixed(0)}%</td><td class="n">${money(l.vat)}</td>` : ''}<td class="n">${money(l.total)}</td></tr>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} ${esc(d.no)}</title>
<style>body{font:14px/1.5 -apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#111;max-width:860px;margin:24px auto;padding:0 16px}h1{font-size:22px;margin:0}.ar{font-family:Tahoma,Arial,sans-serif;direction:rtl;unicode-bidi:isolate}.en{color:#444}.top{display:flex;justify-content:space-between;gap:16px;flex-wrap:wrap;border-bottom:2px solid #111;padding-bottom:10px}.parties{display:grid;grid-template-columns:1fr 1fr;gap:20px;margin:16px 0}@media(max-width:600px){.parties{grid-template-columns:1fr}}.box{border:1px solid #ccc;padding:10px}.box h3{margin:0 0 6px;font-size:13px;text-transform:uppercase}table{width:100%;border-collapse:collapse;margin:12px 0}th,td{border-bottom:1px solid #ddd;padding:7px 4px;text-align:left;vertical-align:top}th{font-size:12px}.n{text-align:right;white-space:nowrap}th.n{white-space:normal}.tot td{border:0;padding:3px 4px}.big td{font-weight:700;font-size:16px;border-top:2px solid #111}.muted{color:#555;font-size:12px}@media print{button{display:none}}</style></head><body>
<button onclick="window.print()" style="float:right">Print</button>
<div class="top"><div><h1>${esc(title)}</h1><div class="ar" style="font-size:18px">${titleAr}</div></div>
<div>${label(credit ? 'Credit note no.' : 'Invoice no.', credit ? 'رقم الإشعار' : 'رقم الفاتورة')}: <b>${ltr(esc(d.no))}</b><br>
${d.refNo ? `${label('Original invoice', 'الفاتورة الأصلية')}: ${ltr(esc(d.refNo))}<br>` : ''}
${label('Issue date', 'تاريخ الإصدار')}: ${ltr(esc(ukDate(d.issueDate)))}<br>
${label('Supply period', 'فترة التوريد')}: ${ltr(`${esc(ukDate(d.supplyPeriod.start))} – ${esc(ukDate(d.supplyPeriod.end))}`)}<br>
${label('Settlement statement', 'كشف التسوية')}: ${ltr(esc(d.settlementNo))}</div></div>
<div class="parties">
<div class="box"><h3>${label('Supplier', 'المورد')}</h3>${party(d.seller, false)}<br><span class="muted">Operator of the Morning Box platform</span></div>
<div class="box"><h3>${label('Recipient', 'المستلم')}</h3>${party(d.buyer, true)}</div>
</div>
<table><tr><th style="width:46%">${label('Description', 'الوصف')}</th><th class="n">${label(d.vatApplies ? 'Taxable amount AED' : 'Amount AED', d.vatApplies ? 'المبلغ الخاضع للضريبة' : 'المبلغ')}</th>${vatCols ? `<th class="n">${label('VAT rate', 'نسبة الضريبة')}</th><th class="n">${label('VAT AED', 'ضريبة القيمة المضافة')}</th>` : ''}<th class="n">${label('Total AED', 'الإجمالي')}</th></tr>
${rows}</table>
<table class="tot">
${d.vatApplies ? `<tr><td>${label('Total excluding VAT', 'الإجمالي دون الضريبة')}</td><td class="n">AED ${money(d.totals.taxable)}</td></tr><tr><td>${label('VAT 5%', 'ضريبة القيمة المضافة 5%')}</td><td class="n">AED ${money(d.totals.vat)}</td></tr>` : ''}
<tr class="big"><td>${label(credit ? 'Total credited' : 'Total', credit ? 'إجمالي المبلغ الدائن' : 'الإجمالي')}</td><td class="n">AED ${money(d.totals.total)}</td></tr></table>
<p>${credit
    ? both(`Applied in settlement statement ${d.settlementNo}. Nothing to pay.`, `طُبّق في كشف التسوية ${d.settlementNo}. لا يوجد مبلغ مستحق.`)
    : both(`Settled by deduction from settlement statement ${d.settlementNo}. Nothing to pay.`, `تمت التسوية بالخصم من كشف التسوية ${d.settlementNo}. لا يوجد مبلغ مستحق.`)}</p>
${d.vatApplies ? '' : `<p class="muted">${both('No VAT is charged on this invoice.', 'لا تُفرض ضريبة القيمة المضافة على هذه الفاتورة.')}</p>`}
<p class="muted">Commission under the Morning Box Bakery Partner Agreement §8.1: on completed food orders, calculated on the food value excluding VAT and delivery charges, net of food refunds.</p>
</body></html>`;
}
