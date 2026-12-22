/** The handover list: what the rider takes, signed by both sides. A4, printed from the browser. */
import { escape, pkDate } from './label';

export interface LoadsheetRow {
  trackingNumber: string;
  orderRef?: string | null;
  bookedAt: Date;
  codAmount: number;
  destination: string;
  service: string;
  weightKg?: number;
  pieces?: number;
  cancelled: boolean;
}

export interface LoadsheetData {
  reference: string;
  courier: string;
  createdAt: Date;
  accountNo?: string;
  shipperName?: string;
  riderName?: string | null;
  riderCode?: string | null;
  rows: LoadsheetRow[];
}

export function renderLoadsheet(sheet: LoadsheetData): string {
  const e = escape;
  // A parcel cancelled after the sheet was made stays listed, so nobody hands it over, but isn't counted.
  const live = sheet.rows.filter((r) => !r.cancelled);
  const total = (pick: (r: LoadsheetRow) => number) => Math.round(live.reduce((sum, r) => sum + pick(r), 0) * 1000) / 1000;
  const money = (n: number) => n.toLocaleString('en-US');
  const rows = sheet.rows
    .map(
      (r, i) => `<tr class="${r.cancelled ? 'cancelled' : ''}"><td>${i + 1}</td><td>${e(r.trackingNumber)}${r.cancelled ? ' <b>CANCELLED: do not hand over</b>' : ''}</td><td>${e(r.orderRef)}</td><td>${e(pkDate(r.bookedAt))}</td><td class="n">${e(money(r.codAmount))}</td><td>${e(r.destination)}</td><td>${e(r.service)}</td><td class="n">${e(r.weightKg ?? '-')}</td><td class="n">${e(r.pieces ?? '-')}</td></tr>`,
    )
    .join('\n');
  const head = [
    ['Loadsheet', sheet.reference],
    ['Courier', sheet.courier],
    ['Account', sheet.accountNo],
    ['Shipper', sheet.shipperName],
    ['Date', pkDate(sheet.createdAt)],
  ]
    .filter(([, value]) => value)
    .map(([label, value]) => `<div><b>${label}:</b> ${e(value)}</div>`)
    .join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${e(sheet.reference)}</title><style>
@page { size: A4; margin: 10mm; }
body { font-family: Arial, Helvetica, sans-serif; color: #000; background: #fff; font-size: 9pt; margin: 0; }
h1 { font-size: 16pt; margin: 0 0 6px; }
.head { display: flex; flex-wrap: wrap; gap: 4px 18px; margin-bottom: 8px; }
table { width: 100%; border-collapse: collapse; }
th, td { border: 1px solid #000; padding: 3px 4px; text-align: left; overflow-wrap: anywhere; }
thead { display: table-header-group; }
tr { break-inside: avoid; }
.n { text-align: right; }
.cancelled td { text-decoration: line-through; }
.cancelled b { display: inline-block; }
.sign { break-inside: avoid; margin-top: 18px; display: flex; gap: 12px; }
.sign div { flex: 1; border: 1px solid #000; padding: 6px; line-height: 2.6; }
</style></head><body>
<h1>Load sheet</h1>
<div class="head">${head}</div>
<table><thead><tr><th>#</th><th>Consignment</th><th>Order</th><th>Booked</th><th>COD (Rs)</th><th>Destination</th><th>Service</th><th>Kg</th><th>Pcs</th></tr></thead>
<tbody>
${rows}
<tr><td colspan="4"><b>Total: ${live.length} parcel(s)</b></td><td class="n"><b>${e(money(total((r) => r.codAmount)))}</b></td><td colspan="2"></td><td class="n"><b>${e(total((r) => r.weightKg ?? 0))}</b></td><td class="n"><b>${e(total((r) => r.pieces ?? 0))}</b></td></tr>
</tbody></table>
<p>The parcels listed above were handed to the courier with their address labels attached.</p>
<div class="sign">
  <div><b>Shipper</b><br>Name: ______________________<br>Signature: ___________________</div>
  <div><b>Courier rider</b><br>Name: ${e(sheet.riderName || '______________________')}<br>Rider code: ${e(sheet.riderCode || '________________')}<br>Signature: ___________________<br>Date and time: _______________</div>
</div>
</body></html>`;
}
