import { Courier, ShipmentStatus } from '@prisma/client';
import { PostexAdapter } from '../src/couriers/adapters/postex.adapter';
import { CourierHttp } from '../src/couriers/http-client';
import { mapStatus } from '../src/couriers/status-mapper';

type Call = { method: string; url: string; data?: any; params?: any };
let calls: Call[];

/** Replies follow the samples in PostEx's "Merchant API Integration Guide" v4.1.9. */
function postex(replies: Record<string, (cfg: any) => any>) {
  calls = [];
  jest.spyOn(CourierHttp.prototype, 'request').mockImplementation(async (cfg: any) => {
    calls.push({ method: cfg.method, url: cfg.url, data: cfg.data, params: cfg.params });
    const key = Object.keys(replies).find((k) => cfg.url.startsWith(k));
    if (!key) throw new Error(`unexpected call ${cfg.method} ${cfg.url}`);
    return { status: 200, data: replies[key](cfg), headers: {} } as any;
  });
  return new PostexAdapter();
}
afterEach(() => jest.restoreAllMocks());

const ctx = { id: 'a', courier: Courier.POSTEX, sandbox: false, credentials: { token: 't', pickupAddressCode: '001' } };
const parcel = {
  orderRef: '#1121',
  weightKg: 0.75,
  pieces: 2,
  codAmount: 2499.6,
  itemsDescription: 'Kurta x2',
  consignee: { name: 'Ayesha Khan', phone: '+923311234567', address: 'House 12, DHA Phase 5', city: 'Lahore' },
} as any;

describe('PostEx booking (guide 3.5)', () => {
  it('sends every mandatory field, including the booking weight', async () => {
    const a = postex({ '/v3/create-order': () => ({ statusCode: '200', statusMessage: 'ORDER HAS BEEN CREATED', dist: { trackingNumber: 'CX-12345678901', orderStatus: 'UnBooked', orderDate: '2026-12-22 10:00:00' } }) });
    const r = await a.book(ctx, parcel);
    expect(r.trackingNumber).toBe('CX-12345678901');
    const body = calls[0].data;
    expect(body).toMatchObject({
      orderRefNumber: '#1121',
      invoicePayment: '2500',
      customerName: 'Ayesha Khan',
      customerPhone: '03311234567',
      deliveryAddress: 'House 12, DHA Phase 5',
      cityName: 'Lahore',
      invoiceDivision: 1,
      items: 2,
      orderType: 'Normal',
      bookingWeight: 0.75,
      pickupAddressCode: '001',
    });
    expect(Object.keys(body)).not.toContain('returnAddressCode');
  });

  it('sends returnAddressCode when the account has one', async () => {
    const a = postex({ '/v3/create-order': () => ({ statusCode: '200', dist: { trackingNumber: 'CX-1' } }) });
    await a.book({ ...ctx, credentials: { ...ctx.credentials, returnAddressCode: '002' } }, parcel);
    expect(calls[0].data.returnAddressCode).toBe('002');
  });

  it('does not treat a reply without a tracking number as booked', async () => {
    const a = postex({ '/v3/create-order': () => ({ statusCode: '200', statusMessage: 'ORDER HAS BEEN CREATED', dist: {} }) });
    await expect(a.book(ctx, parcel)).rejects.toThrow(/no tracking number/i);
  });

  it('shows the courier message when PostEx refuses', async () => {
    const a = postex({ '/v3/create-order': () => ({ statusCode: '400', statusMessage: 'Invalid city' }) });
    await expect(a.book(ctx, parcel)).rejects.toThrow(/Invalid city/);
  });
});

describe('PostEx hosts', () => {
  it('uses the UAT host for sandbox accounts, the live host otherwise, and a custom host when given', () => {
    const a: any = new PostexAdapter();
    const base = (c: any) => a.http(c).ax?.defaults?.baseURL;
    expect(base({ ...ctx, sandbox: true })).toBe('https://stg-api.postex.pk/services/integration/api/order');
    expect(base(ctx)).toBe('https://api.postex.pk/services/integration/api/order');
    expect(base({ ...ctx, credentials: { ...ctx.credentials, baseUrl: 'https://example.test/x' } })).toBe('https://example.test/x');
  });
});

describe('PostEx tracking (guide 3.8 / 3.9)', () => {
  it('reads status and history from the single-order reply', async () => {
    const a = postex({
      '/v1/track-order/': () => ({
        statusCode: '200',
        statusMessage: 'SUCCESSFULLY OPERATED',
        dist: {
          trackingNumber: 'CX-1',
          orderRefNumber: '#1121',
          transactionStatus: 'Delivered',
          transactionStatusHistory: [
            { transactionStatusMessage: "At Merchant's Warehouse", transactionStatusMessageCode: '0001' },
            { transactionStatusMessage: 'At PostEx Warehouse', transactionStatusMessageCode: '0003' },
            { transactionStatusMessage: 'Delivered', transactionStatusMessageCode: '0005' },
          ],
        },
      }),
    });
    const r = await a.track(ctx, 'CX-1');
    expect(r.found).toBe(true);
    expect(r.status).toBe(ShipmentStatus.DELIVERED);
    expect(r.events.map((e) => e.status)).toEqual([ShipmentStatus.CREATED, ShipmentStatus.IN_TRANSIT, ShipmentStatus.DELIVERED]);
  });

  it('reads the bulk reply, where each row nests its fields under trackingResponse', async () => {
    const a = postex({
      '/v1/track-bulk-order': () => ({
        statusCode: '200',
        dist: [
          { trackingResponse: { trackingNumber: 'CX-1', transactionStatus: 'Out For Delivery', transactionStatusHistory: [] }, trackingNumber: 'CX-1', message: 'SUCCESSFULLY RETRIEVE ORDER' },
          { trackingResponse: { trackingNumber: 'CX-2', transactionStatus: 'Returned', transactionStatusHistory: [] }, trackingNumber: 'CX-2', message: 'SUCCESSFULLY RETRIEVE ORDER' },
        ],
      }),
    });
    const r = await a.trackMany(ctx, ['CX-1', 'CX-2']);
    expect(r.map((x) => x.status)).toEqual([ShipmentStatus.OUT_FOR_DELIVERY, ShipmentStatus.RETURNED]);
    expect(calls).toHaveLength(1);
    expect(calls[0].params.TrackingNumbers).toBe('CX-1,CX-2');
  });

  it('asks for at most 10 numbers at a time', async () => {
    const a = postex({
      '/v1/track-bulk-order': (cfg) => ({
        statusCode: '200',
        dist: String(cfg.params.TrackingNumbers).split(',').map((tn) => ({ trackingResponse: { trackingNumber: tn, transactionStatus: 'Booked' }, trackingNumber: tn })),
      }),
    });
    const numbers = Array.from({ length: 23 }, (_, i) => `CX-${i}`);
    const r = await a.trackMany(ctx, numbers);
    expect(r).toHaveLength(23);
    expect(calls.map((c) => String(c.params.TrackingNumbers).split(',').length)).toEqual([10, 10, 3]);
  });
});

describe('PostEx cancel and payment (guide 3.13 / 3.14)', () => {
  it('cancels with a PUT body', async () => {
    const a = postex({ '/v1/cancel-order': () => ({ statusCode: '200', statusMessage: 'SUCCESSFULLY OPERATED' }) });
    const r = await a.cancel(ctx, 'CX-1');
    expect(r.ok).toBe(true);
    expect(calls[0]).toMatchObject({ method: 'PUT', data: { trackingNumber: 'CX-1' } });
  });

  it('reads the payment status reply', async () => {
    const a = postex({ '/v1/payment-status/': () => ({ statusCode: '200', dist: { orderRefNumber: '#1121', trackingNumber: 'CX-1', settle: true, settlementDate: '2026-12-20' } }) });
    const r: any = await a.getPaymentStatus(ctx, 'CX-1');
    expect(r.dist.settle).toBe(true);
  });
});

describe('PostEx airway bill (guide 3.10)', () => {
  it('returns the PDF', async () => {
    const a = postex({ '/v1/getinvoice': () => Buffer.from('%PDF-1.4 fake') });
    const r = await a.getLabel(ctx, 'CX-1');
    expect(r.contentType).toBe('application/pdf');
    expect(r.data.subarray(0, 4).toString()).toBe('%PDF');
    expect(calls[0].params).toEqual({ trackingNumbers: 'CX-1' });
  });

  it('shows the courier message when PostEx sends an error instead of a PDF', async () => {
    const a = postex({ '/v1/getinvoice': () => Buffer.from(JSON.stringify({ statusCode: '400', statusMessage: 'Order not booked' })) });
    await expect(a.getLabel(ctx, 'CX-1')).rejects.toThrow(/Order not booked/);
  });

  it('says plainly when the answer is neither a PDF nor JSON', async () => {
    const a = postex({ '/v1/getinvoice': () => Buffer.from('<html>oops</html>') });
    await expect(a.getLabel(ctx, 'CX-1')).rejects.toThrow(/no PDF/);
  });
});

describe('PostEx status wording from the guide', () => {
  // Order statuses (3.15 / 3.16) and the history wording for codes 0001 to 0013 (3.8.3).
  const cases: Array<[string, ShipmentStatus]> = [
    ['Unbooked', ShipmentStatus.CREATED],
    ['Booked', ShipmentStatus.CREATED],
    ['PostEx WareHouse', ShipmentStatus.IN_TRANSIT],
    ['Out For Delivery', ShipmentStatus.OUT_FOR_DELIVERY],
    ['Delivered', ShipmentStatus.DELIVERED],
    ['Returned', ShipmentStatus.RETURNED],
    ['Delivery Under Review', ShipmentStatus.ON_HOLD],
    ['Picked By PostEx', ShipmentStatus.PICKED_UP],
    ['Out For Return', ShipmentStatus.RETURN_IN_PROGRESS],
    ['Attempted', ShipmentStatus.DELIVERY_ATTEMPT_FAILED],
    ['En-Route to PostEx warehouse', ShipmentStatus.IN_TRANSIT],
    ["At Merchant's Warehouse", ShipmentStatus.CREATED],
    ['At PostEx Warehouse', ShipmentStatus.IN_TRANSIT],
    ['Package on Root', ShipmentStatus.IN_TRANSIT],
    ['Attempt Made: Customer not available', ShipmentStatus.DELIVERY_ATTEMPT_FAILED],
  ];
  it.each(cases)('%s', (wording, expected) => {
    expect(mapStatus(Courier.POSTEX, wording).status).toBe(expected);
  });

  // 0013's reason is free text: words like "cancelled" or "return" in it must not close the parcel.
  it.each(['Attempt Made: Customer cancelled the order', 'Attempt Made: Returned by customer', 'Attempt Made: Parcel damaged, customer refused', 'Attempt Made: Customer asked to return'])(
    'an attempt stays an attempt: %s',
    (wording) => {
      expect(mapStatus(Courier.POSTEX, wording).status).toBe(ShipmentStatus.DELIVERY_ATTEMPT_FAILED);
      expect(mapStatus(Courier.POSTEX, wording, '0013').status).toBe(ShipmentStatus.DELIVERY_ATTEMPT_FAILED);
    },
  );
  it('goes by the history code', () => {
    expect(mapStatus(Courier.POSTEX, 'anything', '0005').status).toBe(ShipmentStatus.DELIVERED);
    expect(mapStatus(Courier.POSTEX, "At Merchant's Warehouse", '0001').status).toBe(ShipmentStatus.CREATED);
  });
});
