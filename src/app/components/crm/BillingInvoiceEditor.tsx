// ============================================================================
// NEW BILLING INVOICE — the entry screen, drawn as an editable copy of the printed invoice.
//
// The page on screen is the paper: the same letterhead, the same stylesheet and the same element
// structure as lib/billingInvoicePrint.ts (its CSS is imported and scoped to the page here, not
// re-typed), on a white A4 sheet. Every spot the accountant fills in — invoice no., date, Cash/Charge,
// Billed To, TIN, terms, address, the item rows, the totals lines — is an inline field that reads as
// text on the paper and only shows itself on hover/focus.
//
// What is NOT on the paper sits in the slim panel beside it: whether the invoice comes from a
// Delivery Receipt or is raised without one, the client and deal/project pickers, the VAT treatment
// and withholding that drive the computed totals, and the collection dates.
//
// Nothing about the saved record or the print changes: this screen submits the same fields the old
// boxed form did (plus the optional deal/project link of an invoice with no DR), and the totals are
// computed and overridable exactly as before (lib/biTotals.ts).
// ============================================================================

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, RotateCcw, ArrowLeft } from 'lucide-react';
import { toast } from 'sonner';
import { BI_PRINT_CSS, BI_TOTAL_PAD, BI_GRAND_PAD_TOP, MIN_ROWS, amt, dayFmt } from '../../lib/billingInvoicePrint';
import { PRINT_CHROME_CSS, printBirHeaderHtml, printFooterHtml, COMPANY_BIR } from '../../lib/printChrome';
import { cubicKeys, cubicBreakdownText, isLoadBasis, perLoadAmount, lineQty, lineUnit } from '../../lib/units';
import { UnitDatalist, UNIT_DATALIST_ID, PriceBasisSelect } from '../CubicFields';
import { computeBiTotals, type BiBox, type VatTreatment, type Withholding } from '../../lib/biTotals';
import { confirmDialog } from '../../lib/confirm';
import { S, peso } from './crmKit';
import type { BiLine } from './BillingInvoices';

type Api = <T = any>(path: string, init?: RequestInit) => Promise<T>;

export interface DrOption {
  id: number; drNumber: string; drDate: string; deliveredTo: string;
  sourceKind: string; sourceName?: string | null; voidedAt?: string | null;
}
interface SourceDr {
  drId: number; drNumber: string; drDate: string;
  sourceKind: string; sourceName?: string | null;
  customerId?: string | null;
  billedTo: string; billedAddress: string; billedTin: string; paymentTerms: string;
  items: BiLine[];
  existingInvoices: { id: number; biNumber: string; voidedAt?: string | null }[];
}
interface Target { id: string; name: string; client?: string | null; status?: string | null }
interface Customer { id: string; name: string; tin?: string | null; billingAddress?: string | null; defaultPaymentTerms?: string | null }

const todayLocal = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const num = (v: unknown) => {
  const n = Number(String(v ?? '').replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
};
const money2 = (n: number) => (Math.round((n + Number.EPSILON) * 100) / 100).toFixed(2);
const BI_TERMS_PRESETS = ['COD', '7 days', '15 days', '30 days', '60 days', '50% DP, 50% net 30'];

// ---------------------------------------------------------------------------------------------
// The paper's stylesheet: the print's own CSS, with every selector scoped to the on-screen page so
// it cannot leak into the app (the print targets a whole window: `body`, `@page`, …).
// ---------------------------------------------------------------------------------------------
export function scopeCss(css: string, scope: string): string {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let out = '';
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean))) {
    const sel = m[1].trim();
    if (sel.startsWith('@')) continue;                                    // @page: a window concern, not the sheet's
    const parts = sel.split(',').map(x => x.trim()).filter(Boolean);
    if (parts.includes('html')) continue;                                 // "html, body { height: 100% }"
    const scoped = parts.map(p => (p === 'body' ? scope : p === '*' ? `${scope} *` : `${scope} ${p}`));
    out += `${scoped.join(', ')} {${m[2]}}\n`;
  }
  return out;
}

const PAPER_W = 794;   // A4 at 96 dpi: 210mm x 297mm
const PAPER_H = 1123;

const PAPER_CSS = `${scopeCss(PRINT_CHROME_CSS + BI_PRINT_CSS, '.bip-paper')}
/* ---- the sheet itself: A4 proportions, the print's 0.5in page margin as padding ---- */
.bip-paper { box-sizing: border-box; width: ${PAPER_W}px; min-height: ${PAPER_H}px; padding: 0.5in; display: flex; flex-direction: column;
  text-align: left; box-shadow: 0 1px 3px rgba(0,0,0,.18), 0 10px 28px rgba(0,0,0,.10); }
.bip-paper .print-page { flex: 1 1 auto; height: auto; }
.bip-paper.bip-inert { opacity: .5; pointer-events: none; }
/* The print window has no CSS reset, so every width in the print's stylesheet is content-box; the app's reset
   makes everything border-box. Put the sheet's contents back on the print's box model, so the column widths,
   the tick boxes and the totals box measure exactly what they measure on paper. (!important because the app's
   reset is itself !important.) */
.bip-paper *, .bip-paper *::before, .bip-paper *::after { box-sizing: content-box !important; }

/* ---- inline fields: text on the paper, a soft highlight on hover/focus, no boxes ---- */
.bip-paper input.bip-in, .bip-paper textarea.bip-in {
  font: inherit !important; color: inherit !important; letter-spacing: inherit; text-transform: none;
  background-color: transparent !important; border: 0 !important; border-radius: 0 !important;
  padding: 0 4px !important; margin: 0; outline: none !important; box-shadow: none !important;
  min-width: 0; box-sizing: border-box !important; transition: background-color .12s ease !important; }
.bip-paper textarea.bip-in { display: block; width: 100%; resize: none; overflow: hidden; line-height: inherit !important; min-height: 1.3em; }
.bip-paper input.bip-in:hover, .bip-paper textarea.bip-in:hover { background-color: #fff8d9 !important; }
.bip-paper input.bip-in:focus, .bip-paper textarea.bip-in:focus { background-color: #fff1b8 !important; box-shadow: inset 0 -2px 0 #d1b01b !important; }
.bip-paper input.bip-in::placeholder, .bip-paper textarea.bip-in::placeholder { color: #b5b5b5 !important; font-style: italic; font-weight: normal; }
/* the form's ruled lines */
.bip-paper .bi-field input.val { border-bottom: 1px solid #000 !important; }
.bip-paper .bi-no input.num { width: 150px; color: #c1121f !important; font-size: 14pt !important; font-weight: bold !important; letter-spacing: 1px; }
.bip-paper .bip-date { position: relative; cursor: pointer; transition: background-color .12s ease; }
.bip-paper .bip-date:hover, .bip-paper .bip-date:focus-within { background-color: #fff8d9; }
.bip-paper .bip-date input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; padding: 0 !important; border: 0 !important; }
.bip-paper .bi-sale label { cursor: pointer; user-select: none; }
.bip-paper .bi-sale label:hover .tick { background-color: #fff1b8; }

/* ---- item rows ---- */
.bip-paper table.bi-items td { position: relative; }
.bip-paper table.bi-items td input.bip-in { width: 100%; padding: 0 2px !important; }
.bip-paper table.bi-items td textarea.bip-in { padding: 0 2px !important; }
.bip-paper table.bi-items td.c-qty input.bip-in, .bip-paper table.bi-items td.c-unit input.bip-in { text-align: center; }
.bip-paper table.bi-items td.c-money input.bip-in { text-align: right; }
.bip-paper .bip-ro { cursor: default; }
.bip-paper .bip-x { position: absolute; right: -25px; top: 3px; width: 19px; height: 19px; padding: 0 !important; border: 1px solid #e5b9b9 !important;
  border-radius: 50% !important; background: #fff !important; color: #b91c1c !important; font: 700 12px/17px Arial, sans-serif !important;
  text-align: center; cursor: pointer; opacity: 0; transition: opacity .12s ease !important; }
.bip-paper tr:hover .bip-x, .bip-paper .bip-x:focus { opacity: 1; }
.bip-paper tr.bip-add td { cursor: pointer; color: #9a9a9a; font-style: italic; }
.bip-paper tr.bip-add:hover td { background-color: #fff8d9; color: #6b5b00; }
.bip-paper tr.bip-fill td { cursor: pointer; }
.bip-paper .bip-note { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 3px 2px 1px; font: 400 11px/1.35 Arial, Helvetica, sans-serif; color: #6b6b6b; }
.bip-paper .bip-note select.bip-basis { width: auto; font: 400 11px Arial, Helvetica, sans-serif !important; padding: 1px 4px !important;
  border: 1px solid #d6d6d6 !important; border-radius: 4px !important; background-color: #fff !important; color: #262626 !important; }

/* ---- totals box ---- */
.bip-paper .bi-totals td.v { padding: 0; }
.bip-paper .bi-totals td.v.bip-ro { padding: ${BI_TOTAL_PAD}; }
.bip-paper .bi-totals td.v input.bip-in { width: 100%; text-align: right; padding: ${BI_TOTAL_PAD} !important; }
.bip-paper .bi-totals tr.grand td.v { padding: 0; }
.bip-paper .bi-totals tr.grand td.v input.bip-in { font-weight: bold !important; padding: ${BI_GRAND_PAD_TOP} 6px 1px !important; }
.bip-paper .bip-edited { display: inline-flex; align-items: center; gap: 3px; margin-right: 6px; padding: 1px 6px; vertical-align: middle;
  font: 600 10px/1.3 Arial, Helvetica, sans-serif; color: #92400e; background: #fef3c7; border: 1px solid #fcd34d; border-radius: 999px; white-space: nowrap; }
.bip-paper .bip-edited button { padding: 0 !important; border: 0 !important; background: none !important; color: #92400e !important; cursor: pointer;
  line-height: 0 !important; border-radius: 0 !important; }

/* ---- the screen around the paper ---- */
.bip-wrap { padding: 4px 12px 32px; min-height: 100%; background-color: #ececec; }
.bip-bar { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; }
.bip-cols { display: flex; gap: 14px; align-items: flex-start; }
.bip-panel { flex: 0 0 248px; width: 248px; box-sizing: border-box; background: #fff; border: 1px solid #d6d6d6; border-radius: 12px; padding: 14px 14px 6px; }
.bip-stage { flex: 1 1 0; min-width: 0; }
.bip-sec { margin-bottom: 14px; min-width: 0; }
.bip-sec h4 { margin: 0 0 8px; font-size: 11px !important; font-weight: 700 !important; letter-spacing: .05em; text-transform: uppercase; color: #5a5a5a; }
.bip-lbl { display: block; font-size: 11.5px; font-weight: 600; color: #262626; margin: 0 0 4px; }
.bip-hint { font-size: 11px; line-height: 1.4; color: #8a8a8a; margin: 4px 0 0; }
.bip-seg { display: flex; gap: 6px; }
.bip-wrap .bip-seg button { flex: 1; padding: 8px 6px !important; border: 1px solid #d6d6d6 !important; border-radius: 8px !important; background: #fff !important;
  color: #262626 !important; font-size: 12px !important; font-weight: 600 !important; line-height: 1.25 !important; cursor: pointer; font-family: inherit !important; }
.bip-wrap .bip-seg button[aria-pressed="true"] { border-color: #d1b01b !important; background: #fbf7e8 !important; color: #000 !important; box-shadow: inset 0 0 0 1px #d1b01b; }
.bip-wrap .bip-btn { padding: 7px 10px !important; border: 1px solid #d6d6d6 !important; border-radius: 6px !important; background: #fff !important; color: #262626 !important;
  font-size: 12px !important; font-weight: 600 !important; cursor: pointer; font-family: inherit !important; }
.bip-wrap .bip-btn:disabled { opacity: .5; cursor: not-allowed; }
.bip-panel .bip-ctl { width: 100%; box-sizing: border-box; padding: 7px 9px !important; border: 1px solid #d6d6d6 !important; border-radius: 7px !important;
  font-size: 13px !important; background-color: #fff !important; font-family: inherit !important; min-width: 0; }
.bip-actions { display: flex; gap: 6px; align-items: stretch; }
.bip-wrap .bip-save { flex: 1; width: 100%; padding: 10px 12px !important; border: 0 !important; border-radius: 8px !important; background: #d1b01b !important; color: #000 !important;
  font-size: 14px !important; font-weight: 600 !important; cursor: pointer; font-family: inherit !important; }
.bip-wrap .bip-save:disabled { opacity: .6; cursor: default; }
@media (max-width: 1279px) {
  .bip-cols { flex-direction: column; }
  .bip-panel { flex: none; width: auto; align-self: stretch; display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); column-gap: 18px; }
  .bip-stage { align-self: stretch; }
}
`;

// A textarea that grows with its text, so a long description wraps down the page like ink on paper.
function AutoText({ value, onChange, placeholder, ...rest }: { value: string; onChange: (v: string) => void; placeholder?: string } & Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, 'onChange' | 'value'>) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    el.style.height = 'auto';
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`;
  }, [value]);
  return <textarea ref={ref} rows={1} className="bip-in" value={value} placeholder={placeholder} onChange={e => onChange(e.target.value)} {...rest} />;
}

// A money field: shows the figure the way the paper prints it (1,234.50) and the plain number while typing.
function MoneyIn({ value, onChange, placeholder, ...rest }: { value: string; onChange: (v: string) => void; placeholder?: string } & Omit<React.InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value'>) {
  const [focused, setFocused] = useState(false);
  const shown = focused ? value : (amt(value) || value);
  return <input className="bip-in" inputMode="decimal" value={shown} placeholder={placeholder}
    onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onChange={e => onChange(e.target.value)} {...rest} />;
}

type Mode = 'dr' | 'none';

export function BillingInvoiceEditor({ api, drs, onClose, onCreated }: {
  api: Api; drs: DrOption[]; onClose: () => void; onCreated: () => void;
}) {
  // ---- how the invoice starts
  const [mode, setMode] = useState<Mode | null>(null);
  const [drId, setDrId] = useState('');
  const [src, setSrc] = useState<SourceDr | null>(null);
  const [pulling, setPulling] = useState(false);
  // Without a DR: the client, and (optionally) the trading deal or project it bills.
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [tradings, setTradings] = useState<Target[]>([]);
  const [projects, setProjects] = useState<Target[]>([]);
  const [linkKind, setLinkKind] = useState<'none' | 'trading' | 'project'>('none');
  const [linkId, setLinkId] = useState('');

  // ---- what is written on the paper
  const [items, setItems] = useState<BiLine[]>([]);
  const [billedTo, setBilledTo] = useState('');
  const [billedAddress, setBilledAddress] = useState('');
  const [billedTin, setBilledTin] = useState('');
  const [customerId, setCustomerId] = useState<string | null>(null);
  const [saleType, setSaleType] = useState<'cash' | 'charge'>('charge');
  const [biNumber, setBiNumber] = useState('');
  const [biDate, setBiDate] = useState(todayLocal());
  const [paymentTerms, setPaymentTerms] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [dueDate2, setDueDate2] = useState('');
  const [dpPercent, setDpPercent] = useState('');
  const [saving, setSaving] = useState(false);

  // The discount is the one totals figure that is only ever typed. A blank field means "not on the PO",
  // which is a different fact from zero, and the server stores it as NULL.
  const [discount, setDiscount] = useState('');
  // How the other totals lines are computed from the item rows, and the lines she has typed over.
  const [treatment, setTreatment] = useState<VatTreatment>('vatable');
  const [pricesIncludeVat, setPricesIncludeVat] = useState(true);
  const [withholding, setWithholding] = useState<Withholding>('none');
  const [customWht, setCustomWht] = useState('');
  const [ovr, setOvr] = useState<Partial<Record<BiBox, string>>>({});

  // The pickers' lists. A list that fails to load is retried once; it is then simply empty.
  useEffect(() => {
    let off = false;
    const load = <T,>(path: string, set: (x: T[]) => void) => {
      const once = () => api<T[]>(path).then(r => { if (!off && Array.isArray(r)) set(r); });
      once().catch(() => new Promise(r => setTimeout(r, 1500)).then(once).catch(() => { /* stays empty */ }));
    };
    load<Customer>('/customers', setCustomers); load<Target>('/tradings', setTradings); load<Target>('/projects', setProjects);
    return () => { off = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // FROM A DR: pull the delivery's lines and client header as soon as one is chosen (as before).
  useEffect(() => {
    if (mode !== 'dr') return;
    if (!drId) { setSrc(null); setItems([]); return; }
    let cancelled = false;
    setPulling(true);
    api<SourceDr>(`/billing-invoices/source-dr/${drId}`)
      .then(d => {
        if (cancelled) return;
        setSrc(d);
        setItems((d.items || []).map(it => ({ ...it, unit_price: '', amount: '' })));
        setBilledTo(prev => (prev.trim() ? prev : d.billedTo || ''));
        setBilledAddress(prev => (prev.trim() ? prev : d.billedAddress || ''));
        setBilledTin(prev => (prev.trim() ? prev : d.billedTin || ''));
        setPaymentTerms(prev => (prev.trim() ? prev : d.paymentTerms || ''));
        setCustomerId(d.customerId ?? null);
      })
      .catch(e => { if (!cancelled) { setSrc(null); setItems([]); toast.error(e.message || 'Could not load that delivery receipt'); } })
      .finally(() => { if (!cancelled) setPulling(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drId, mode]);

  const hasTypedLines = items.some(it => String(it.description || '').trim() || String(it.unit_price ?? '').trim());

  const chooseMode = async (m: Mode) => {
    if (m === mode) return;
    if (mode && hasTypedLines && !(await confirmDialog({
      title: m === 'none' ? 'Switch to an invoice without a DR?' : 'Switch to an invoice from a delivery receipt?',
      message: 'The item lines on the page are cleared. The client details you typed are kept.', confirmLabel: 'Switch',
    }))) return;
    setMode(m); setDrId(''); setSrc(null); setLinkKind('none'); setLinkId('');
    // Without a DR the page starts with one empty row to type into; from a DR it waits for the DR's lines.
    setItems(m === 'none' ? [{ description: '', quantity: '', unit: '', unit_price: '' }] : []);
  };

  // WITHOUT A DR: choosing the client fills the invoice's name, TIN and address from the client record.
  const pickCustomer = (id: string) => {
    setCustomerId(id || null);
    const c = customers.find(x => x.id === id);
    if (!c) return;
    setBilledTo(c.name || '');
    setBilledAddress(c.billingAddress || '');
    setBilledTin(c.tin || '');
    if (c.defaultPaymentTerms) setPaymentTerms(prev => (prev.trim() ? prev : String(c.defaultPaymentTerms)));
  };
  const targets = linkKind === 'trading' ? tradings : linkKind === 'project' ? projects : [];
  const linked = targets.find(t => t.id === linkId) || null;
  const pickLink = (id: string) => {
    setLinkId(id);
    const t = targets.find(x => x.id === id);
    // Seed the name from the deal's own client, only while the field is still untouched.
    if (t && t.client) setBilledTo(prev => (prev.trim() ? prev : String(t.client)));
  };
  // The same merge the Delivery Receipt uses: every line of every purchase request on that deal / project.
  const pullLinkItems = async () => {
    if (!linked || linkKind === 'none') return;
    if (hasTypedLines && !(await confirmDialog({ title: 'Replace the item lines?', message: `The lines on the page are replaced by the purchase-request items of ${linked.name}.`, confirmLabel: 'Replace' }))) return;
    setPulling(true);
    try {
      const qs = linkKind === 'trading' ? `tradingId=${encodeURIComponent(linked.id)}` : `projectId=${encodeURIComponent(linked.id)}`;
      const list = await api<BiLine[]>(`/delivery-receipts/source-items?${qs}`);
      if (!list || list.length === 0) { toast.info(`No purchase-request items are linked to ${linked.name} — type the lines by hand`); return; }
      setItems(list.map(it => ({ ...it, unit_price: '', amount: '' })));
      toast.success(`${list.length} line${list.length === 1 ? '' : 's'} pulled from ${linked.name}`);
    } catch (e: any) { toast.error(e.message || 'Could not load the line items'); }
    finally { setPulling(false); }
  };

  const setLine = (i: number, k: keyof BiLine, v: string) =>
    setItems(list => list.map((it, j) => (j === i ? { ...it, [k]: v } : it)));
  const removeLine = (i: number) => setItems(list => list.filter((_, j) => j !== i));
  const addLine = () => setItems(list => [...list, { description: '', quantity: '', unit: '', unit_price: '' }]);

  // Each line is rounded to the centavo first, as the server rounds it, so the sum matches what is stored.
  // A cubic line priced PER LOAD is No. of loads x the typed price per load (exact); every other line is qty x unit price.
  const lineAmt = (it: BiLine) => (isLoadBasis(it)
    ? (perLoadAmount(it.loads, it.unit_price) ?? 0)
    : Math.round((num(it.quantity) * num(it.unit_price) + Number.EPSILON) * 100) / 100);
  const lineSum = useMemo(() => items.reduce((n, it) => n + lineAmt(it), 0), [items]);

  // The totals box: computed from the lines, an edited line wins, the total follows the lines shown.
  const totals = useMemo(
    () => computeBiTotals({ lineSum, treatment, pricesIncludeVat, withholding, customWithholding: customWht, discount }, ovr),
    [lineSum, treatment, pricesIncludeVat, withholding, customWht, discount, ovr]);
  const shown = totals.shown;

  // A granular project DR can be a dozen material lines the client never asked to see itemised;
  // their PO says "fabrication of X". This collapses them into one service line at the same money.
  const collapse = () => {
    if (items.length === 0) return;
    setItems([{ description: src?.sourceName || linked?.name || 'Services rendered', quantity: 1, unit: 'lot', unit_price: money2(lineSum) }]);
    toast.success('Collapsed into a single service line — edit the description to match the PO');
  };

  // Rows left completely blank are not lines (the page starts with an empty row to type into).
  const realItems = items.filter(it => String(it.description || '').trim() || String(it.quantity ?? '').trim() || String(it.unit_price ?? '').trim());

  const save = async () => {
    if (!mode) { toast.error('Choose how this invoice starts: from a delivery receipt, or without one'); return; }
    if (mode === 'dr' && !drId) { toast.error('Pick the delivery receipt this invoice is for'); return; }
    if (!biNumber.trim()) { toast.error('Enter the BI number from the booklet'); return; }
    if (!billedTo.trim()) { toast.error(mode === 'none' ? 'Pick the client, or type the registered name' : 'Billed-to name is required'); return; }
    if (!biDate) { toast.error('An invoice date is required'); return; }
    if (realItems.length === 0) { toast.error('A billing invoice needs at least one line item'); return; }
    if (realItems.some(it => !String(it.description || '').trim())) { toast.error('Every line needs a description'); return; }
    if (realItems.some(it => String(it.unit_price ?? '').trim() === '')) { toast.error('Every line needs a unit price — copy it from the PO'); return; }
    if (!shown.totalAmountDue.trim()) { toast.error('Total amount due is required — enter the prices so it can be computed, or type it from the client PO'); return; }
    setSaving(true);
    try {
      await api('/billing-invoices', { method: 'POST', body: JSON.stringify({
        biNumber: biNumber.trim(),
        ...(mode === 'dr'
          ? { deliveryReceiptId: Number(drId) }
          : { tradingId: linkKind === 'trading' ? (linkId || null) : null, projectId: linkKind === 'project' ? (linkId || null) : null }),
        customerId: customerId || null,
        billedTo: billedTo.trim(),
        billedAddress: billedAddress.trim() || null,
        billedTin: billedTin.trim() || null,
        saleType, biDate,
        paymentTerms: paymentTerms.trim() || null,
        dueDate: dueDate || null, dueDate2: dueDate2 || null, dpPercent: dpPercent.trim() || null,
        items: realItems.map(it => ({
          description: String(it.description || '').trim(),
          quantity: it.quantity, unit: it.unit || '', unit_price: it.unit_price,
          ...cubicKeys({ ...it, price_per_load: it.unit_price }),
        })),
        ...shown,
        lessDiscount: discount,
      }) });
      toast.success(`BI No. ${biNumber.trim()} recorded`);
      onCreated();
    } catch (e: any) {
      toast.error(e.message || 'Could not save the billing invoice');
    } finally { setSaving(false); }
  };

  const liveBi = (src?.existingInvoices || []).filter(x => !x.voidedAt);

  // ---- fit the A4 sheet to the space beside the panel: it scales down, it never breaks.
  const stageRef = useRef<HTMLDivElement>(null);
  const paperRef = useRef<HTMLDivElement>(null);
  const [stageW, setStageW] = useState(0);
  const [paperH, setPaperH] = useState(PAPER_H);
  useEffect(() => {
    const measure = () => {
      if (stageRef.current) setStageW(stageRef.current.clientWidth);
      if (paperRef.current && paperRef.current.offsetHeight > 0) setPaperH(paperRef.current.offsetHeight);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    if (stageRef.current) ro.observe(stageRef.current);
    if (paperRef.current) ro.observe(paperRef.current);
    return () => ro.disconnect();
  }, []);
  const scale = stageW > 0 ? Math.min(1, stageW / PAPER_W) : 1;

  // One line of the totals box that is computed and can be typed over ("edited" + reset).
  const totalRow = (k: BiBox, label: string, grand = false) => {
    const edited = k in ovr;
    return (
      <tr className={grand ? 'grand' : undefined} data-total={k}>
        <td className="k">
          {edited && (
            <span className="bip-edited" data-edited={k}>
              edited
              <button type="button" title="Reset to the computed value" onClick={() => setOvr(p => { const n = { ...p }; delete n[k]; return n; })}>
                <RotateCcw size={10} />
              </button>
            </span>
          )}
          {label}
        </td>
        <td className="v"><MoneyIn value={shown[k]} onChange={v => setOvr(p => ({ ...p, [k]: v }))} aria-label={label} /></td>
      </tr>
    );
  };

  const isCash = saleType === 'cash';
  const fillers = Math.max(0, MIN_ROWS - items.length - 1);
  const ctl = 'bip-ctl';

  return (
    <div className="bip-wrap" data-bi-editor>
      <style>{PAPER_CSS}</style>

      <div className="bip-bar">
        <div style={{ flex: '1 1 320px', minWidth: 0 }}>
          <button type="button" className="bip-btn" onClick={onClose} style={{ marginBottom: '8px', display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
            <ArrowLeft size={13} /> Back to billing invoices
          </button>
          <h1 style={{ ...S.h1, fontSize: '24px' }}>New Billing Invoice</h1>
          <p style={{ ...S.sub, margin: '2px 0 0' }}>Fill in the page the way it will print. The number comes from the booklet; the figures mirror the client&rsquo;s purchase order.</p>
        </div>
      </div>

      <div className="bip-cols">
        {/* ============ the panel: everything that is not on the paper ============ */}
        <div className="bip-panel" data-bip-panel>
          <div className="bip-sec bip-actions">
            <button type="button" className="bip-save" onClick={save} disabled={saving} data-bip-save>{saving ? 'Saving…' : 'Save invoice'}</button>
            <button type="button" className="bip-btn" onClick={onClose}>Cancel</button>
          </div>
          <div className="bip-sec">
            <h4>This invoice is</h4>
            <div className="bip-seg">
              <button type="button" aria-pressed={mode === 'dr'} data-bip-mode="dr" onClick={() => chooseMode('dr')}>From a Delivery Receipt</button>
              <button type="button" aria-pressed={mode === 'none'} data-bip-mode="none" onClick={() => chooseMode('none')}>Without DR</button>
            </div>
            {!mode && <p className="bip-hint">Choose one to start. From a delivery receipt, the lines are carried over from it. Without one, pick the client and type the lines or pull them from a deal.</p>}
          </div>

          {mode === 'dr' && (
            <div className="bip-sec">
              <label className="bip-lbl">Delivery receipt *</label>
              <select className={ctl} value={drId} onChange={e => setDrId(e.target.value)} data-bip-dr>
                <option value="">Select a delivery receipt…</option>
                {drs.map(d => (
                  <option key={d.id} value={d.id}>{`DR ${d.drNumber} — ${d.deliveredTo}${d.sourceName ? ` — ${d.sourceName}` : ''}`}</option>
                ))}
              </select>
              {drs.length === 0 && <p className="bip-hint" style={{ color: '#b45309' }}>No live delivery receipts to bill. Issue a DR first, or raise this invoice without one.</p>}
              {pulling && <p className="bip-hint">Loading the delivery&rsquo;s lines…</p>}
              {src && !pulling && <p className="bip-hint">Lines carried over from DR {src.drNumber}{src.sourceName ? ` · ${src.sourceName}` : ''}. Type the prices from the PO.</p>}
              {liveBi.length > 0 && (
                <p className="bip-hint" data-bip-dupe style={{ color: '#b45309', display: 'flex', gap: '5px' }}>
                  <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: '1px' }} />
                  <span>This delivery is already invoiced on BI No. {liveBi.map(x => x.biNumber).join(', ')}. One invoice per PO is the norm — collect in parts rather than issuing a second.</span>
                </p>
              )}
            </div>
          )}

          {mode === 'none' && (
            <>
              <div className="bip-sec">
                <label className="bip-lbl">Client *</label>
                <select className={ctl} value={customerId || ''} onChange={e => pickCustomer(e.target.value)} data-bip-client>
                  <option value="">Select a client…</option>
                  {customers.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
                <p className="bip-hint">Fills the name, TIN and address on the page. They stay editable there.</p>
              </div>
              <div className="bip-sec">
                <label className="bip-lbl">Bills <span style={{ fontWeight: 400, color: '#8a8a8a' }}>(optional)</span></label>
                <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginBottom: '6px', fontSize: '12px' }}>
                  {([['none', 'Nothing'], ['trading', 'A trading deal'], ['project', 'A project']] as const).map(([v, l]) => (
                    <label key={v} style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}>
                      <input type="radio" name="bip-link" checked={linkKind === v} data-bip-linkkind={v} onChange={() => { setLinkKind(v); setLinkId(''); }} />{l}
                    </label>
                  ))}
                </div>
                {linkKind !== 'none' && (
                  <>
                    <select className={ctl} value={linkId} onChange={e => pickLink(e.target.value)} data-bip-link>
                      <option value="">{`Select a ${linkKind === 'trading' ? 'trading deal' : 'project'}…`}</option>
                      {targets.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                    </select>
                    <button type="button" className="bip-btn" style={{ marginTop: '6px', width: '100%' }} disabled={!linked || pulling} onClick={pullLinkItems} data-bip-pull>
                      {pulling ? 'Pulling…' : 'Pull its purchase-request items'}
                    </button>
                    <p className="bip-hint">Or type the lines by hand on the page. Either way the invoice counts as billed for this {linkKind === 'trading' ? 'deal' : 'project'}.</p>
                  </>
                )}
              </div>
            </>
          )}

          <div className="bip-sec">
            <h4>Totals are computed as</h4>
            <label className="bip-lbl">VAT treatment</label>
            <select className={ctl} value={treatment} onChange={e => setTreatment(e.target.value as VatTreatment)} data-bip-treatment>
              <option value="vatable">VATable</option>
              <option value="exempt">VAT-exempt</option>
              <option value="zero">Zero-rated</option>
            </select>
            <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', margin: '8px 0', opacity: treatment === 'vatable' ? 1 : 0.5, cursor: 'pointer' }}>
              <input type="checkbox" checked={pricesIncludeVat} disabled={treatment !== 'vatable'} onChange={e => setPricesIncludeVat(e.target.checked)} data-bip-incvat />
              {pricesIncludeVat ? 'Prices include VAT' : 'VAT is added on top'}
            </label>
            <label className="bip-lbl">Withholding</label>
            <div style={{ display: 'flex', gap: '6px' }}>
              <select className={ctl} value={withholding} onChange={e => setWithholding(e.target.value as Withholding)} data-bip-wht>
                <option value="none">None</option>
                <option value="1">1%</option>
                <option value="2">2%</option>
                <option value="custom">Custom amount</option>
              </select>
              {withholding === 'custom' && <input className={ctl} value={customWht} onChange={e => setCustomWht(e.target.value)} placeholder="0.00" inputMode="decimal" style={{ width: '92px', flexShrink: 0 }} />}
            </div>
            <p className="bip-hint">Any line of the totals box can be typed over on the page; it is marked &ldquo;edited&rdquo; and the reset icon brings the computed figure back.</p>
            {totals.warnings.length > 0 && (
              <div data-bip-warn style={{ fontSize: '11.5px', color: '#92400e', background: '#fffbeb', border: '1px solid #fcd34d', borderRadius: '8px', padding: '7px 9px', marginTop: '8px', display: 'flex', gap: '6px' }}>
                <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: '1px' }} />
                <div>{totals.warnings.map(w => <div key={w}>{w}</div>)}<div style={{ color: '#a16207' }}>The figures are saved as shown — this is only a heads-up.</div></div>
              </div>
            )}
          </div>

          <div className="bip-sec">
            <h4>Collection</h4>
            <label className="bip-lbl">Due date</label>
            <input className={ctl} type="date" value={dueDate} onChange={e => setDueDate(e.target.value)} data-bip-due />
            <div style={{ display: 'flex', gap: '6px', marginTop: '8px' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <label className="bip-lbl">Second due date</label>
                <input className={ctl} type="date" value={dueDate2} onChange={e => setDueDate2(e.target.value)} />
              </div>
              <div style={{ width: '72px', flexShrink: 0 }}>
                <label className="bip-lbl">DP %</label>
                <input className={ctl} value={dpPercent} onChange={e => setDpPercent(e.target.value)} placeholder="50" inputMode="decimal" />
              </div>
            </div>
            <p className="bip-hint">Leave the due date blank for COD or a plain net-N term: it is worked out from the terms and the invoice date. For 50/50, set both dates and the down-payment percent.</p>
          </div>

          <div className="bip-sec">
            <h4>Lines</h4>
            <div style={{ fontSize: '12px', color: '#5a5a5a', marginBottom: '6px' }}>Sum of lines: <b data-bip-sum>{peso(lineSum)}</b></div>
            <button type="button" className="bip-btn" style={{ width: '100%' }} disabled={items.length < 2} onClick={collapse}>Collapse into one service line</button>
          </div>
        </div>

        {/* ============ the paper ============ */}
        <div className="bip-stage" ref={stageRef}>
          <div style={{ width: `${PAPER_W * scale}px`, height: `${paperH * scale}px`, margin: '0 auto' }}>
            <div ref={paperRef} className={`bip-paper${mode ? '' : ' bip-inert'}`} data-bip-paper
              style={{ transform: scale < 1 ? `scale(${scale})` : undefined, transformOrigin: 'top left' }}>
              <table className="print-page">
                <thead><tr><td dangerouslySetInnerHTML={{ __html: printBirHeaderHtml() }} /></tr></thead>
                <tfoot><tr><td dangerouslySetInnerHTML={{ __html: printFooterHtml() }} /></tr></tfoot>
                <tbody><tr><td><div className="print-body">
                  <div className="bi-title">BILLING INVOICE</div>
                  <div className="bi-copy"><span>Working copy &mdash; not an official BIR receipt</span></div>
                  <div className="bi-topline">
                    <div className="bi-no">No. <input className="num bip-in" value={biNumber} onChange={e => setBiNumber(e.target.value)} placeholder="0000" aria-label="BI number from the booklet" data-bip="biNumber" /></div>
                    <div className="bi-date"><b>Date:</b>{' '}
                      <span className="val bip-date" title="Invoice date">
                        {dayFmt(biDate) || ' '}
                        <input type="date" value={biDate} aria-label="Invoice date" data-bip="biDate"
                          onChange={e => setBiDate(e.target.value)}
                          onClick={e => { try { (e.currentTarget as any).showPicker?.(); } catch { /* not supported: the field still takes typing */ } }} />
                      </span>
                    </div>
                  </div>

                  <div className="bi-sale" role="radiogroup" aria-label="Sale type">
                    <label role="radio" aria-checked={isCash} tabIndex={0} data-bip-sale="cash" onClick={() => setSaleType('cash')}
                      onKeyDown={e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); setSaleType('cash'); } }}>
                      <span className="tick">{isCash ? 'X' : ' '}</span>CASH SALE</label>
                    <label role="radio" aria-checked={!isCash} tabIndex={0} data-bip-sale="charge" onClick={() => setSaleType('charge')}
                      onKeyDown={e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); setSaleType('charge'); } }}>
                      <span className="tick">{!isCash ? 'X' : ' '}</span>CHARGE SALE</label>
                  </div>

                  <div className="bi-billed">BILLED TO</div>
                  <div className="bi-field"><span className="lbl">Registered Name:</span>
                    <input className="val bip-in" value={billedTo} onChange={e => setBilledTo(e.target.value)} placeholder="Client name as it should print" aria-label="Registered name" data-bip="billedTo" /></div>
                  <div className="bi-row2">
                    <div className="bi-field half"><span className="lbl">TIN:</span>
                      <input className="val bip-in" value={billedTin} onChange={e => setBilledTin(e.target.value)} placeholder="000-000-000-0000" aria-label="TIN" data-bip="billedTin" /></div>
                    <div className="bi-field half"><span className="lbl">Terms:</span>
                      <input className="val bip-in" value={paymentTerms} onChange={e => setPaymentTerms(e.target.value)} list="bip-terms-presets" placeholder="e.g. 30 days" aria-label="Payment terms" data-bip="paymentTerms" /></div>
                  </div>
                  <div className="bi-field"><span className="lbl">Business Address:</span>
                    <input className="val bip-in" value={billedAddress} onChange={e => setBilledAddress(e.target.value)} aria-label="Business address" data-bip="billedAddress" /></div>
                  <datalist id="bip-terms-presets">{BI_TERMS_PRESETS.map(p => <option key={p} value={p} />)}</datalist>

                  <table className="bi-items">
                    <thead><tr>
                      <th>DESCRIPTION</th><th className="c-qty">QTY</th><th className="c-unit">UNIT</th>
                      <th className="c-money">UNIT PRICE</th><th className="c-money">AMOUNT</th>
                    </tr></thead>
                    <tbody>
                      {items.map((it, i) => {
                        const perLoad = isLoadBasis(it);
                        const breakdown = cubicBreakdownText(it);
                        return (
                          <tr key={i} data-bip-row={i}>
                            <td className="c-desc">
                              <AutoText value={String(it.description ?? '')} onChange={v => setLine(i, 'description', v)} placeholder="Description" aria-label={`Line ${i + 1} description`} />
                              {breakdown && (
                                <div className="bip-note" data-cubic-breakdown>
                                  <span>{breakdown}</span>
                                  <PriceBasisSelect className="bip-basis" value={perLoad ? 'load' : 'cum'} onChange={v => setLine(i, 'price_basis', v)} />
                                </div>
                              )}
                            </td>
                            {/* A per-load cubic line prints its loads (QTY 2, UNIT loads), so the page shows the same. */}
                            <td className="c-qty">{perLoad
                              ? <span className="bip-ro" title="Priced per load. Switch the line to per cu.m. to change the cubic quantity." data-bip-qty-ro>{String(lineQty(it, it.quantity))}</span>
                              : <input className="bip-in" value={String(it.quantity ?? '')} onChange={e => setLine(i, 'quantity', e.target.value)} inputMode="decimal" aria-label={`Line ${i + 1} quantity`} />}</td>
                            <td className="c-unit">{perLoad
                              ? <span className="bip-ro">{String(lineUnit(it, it.unit || ''))}</span>
                              : <input className="bip-in" value={String(it.unit ?? '')} list={UNIT_DATALIST_ID} onChange={e => setLine(i, 'unit', e.target.value)} aria-label={`Line ${i + 1} unit`} />}</td>
                            <td className="c-money"><MoneyIn value={String(it.unit_price ?? '')} onChange={v => setLine(i, 'unit_price', v)}
                              placeholder={perLoad ? 'per load' : '0.00'} title={perLoad ? 'Price per load' : undefined} aria-label={`Line ${i + 1} ${perLoad ? 'price per load' : 'unit price'}`} /></td>
                            {/* qty x unit price — the one multiply, recomputed server-side on save. */}
                            <td className="c-money" data-bip-amount>
                              {String(it.unit_price ?? '').trim() === '' ? ' ' : amt(lineAmt(it))}
                              <button type="button" className="bip-x" title="Remove this line" aria-label={`Remove line ${i + 1}`} onClick={() => removeLine(i)}>×</button>
                            </td>
                          </tr>
                        );
                      })}
                      <tr className="bip-add" onClick={addLine} data-bip-add>
                        <td className="c-desc">+ Add a line</td><td className="c-qty">&nbsp;</td><td className="c-unit">&nbsp;</td><td className="c-money">&nbsp;</td><td className="c-money">&nbsp;</td>
                      </tr>
                      {Array.from({ length: fillers }, (_, k) => (
                        <tr key={`f${k}`} className="bip-fill" onClick={addLine}>
                          <td className="c-desc">&nbsp;</td><td className="c-qty">&nbsp;</td><td className="c-unit">&nbsp;</td><td className="c-money">&nbsp;</td><td className="c-money">&nbsp;</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <UnitDatalist />

                  <table className="bi-totals">
                    <tbody>
                      <tr><td className="k">Total Sales</td><td className="v bip-ro" data-bip-totalsales>{amt(lineSum) || ' '}</td></tr>
                      {totalRow('vatableSales', 'VATable Sales')}
                      {totalRow('vatExemptSales', 'VAT-Exempt Sales')}
                      {totalRow('zeroRatedSales', 'Zero-Rated Sales')}
                      {totalRow('lessVat', 'Less: VAT')}
                      {totalRow('netOfVat', 'Net of VAT')}
                      <tr data-total="lessDiscount"><td className="k">Less: Discount</td>
                        <td className="v"><MoneyIn value={discount} onChange={setDiscount} aria-label="Less: Discount" /></td></tr>
                      {totalRow('vatAmount', 'Add: VAT')}
                      {totalRow('lessWithholding', 'Less: Withholding Tax')}
                      {totalRow('totalAmountDue', 'TOTAL AMOUNT DUE', true)}
                    </tbody>
                  </table>

                  <div className="bi-signs">
                    <div className="bi-sign"><div className="line"></div><div className="cap">Received the original invoice (Customer)</div></div>
                    <div className="bi-sign"><div className="line"></div><div className="cap">Authorized Representative</div></div>
                  </div>

                  <div className="bi-fine">THIS DOCUMENT IS NOT VALID FOR CLAIMING INPUT TAXES</div>
                  <div className="bi-foot-note">
                    {COMPANY_BIR.name} &nbsp;&middot;&nbsp; {COMPANY_BIR.tin}<br />
                    Internal working copy &mdash; the official invoice issued to the client is pre-printed BIR
                    booklet sheet No. {biNumber}.
                  </div>
                </div></td></tr></tbody>
              </table>
            </div>
          </div>
          <div style={{ width: `${PAPER_W * scale}px`, margin: '12px auto 0', display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
            <button type="button" className="bip-btn" onClick={onClose}>Cancel</button>
            <button type="button" className="bip-save" style={{ width: 'auto', padding: '9px 22px' }} onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save invoice'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
