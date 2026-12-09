/* The partner bakery's invoice to the customer (client, 9 Dec 2026; reference: Morning_Box_Lavu_Invoice_Monochrome.pdf).
     Seller            the partner bakery that prepared the breakfast (legal name, address, TRN)
     Ordering platform Morning Box, operated by Studio Nest L.L.C-FZ (it invoices the bakery separately for its commission)
   One invoice per bakery per delivery day. The bakery is chosen by delivery area before payment and shown as "Sold by"
   at checkout (seller_fixed); its invoices are issued and emailed right after payment, in one email per order.
   Orders placed before that change get theirs once the bakery is final at the 9:00 PM cutoff.
   Arabic and English. "Tax Invoice" with VAT lines and the TRN only when the bakery has a TRN; otherwise "Invoice"
   without VAT. The delivery fee is never part of the bakery's sale: it stays on the Morning Box payment receipt.
   Each invoice is stored as a snapshot when issued, so later edits to the bakery or the order never change it.
   Credit notes: a cancelled morning, a changed morning (or one whose multi-day discount changed) and a refund each get
   a credit note from the same bakery against the original invoice; a changed morning then gets a new invoice. */
import { Router } from 'express';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, json, parse } from './db.js';
import { SUPPLIER, VAT_RATE } from './company.js';
import { isFinal } from './allocation.js';
import { requireUser } from './auth.js';
import { sendMail, mailConfigured } from './mail.js';
import { boxName, boxNameAr, sizeLabel } from '../src/domain/app.js';
import { dubaiTodayIso } from '../src/domain/standards.js';

db.exec(`CREATE TABLE IF NOT EXISTS seller_invoices (
  no TEXT PRIMARY KEY,
  bakery_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  order_id TEXT NOT NULL,
  day_date TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  issued_at TEXT NOT NULL DEFAULT (datetime('now')),
  data TEXT NOT NULL,
  emailed_at TEXT,
  email_tries INTEGER NOT NULL DEFAULT 0,
  type TEXT NOT NULL DEFAULT 'invoice',
  ref_no TEXT,
  total REAL NOT NULL DEFAULT 0,
  voided INTEGER NOT NULL DEFAULT 0,
  UNIQUE(bakery_id, seq)
)`);
/* One live invoice per bakery per morning; a credited (voided) one may be followed by a new one. */
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS seller_invoices_live ON seller_invoices (kind, order_id, day_date, bakery_id) WHERE type = 'invoice' AND voided = 0");

/* Small black-and-white Morning Box logo in the invoice header (client, 9 Dec 2026). The page embeds it, so a
   downloaded invoice or PDF shows it offline; emails link to it on the site (most mail apps block embedded images). */
const LOGO_FILE = 'assets/morningbox-invoice-logo.png';
let logoData = '';
try { logoData = `data:image/png;base64,${readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', LOGO_FILE)).toString('base64')}`; } catch { /* no logo file: text only */ }
const siteBase = () => (process.env.APP_URL || '').split(',')[0].trim().replace(/\/+$/, '');
const logoSrc = page => (page || !siteBase() ? logoData : `${siteBase()}/${LOGO_FILE}`);

const r2 = n => Math.round(n * 100) / 100;
const money = n => `AED ${r2(n).toFixed(2)}`;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ukDate = iso => { const [y, m, d] = String(iso).slice(0, 10).split('-'); return `${d}/${m}/${y}`; };
const SIZE_AR = { light: 'خفيف', regular: 'عادي', large: 'كبير', standard: 'قياسي' };
const PAID = "o.payment_status NOT LIKE '%failed%' AND o.payment_status NOT LIKE '%refunded%'";

function seller(bakeryId) {
  const b = db.prepare('SELECT id, name, name_ar, legal_name, legal_name_ar, legal_address, legal_address_ar, trn FROM bakeries WHERE id = ?').get(bakeryId);
  if (!b) return null;
  return { id: b.id, name: b.name, nameAr: b.name_ar || '', legalName: b.legal_name || b.name, legalNameAr: b.legal_name_ar || '', address: b.legal_address || '',
    addressAr: b.legal_address_ar || '', trn: String(b.trn || '').replace(/\D/g, '') };
}

/* Number: the bakery's own running sequence, e.g. LAVU-B3-00001; credit notes LAVU-B3-CN-00002. */
function nextNumber(s, type = 'invoice') {
  const seq = (db.prepare('SELECT MAX(seq) AS m FROM seller_invoices WHERE bakery_id = ?').get(s.id)?.m || 0) + 1;
  const abbr = (s.name.normalize('NFKD').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 4)) || 'BKY';
  return { seq, no: `${abbr}-B${s.id}-${type === 'credit' ? 'CN-' : ''}${String(seq).padStart(5, '0')}` };
}

/** Amounts on the invoice: prices in the app include VAT; with no TRN there is no VAT at all. */
function totals(lines, discount, vatApplies) {
  const gross = r2(lines.reduce((t, l) => t + l.amount, 0));
  const total = r2(gross - discount);
  if (!vatApplies) return { gross, discount: r2(discount), total, vat: 0, excl: total, lines };
  const ex = n => r2(n / (1 + VAT_RATE));
  const excl = ex(total);
  return {
    gross: ex(gross), discount: r2(ex(gross) - excl), total, vat: r2(total - excl), excl,
    lines: lines.map(l => ({ ...l, unit: ex(l.unit), amount: ex(l.amount) }))
  };
}

function snapshot({ s, orderId, date, billedTo, lines, discount }) {
  const vatApplies = !!s.trn;
  return { seller: s, orderId, supplyDate: date, issueDate: dubaiTodayIso(), billedTo, vatApplies, vatRate: VAT_RATE, ...totals(lines, discount, vatApplies),
    platform: { name: 'Morning Box', operator: SUPPLIER.name } };
}

/* Personal day: one box from one bakery. Food price = day price without the delivery fee (after discounts). */
function personalInvoices(date, final, orderId) {
  const rows = db.prepare(`SELECT d.*, o.user_id, COALESCE(NULLIF(o.email, ''), u.email, u.login_email) AS email, u.first_name FROM order_days d JOIN orders o ON o.id = d.order_id
    LEFT JOIN users u ON u.id = o.user_id WHERE d.date = ? AND d.cancelled = 0 AND d.bakery_id IS NOT NULL AND ${PAID}
    AND (d.seller_fixed = 1 OR ? = 1) AND (? IS NULL OR d.order_id = ?)`).all(date, final ? 1 : 0, orderId, orderId);
  return rows.map(d => {
    const s = seller(d.bakery_id); if (!s) return null;
    const cfg = parse(d.cfg) || {};
    const food = r2(d.price - (d.delivery_fee || 0));
    const gross = r2(d.gross ?? food);
    const size = cfg.size || 'regular';
    const lines = [{ desc: `Personalized Breakfast Box: ${boxName(cfg)}, ${sizeLabel(size)}${cfg.addons?.length ? ', with extras' : ''}`, descAr: `${boxNameAr(cfg)}، الحجم ${SIZE_AR[size] || ''}${cfg.addons?.length ? '، مع إضافات' : ''}`, qty: 1, unit: gross, amount: gross }];
    return { kind: 'personal', userId: d.user_id, email: d.email, bakeryId: s.id, orderId: d.order_id, date,
      data: snapshot({ s, orderId: d.order_id, date, billedTo: { name: d.first_name || '', email: d.email || '' }, lines, discount: r2(gross - food) }) };
  }).filter(Boolean);
}

/* Business day: the boxes may be split between bakeries; each bakery invoices its share of the day. */
function businessInvoices(date, final, orderId) {
  const rows = db.prepare(`SELECT d.*, o.user_id, o.email, o.company, o.invoice FROM business_days d JOIN business_orders o ON o.id = d.order_id
    WHERE d.date = ? AND d.cancelled = 0 AND d.allocation IS NOT NULL AND ${PAID}
    AND (d.seller_fixed = 1 OR ? = 1) AND (? IS NULL OR d.order_id = ?)`).all(date, final ? 1 : 0, orderId, orderId);
  return rows.flatMap(d => {
    const parts = (parse(d.allocation) || []).filter(p => p.boxes > 0);
    const boxes = parts.reduce((t, p) => t + p.boxes, 0);
    if (!boxes) return [];
    const inv = parse(d.invoice) || {};
    const food = r2(d.total - (d.delivery_fee || 0));
    const gross = r2(d.gross ?? food);
    const billedTo = { name: inv.billingName || d.company || '', company: inv.orderType === 'family' ? '' : d.company || '', email: d.email || '', address: inv.address || '', trn: inv.trn || '', po: inv.po || '' };
    let grossLeft = gross, foodLeft = food;
    return parts.map((p, i) => {
      const s = seller(p.bakeryId); if (!s) return null;
      const last = i === parts.length - 1;
      const g = last ? r2(grossLeft) : r2(gross * p.boxes / boxes); grossLeft -= g;
      const f = last ? r2(foodLeft) : r2(food * p.boxes / boxes); foodLeft -= f;
      const lines = [{ desc: `Breakfast boxes (${inv.orderType === 'family' ? 'group' : 'business'} order)`, descAr: inv.orderType === 'family' ? 'علب فطور (طلب جماعي)' : 'علب فطور (طلب شركات)', qty: p.boxes, unit: r2(g / p.boxes), amount: g }];
      return { kind: 'business', userId: d.user_id, email: d.email, bakeryId: s.id, orderId: d.order_id, date,
        data: snapshot({ s, orderId: d.order_id, date, billedTo, lines, discount: r2(g - f) }) };
    }).filter(Boolean);
  });
}

/** Issue the invoices due: every day with its seller chosen at checkout, and older orders once the bakery is final.
    From today on; one order only when `orderId` is given. Safe to run repeatedly. */
export function issueSellerInvoices(now = new Date(), orderId = null) {
  const today = dubaiTodayIso(now);
  const dates = db.prepare(`SELECT date FROM order_days WHERE date >= ? AND cancelled = 0 AND bakery_id IS NOT NULL
    UNION SELECT date FROM business_days WHERE date >= ? AND cancelled = 0 AND allocation IS NOT NULL`).all(today, today).map(r => r.date);
  const exists = db.prepare("SELECT 1 FROM seller_invoices WHERE type = 'invoice' AND voided = 0 AND kind = ? AND order_id = ? AND day_date = ? AND bakery_id = ?");
  const insert = db.prepare('INSERT INTO seller_invoices (no, bakery_id, seq, kind, order_id, day_date, user_id, data, total) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  let issued = 0;
  for (const date of dates) {
    const final = isFinal(date);
    for (const inv of [...personalInvoices(date, final, orderId), ...businessInvoices(date, final, orderId)]) {
      if (exists.get(inv.kind, inv.orderId, inv.date, inv.bakeryId)) continue;
      const { no, seq } = nextNumber(inv.data.seller);
      insert.run(no, inv.bakeryId, seq, inv.kind, inv.orderId, inv.date, inv.userId, json({ ...inv.data, no }), inv.data.total);
      issued++;
    }
  }
  return issued;
}

/* ---------- Credit notes ---------- */
const creditedOf = no => db.prepare("SELECT COALESCE(SUM(total), 0) AS n FROM seller_invoices WHERE type = 'credit' AND ref_no = ?").get(no).n;
const REASON_AR = { 'Morning cancelled': 'إلغاء الطلب لهذا اليوم', 'Order changed, replaced by a new invoice': 'تعديل الطلب، استبدلت بفاتورة جديدة' };
const reasonAr = reason => REASON_AR[reason] || 'استرداد';

/** A credit note against one invoice row, for `amount` (VAT-inclusive, capped at what is not credited yet). */
function creditNote(row, amount, reason, { voids = false } = {}) {
  const inv = parse(row.data);
  const value = r2(Math.min(amount, inv.total - creditedOf(row.no)));
  if (voids) db.prepare('UPDATE seller_invoices SET voided = 1 WHERE no = ?').run(row.no);
  if (value <= 0) return null;
  const { no, seq } = nextNumber(inv.seller, 'credit');
  const lines = [{ desc: reason, descAr: reasonAr(reason), qty: 1, unit: value, amount: value }];
  const data = { ...inv, ...totals(lines, 0, inv.vatApplies), no, type: 'credit', refNo: row.no, reason, issueDate: dubaiTodayIso() };
  db.prepare('INSERT INTO seller_invoices (no, bakery_id, seq, kind, order_id, day_date, user_id, data, total, type, ref_no) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(no, row.bakery_id, seq, row.kind, row.order_id, row.day_date, row.user_id, json(data), value, 'credit', row.no);
  return no;
}

/** After a paid order changes (a morning cancelled or edited, or its discount re-calculated): each live invoice that no
    longer matches the morning is credited in full and, if the morning still goes ahead, a new invoice is issued. */
export function syncOrderInvoices(kind, orderId) {
  try {
    const live = db.prepare("SELECT * FROM seller_invoices WHERE type = 'invoice' AND voided = 0 AND kind = ? AND order_id = ?").all(kind, orderId);
    const build = kind === 'personal' ? personalInvoices : businessInvoices;
    const now = new Map();
    for (const date of new Set(live.map(r => r.day_date))) for (const i of build(date, true, orderId)) now.set(`${i.date}|${i.bakeryId}`, i.data);
    const same = (a, b) => b && a.total === b.total && json(a.lines) === json(b.lines) && json(a.billedTo) === json(b.billedTo);
    for (const row of live) {
      const fresh = now.get(`${row.day_date}|${row.bakery_id}`);
      if (same(parse(row.data), fresh)) continue;
      creditNote(row, Infinity, fresh ? 'Order changed, replaced by a new invoice' : 'Morning cancelled', { voids: true });
    }
  } catch (e) { console.error('[invoices] credit', e); }
  issueAndEmailOrder(kind, orderId);
}

/** A refund for one morning (service recovery): a credit note from the bakery for that amount. */
export function creditRefund(kind, dayId, amount, reason) {
  try {
    const d = db.prepare(`SELECT order_id, date FROM ${kind === 'personal' ? 'order_days' : 'business_days'} WHERE id = ?`).get(dayId);
    if (!d) return;
    const rows = db.prepare("SELECT * FROM seller_invoices WHERE type = 'invoice' AND kind = ? AND order_id = ? AND day_date = ? ORDER BY voided, no").all(kind, d.order_id, d.date);
    let left = amount;
    for (const row of rows) {
      if (left <= 0) break;
      const no = creditNote(row, left, `Refund: ${reason}`);
      if (no) left = r2(left - db.prepare('SELECT total FROM seller_invoices WHERE no = ?').get(no).total);
    }
  } catch (e) { console.error('[invoices] refund credit', e); }
  emailSellerInvoices().catch(e => console.error('[invoices] email', e));
}

/** Email issued invoices that haven't gone out yet: one email per order with all its invoices (a few tries,
    then they stay available in the app). */
export async function emailSellerInvoices() {
  if (!mailConfigured()) return 0;
  const due = db.prepare('SELECT * FROM seller_invoices WHERE emailed_at IS NULL AND email_tries < 3 ORDER BY order_id, day_date, no LIMIT 100').all();
  const groups = new Map();
  for (const row of due) { const k = `${row.kind}:${row.order_id}`; (groups.get(k) || groups.set(k, []).get(k)).push(row); }
  let sent = 0;
  for (const rows of groups.values()) {
    const invs = rows.map(r => ({ ...parse(r.data), no: r.no }));
    const mark = db.prepare('UPDATE seller_invoices SET email_tries = email_tries + 1 WHERE no = ?');
    rows.forEach(r => mark.run(r.no));
    const to = invs[0].billedTo?.email;
    if (!to) continue;
    const sellers = [...new Set(invs.map(i => i.seller.name))].join(' & ');
    const credits = invs.filter(i => i.type === 'credit').length;
    const word = credits === invs.length ? `Credit note${credits > 1 ? 's' : ''}` : credits ? 'Invoice and credit note' : `${invs.some(i => i.vatApplies) ? 'Tax invoice' : 'Invoice'}${invs.length > 1 ? 's' : ''}`;
    try {
      await sendMail({
        to,
        subject: `${word} from ${sellers} for Morning Box order ${invs[0].orderId}`,
        text: invs.map(invoiceText).join('\n\n----\n\n'),
        html: invs.map(i => invoiceHtml(i)).join('<div style="height:24px;border-bottom:2px dashed #999;margin-bottom:24px"></div>')
      });
      const done = db.prepare("UPDATE seller_invoices SET emailed_at = datetime('now') WHERE no = ?");
      rows.forEach(r => done.run(r.no));
      sent += rows.length;
    } catch { /* logged in sendMail; retried on the next run */ }
  }
  return sent;
}

/** Right after a paid order is saved: its invoices are issued and emailed (never affects the order on failure). */
export function issueAndEmailOrder(kind, orderId) {
  try { issueSellerInvoices(new Date(), orderId); } catch (e) { console.error('[invoices]', e); }
  emailSellerInvoices().catch(e => console.error('[invoices] email', e));
}

/** "Sold by" for checkout: the sellers of each day, with the Arabic name when recorded. */
export function sellersView(days) {
  return days.map(({ date, parts }) => ({ date, sellers: [...new Set((parts || []).map(p => p.bakeryId))].map(id => {
    const s = seller(id); return s && { id: s.id, name: s.name, nameAr: s.nameAr };
  }).filter(Boolean) }));
}

/** Invoice numbers for one order, by delivery date (for the order screens). */
export function invoicesOf(kind, orderId) {
  const out = {};
  for (const r of db.prepare('SELECT no, day_date, bakery_id FROM seller_invoices WHERE kind = ? AND order_id = ? ORDER BY no').all(kind, orderId)) {
    (out[r.day_date] ||= []).push(r.no);
  }
  return out;
}

const titleOf = inv => (inv.type === 'credit' ? (inv.vatApplies ? ['Tax Credit Note', 'إشعار دائن ضريبي'] : ['Credit Note', 'إشعار دائن']) : (inv.vatApplies ? ['Tax Invoice', 'فاتورة ضريبية'] : ['Invoice', 'فاتورة']));
function invoiceText(inv) {
  const t = titleOf(inv)[0];
  return [`${t} ${inv.no}`, ...(inv.refNo ? [`Original invoice: ${inv.refNo}`] : []), `Seller: ${inv.seller.legalName}${inv.seller.trn ? `, TRN ${inv.seller.trn}` : ''}`, `Order: ${inv.orderId}`, `Supply date: ${ukDate(inv.supplyDate)}`,
    ...inv.lines.map(l => `${l.desc} x${l.qty}: ${money(l.amount)}`),
    ...(inv.vatApplies ? [`Subtotal excl. VAT: ${money(inv.excl)}`, `VAT (${Math.round(inv.vatRate * 100)}%): ${money(inv.vat)}`, `Total incl. VAT: ${money(inv.total)}`] : [`Total: ${money(inv.total)}`]),
    '', `Ordered via Morning Box. Platform operator: ${inv.platform.operator}.`].join('\n');
}

/** The printable invoice (also the email body). Black and white. Arabic is the main language (right to left, larger,
    first); English is the smaller translation under each Arabic line (client, 9 Dec 2026). */
export function invoiceHtml(inv, { page = false } = {}) {
  const vat = inv.vatApplies;
  const credit = inv.type === 'credit';
  const pct = Math.round(inv.vatRate * 100);
  const s = inv.seller;
  const [enTitle, arTitle] = titleOf(inv);
  /* Arabic first, English translation below it (smaller, left to right). Numbers stay left to right. */
  const en = (t, extra = '') => `<div dir="ltr" lang="en" style="font-size:11px;color:#555;text-align:right;${extra}">${t}</div>`;
  const ltr = t => `<span dir="ltr" style="unicode-bidi:isolate">${t}</span>`;
  const label = (ar, e) => `<div style="font-size:13px;font-weight:bold">${ar}</div>${en(e, 'font-weight:normal;letter-spacing:.03em')}`;
  const cell = 'padding:7px 0;vertical-align:top';
  const kv = (ar, e, v) => `<tr><td style="${cell}"><div style="font-size:13px">${ar}</div>${en(e)}</td><td style="${cell};text-align:left;white-space:nowrap;font-size:13px">${ltr(esc(v))}</td></tr>`;
  const b = inv.billedTo || {};
  const billed = [b.company && b.company !== b.name ? `${esc(b.name)}<br>${esc(b.company)}` : esc(b.name), b.address && esc(b.address), b.email && ltr(esc(b.email)),
    b.trn && `الرقم الضريبي ${ltr(esc(b.trn))}`, b.po && `رقم أمر الشراء ${ltr(esc(b.po))}`].filter(Boolean).join('<br>');
  const th = (ar, e, align) => `<th style="padding:10px 8px;text-align:${align};vertical-align:top"><div style="font-size:13px">${ar}</div>${en(e, `text-align:${align};font-weight:normal`)}</th>`;
  const td = 'padding:12px 8px;border-bottom:1px solid #ccc;vertical-align:top';
  const lineRows = inv.lines.map(l => `<tr><td style="${td}"><div style="font-size:14px;font-weight:bold">${esc(l.descAr)}</div>${en(esc(l.desc))}</td>
    <td style="${td};text-align:center">${l.qty}</td><td style="${td};text-align:left;white-space:nowrap">${ltr(money(l.unit))}</td>
    <td style="${td};text-align:left;white-space:nowrap">${ltr(money(l.amount))}</td></tr>`).join('');
  const sum = (ar, e, v, big) => `<tr><td style="padding:6px 8px${big ? ';border-top:1px solid #000;padding-top:12px' : ''}"><div style="font-size:${big ? 16 : 14}px;${big ? 'font-weight:bold' : ''}">${ar}</div>${en(e)}</td>
    <td style="padding:6px 8px;text-align:left;white-space:nowrap;vertical-align:top${big ? ';font-size:20px;font-weight:bold;border-top:1px solid #000;padding-top:12px' : ';font-size:14px'}">${ltr(v)}</td></tr>`;
  const totalsRows = (inv.discount > 0 ? sum('خصم', 'Discount', `− ${money(inv.discount)}`) : '')
    + (vat
      ? sum('المجموع قبل الضريبة', 'Subtotal excl. VAT', money(inv.excl)) + sum(`ضريبة القيمة المضافة ${ltr(`(${pct}%)`)}`, `VAT (${pct}%)`, money(inv.vat))
        + sum(credit ? 'إجمالي المبلغ المسترد شامل الضريبة' : 'الإجمالي شامل الضريبة', credit ? 'Total credited incl. VAT' : 'Total incl. VAT', money(inv.total), true)
      : sum(credit ? 'إجمالي المبلغ المسترد' : 'الإجمالي', credit ? 'Total credited' : 'Total', money(inv.total), true));
  const body = `<div dir="rtl" lang="ar" style="font-family:Arial,Tahoma,Helvetica,sans-serif;color:#111;max-width:720px;margin:0 auto;padding:24px;background:#fff;text-align:right">
<table width="100%" style="border-collapse:collapse;border-bottom:1px solid #999"><tr>
<td style="padding-bottom:12px">${logoSrc(page) ? `<img src="${esc(logoSrc(page))}" width="96" height="48" alt="Morning Box" style="display:block;border:0;width:96px;height:auto;margin:0 0 4px auto">` : ''}<div style="font-size:13px;font-weight:bold">مورنينغ بوكس</div>${en('Morning Box')}</td>
<td style="padding-bottom:12px;text-align:left;font-size:12px;font-weight:bold">${ltr(esc(inv.no))}</td></tr></table>
<table width="100%" style="border-collapse:collapse;margin:20px 0 16px"><tr>
<td style="vertical-align:bottom"><div style="font-size:32px;font-weight:bold">${arTitle}</div><div style="font-size:13px;color:#444">نسخة العميل</div></td>
<td style="vertical-align:bottom;text-align:left"><div dir="ltr" lang="en" style="font-size:18px;color:#333">${enTitle}</div><div dir="ltr" lang="en" style="font-size:11px;color:#555">Customer copy</div></td></tr></table>
<table width="100%" style="border-collapse:collapse;border-top:1px solid #999;border-bottom:1px solid #999"><tr>
<td width="52%" style="padding:12px 0 12px 16px;vertical-align:top">
${label('البائع', 'SELLER')}
<div style="font-size:20px;font-weight:bold;margin:8px 0 2px">${esc(s.nameAr || s.name)}</div>${s.nameAr ? en(esc(s.name), 'font-size:13px;color:#333;font-weight:bold') : ''}
<div style="font-size:13px;margin-top:8px">الاسم القانوني: ${esc(s.legalNameAr || s.legalName)}</div>${en(`Legal name: ${esc(s.legalName)}`)}
${s.address || s.addressAr ? `<div style="font-size:13px;margin-top:6px">العنوان: ${esc(s.addressAr || s.address)}</div>${s.address ? en(`Address: ${esc(s.address)}`) : ''}` : ''}
${vat ? `<div style="font-size:13px;margin-top:6px">رقم التسجيل الضريبي: ${ltr(esc(s.trn))}</div>${en(`VAT TRN: ${esc(s.trn)}`)}`
    : `<div style="font-size:12px;margin-top:6px;color:#444">غير مسجل لضريبة القيمة المضافة</div>${en('Not registered for VAT')}`}
<div style="margin-top:14px">${label('العميل', 'BILLED TO')}</div>
<div style="font-size:13px;margin-top:4px">${billed || '&nbsp;'}</div></td>
<td width="48%" style="padding:12px 0;vertical-align:top">
${label('تفاصيل الطلب', 'ORDER DETAILS')}
<table width="100%" style="border-collapse:collapse;margin-top:6px">
${credit ? kv('رقم الإشعار', 'Credit note no.', inv.no) + kv('الفاتورة الأصلية', 'Original invoice', inv.refNo) : kv('رقم الفاتورة', 'Invoice no.', inv.no)}${kv('رقم الطلب', 'Order no.', inv.orderId)}${kv('تاريخ الإصدار', 'Issue date', ukDate(inv.issueDate))}${kv('تاريخ التوريد', 'Supply date', ukDate(inv.supplyDate))}
</table></td></tr></table>
<table width="100%" style="border-collapse:collapse;margin-top:20px">
<tr style="background:#eee">${th('الصنف', 'Item', 'right')}${th('الكمية', 'Qty', 'center')}${th('سعر الوحدة', 'Unit price', 'left')}${th('المبلغ', 'Amount', 'left')}</tr>
${lineRows}</table>
<table style="border-collapse:collapse;margin:16px auto 0 0;min-width:320px">${totalsRows}</table>
<div style="border-top:1px solid #999;margin-top:28px;padding-top:14px">
<div style="font-size:15px;font-weight:bold">تم الطلب عبر منصة مورنينغ بوكس</div>${en('Ordered via Morning Box', 'font-size:12px;font-weight:bold;color:#333')}
<div style="font-size:13px;margin-top:6px">مشغل المنصة: ستوديو نيست</div>${en(`Platform operator: ${esc(inv.platform.operator)}`)}
<div style="font-size:12px;color:#333;margin-top:8px">تم الدفع إلكترونياً لمشغل المنصة بصفته وكيلاً تجارياً للبائع. رسوم التوصيل، إن وجدت، مدرجة في إيصال الدفع من مورنينغ بوكس.</div>
${en('Paid online to the platform operator as commercial agent of the seller. Delivery fees, if any, are on your Morning Box payment receipt.')}
</div></div>`;
  return page ? `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(inv.no)}</title><body style="margin:0;background:#fff">${body}</body></html>` : body;
}

/* The customer opens or downloads their own invoices. */
export const sellerInvoiceRouter = Router();
sellerInvoiceRouter.get('/invoices/:no', requireUser, (req, res) => {
  const row = db.prepare('SELECT * FROM seller_invoices WHERE no = ? AND user_id = ?').get(String(req.params.no), req.userId);
  if (!row) return res.status(404).json({ error: 'not_found', message: 'Invoice not found.' });
  res.type('html').send(invoiceHtml({ ...parse(row.data), no: row.no }, { page: true }));
});
