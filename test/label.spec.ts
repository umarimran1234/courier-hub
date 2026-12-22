import { LabelData, code39, renderLabels } from '../src/couriers/label';

const label: LabelData = {
  courier: 'M&P', trackingNumber: '544794010105158', service: 'Overnight', orderRef: '#1001', date: new Date('2026-12-19T20:00:00Z'),
  consignee: { name: 'Ali <script>alert(1)</script>', phone: '03001234567', address: 'گلبرگ "A" & B', city: 'Lahore' },
  codAmount: 2500, pieces: 2, weightKg: 1.5, shipper: { name: 'Shop' },
};

describe('barcode', () => {
  it('draws start, stop and every character, five bars each', () => {
    const { bars, width } = code39('123');
    expect(bars).toHaveLength(5 * 5);
    expect(Math.max(...bars.map(([x, w]) => x + w))).toBe(width - 10);
  });
  it.each(['', '12*4', 'abc_1'])('refuses %j', (text) => expect(() => code39(text)).toThrow("can't be written"));
});

describe('label page', () => {
  const html = renderLabels([label]);
  it('escapes what customers typed', () => {
    expect(html).not.toContain('<script>');
    expect(html).toContain('&#60;script&#62;');
    expect(html).toContain('گلبرگ &#34;A&#34; &#38; B');
  });
  it('shows the amount to collect and the Pakistan date', () => {
    expect(html).toContain('COD: Rs 2,500');
    expect(html).toContain('2026-12-20');
  });
  it('says so when there is nothing to collect', () => {
    expect(renderLabels([{ ...label, codAmount: 0 }])).toContain('PREPAID: collect nothing');
  });
  it('one page per parcel', () => {
    expect(renderLabels([label, label, label]).match(/<section class="label">/g)).toHaveLength(3);
  });
});
