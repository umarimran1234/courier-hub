import { Courier } from '@prisma/client';
import { trackingLink } from '../src/couriers/tracking-link';

describe('trackingLink', () => {
  it('M&P puts the number in the address', () => {
    expect(trackingLink(Courier.MNP, '544794010105158')).toEqual({ url: 'https://www.mulphilog.com/tracking/544794010105158', includesNumber: true, verified: true });
  });

  it('Trax links to the tracking page only, since its page cannot take a number in the address', () => {
    expect(trackingLink(Courier.TRAX, '202202366397')).toEqual({ url: 'https://sonic.pk/tracking', includesNumber: false, verified: true });
  });

  it('Leopards builds the CN address and says it is not yet verified', () => {
    expect(trackingLink(Courier.LEOPARDS, 'KI7600012345')).toEqual({
      url: 'https://pk.leopardscourier.com/shipment_tracking_view?cn_number=KI7600012345',
      includesNumber: true,
      verified: false,
    });
  });

  it('PostEx and TCS use the merchant-supplied formats and are not yet verified', () => {
    expect(trackingLink(Courier.POSTEX, '26198091519399')).toEqual({ url: 'https://postex.pk/tracking?cn=26198091519399', includesNumber: true, verified: false });
    expect(trackingLink(Courier.TCS, '173016413070')).toEqual({ url: 'https://www.tcsexpress.com/track/173016413070', includesNumber: true, verified: false });
  });

  it('never uses the third-party Trax site', () => {
    expect(trackingLink(Courier.TRAX, '22333972262694')!.url).not.toContain('traxtracking');
  });

  it('returns null for a courier with no known page, and for an empty number', () => {
    expect(trackingLink(Courier.FEDEX, '779412326902')).toBeNull();
    expect(trackingLink(Courier.MNP, '  ')).toBeNull();
  });

  it('encodes odd characters in the number', () => {
    expect(trackingLink(Courier.MNP, 'a b/c')!.url).toBe('https://www.mulphilog.com/tracking/a%20b%2Fc');
  });
});
