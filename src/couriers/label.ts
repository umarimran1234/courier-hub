/**
 * Shipping labels drawn by us, for couriers whose API offers none (M&P). One 4x6 inch page per parcel, as HTML the
 * browser prints. The barcode is Code 39, the kind M&P's own label shows (the number between two asterisks).
 */
export interface LabelData {
  courier: string;
  trackingNumber: string;
  service: string;
  orderRef?: string;
  date: Date;
  consignee: { name: string; phone: string; address: string; city: string };
  codAmount: number;
  pieces: number;
  weightKg: number;
  items?: string;
  remarks?: string;
  fragile?: boolean;
  shipper: { name?: string; phone?: string; address?: string };
  returnAddress?: string;
}

/** Code 39: nine elements per character, bar first, alternating with spaces; w = wide. */
const PATTERNS: Record<string, string> = {
  '0': 'nnnwwnwnn', '1': 'wnnwnnnnw', '2': 'nnwwnnnnw', '3': 'wnwwnnnnn', '4': 'nnnwwnnnw', '5': 'wnnwwnnnn', '6': 'nnwwwnnnn',
  '7': 'nnnwnnwnw', '8': 'wnnwnnwnn', '9': 'nnwwnnwnn', A: 'wnnnnwnnw', B: 'nnwnnwnnw', C: 'wnwnnwnnn', D: 'nnnnwwnnw',
  E: 'wnnnwwnnn', F: 'nnwnwwnnn', G: 'nnnnnwwnw', H: 'wnnnnwwnn', I: 'nnwnnwwnn', J: 'nnnnwwwnn', K: 'wnnnnnnww',
  L: 'nnwnnnnww', M: 'wnwnnnnwn', N: 'nnnnwnnww', O: 'wnnnwnnwn', P: 'nnwnwnnwn', Q: 'nnnnnnwww', R: 'wnnnnnwwn',
  S: 'nnwnnnwwn', T: 'nnnnwnwwn', U: 'wwnnnnnnw', V: 'nwwnnnnnw', W: 'wwwnnnnnn', X: 'nwnnwnnnw', Y: 'wwnnwnnnn',
  Z: 'nwwnwnnnn', '-': 'nwnnnnwnw', '.': 'wwnnnnwnn', ' ': 'nwwnnnwnn', '*': 'nwnnwnwnn',
};
const WIDE = 3;
const QUIET = 10;

/** The dark bars as [start, width] in narrow-bar units, and the full width including the blank margins. */
export function code39(text: string): { bars: [number, number][]; width: number } {
  const value = text.toUpperCase();
  if (!value || [...value].some((c) => c === '*' || !PATTERNS[c])) throw new Error(`"${text}" can't be written as a Code 39 barcode`);
  const bars: [number, number][] = [];
  let x = QUIET;
  for (const char of `*${value}*`) {
    [...PATTERNS[char]].forEach((element, i) => {
      const w = element === 'w' ? WIDE : 1;
      if (i % 2 === 0) bars.push([x, w]);
      x += w;
    });
    x += 1; // gap between characters
  }
  return { bars, width: x - 1 + QUIET };
}

export const escape = (value: unknown) => String(value ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function barcodeSvg(text: string) {
  const { bars, width } = code39(text);
  const rects = bars.map(([x, w]) => `<rect x="${x}" width="${w}" height="50"/>`).join('');
  return `<svg class="barcode" viewBox="0 0 ${width} 50" preserveAspectRatio="none" shape-rendering="crispEdges">${rects}</svg>`;
}

export const pkDate = (d: Date) => new Date(d.getTime() + 5 * 3600_000).toISOString().slice(0, 10);

function page(l: LabelData) {
  const e = escape;
  // Two lines each, so long notes can't push the rest off the label. The customer's address is never cut.
  const line = (label: string, value: unknown, rows = 2) => (value ? `<div class="clamp" style="-webkit-line-clamp:${rows}"><b>${label}:</b> ${e(value)}</div>` : '');
  return `<section class="label">
<header><strong>${e(l.courier)}</strong><span>${e(l.service)}</span></header>
${barcodeSvg(l.trackingNumber)}
<div class="cn">${e(l.trackingNumber)}</div>
<div class="city">${e(l.consignee.city)}</div>
<div class="box to">
  <div class="name">${e(l.consignee.name)}</div>
  <div class="phone">${e(l.consignee.phone)}</div>
  <div dir="auto">${e(l.consignee.address)}</div>
</div>
<div class="box cod">${l.codAmount > 0 ? `COD: Rs ${e(l.codAmount.toLocaleString('en-US'))}` : 'PREPAID: collect nothing'}</div>
<div class="box meta">
  <span>Pieces: ${e(l.pieces)}</span><span>Weight: ${e(l.weightKg)} kg</span><span>${e(pkDate(l.date))}</span>${l.fragile ? '<span><b>FRAGILE</b></span>' : ''}
</div>
<div class="box small">${line('Order', l.orderRef, 1)}${line('Items', l.items, 1)}${line('Remarks', l.remarks)}</div>
<div class="box small from">
  ${line('From', [l.shipper.name, l.shipper.phone].filter(Boolean).join(', '), 1)}${line('Address', l.shipper.address)}${line('Return to', l.returnAddress === l.shipper.address ? '' : l.returnAddress)}
</div>
</section>`;
}

export function renderLabels(labels: LabelData[]): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Labels</title><style>
@page { size: 4in 6in; margin: 0; }
* { box-sizing: border-box; margin: 0; padding: 0; }
body { font-family: Arial, Helvetica, sans-serif; color: #000; background: #fff; font-size: 11pt; }
.label { width: 4in; height: 5.98in; padding: 0.15in; overflow: hidden; page-break-after: always; break-after: page; display: flex; flex-direction: column; gap: 3px; }
.label:last-child { page-break-after: auto; break-after: auto; }
header { display: flex; justify-content: space-between; font-size: 15pt; text-transform: uppercase; }
.barcode { width: 100%; height: 0.7in; flex: none; fill: #000; }
.cn { text-align: center; font-size: 13pt; letter-spacing: 2px; }
.city { text-align: center; font-size: 18pt; font-weight: bold; text-transform: uppercase; border: 2px solid #000; }
.box { border: 1px solid #000; padding: 3px 5px; overflow-wrap: anywhere; }
.name, .phone { font-weight: bold; font-size: 13pt; }
.cod { text-align: center; font-size: 19pt; font-weight: bold; border-width: 2px; }
.meta { display: flex; justify-content: space-between; font-size: 10pt; }
.small { font-size: 8pt; flex: none; }
.clamp { display: -webkit-box; -webkit-box-orient: vertical; overflow: hidden; }
.from { margin-top: auto; }
</style></head><body>
${labels.map(page).join('\n')}
</body></html>`;
}
