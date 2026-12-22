import { Courier, ShipmentStatus } from '@prisma/client';
import { mapStatus } from '../src/couriers/status-mapper';
import { TraxAdapter } from '../src/couriers/adapters/trax.adapter';
import { CourierHttp } from '../src/couriers/http-client';

type Call = { method: string; url: string; data?: any };
let calls: Call[];

function trax(bookReply: unknown) {
  calls = [];
  jest.spyOn(CourierHttp.prototype, 'request').mockImplementation(async (cfg: any) => {
    calls.push({ method: cfg.method, url: cfg.url, data: cfg.data });
    if (cfg.url === '/cities') return { status: 200, data: { status: 0, cities: [{ id: 339, name: 'Vehari', delivery: { Regular: ['Rush'] } }] }, headers: {} } as any;
    if (cfg.url === '/pickup_addresses') return { status: 200, data: { status: 0, pickup_addresses: [{ id: 836014, status: 1 }] }, headers: {} } as any;
    if (cfg.url === '/shipment/book') return { status: 200, data: bookReply, headers: {} } as any;
    throw new Error(`unexpected call ${cfg.url}`);
  });
  return new TraxAdapter();
}

afterEach(() => jest.restoreAllMocks());

const ctx = { id: 'a', courier: Courier.TRAX, sandbox: false, credentials: { apiKey: 'k' } };
const parcel = {
  orderRef: '#1121',
  weightKg: 0.5,
  pieces: 1,
  consignee: { name: 'Saad Muneeb Khan', phone: '03366262472', address: 'House 121, DHA Phase 5', city: 'Vehari', email: 'shop@example.com' },
};

describe('Trax booking', () => {
  it('sends parcel_value for a prepaid parcel', async () => {
    const adapter = trax({ status: 0, tracking_number: '2233' });
    await expect(adapter.book(ctx, { ...parcel, codAmount: 0, declaredValue: 1275 })).resolves.toMatchObject({ trackingNumber: '2233' });
    expect(calls.find((c) => c.url === '/shipment/book')?.data).toMatchObject({ amount: 0, payment_mode_id: 4, parcel_value: 1275 });
  });

  it('refuses a prepaid parcel that has no goods value, before calling Trax', async () => {
    const adapter = trax({ status: 0, tracking_number: '2233' });
    await expect(adapter.book(ctx, { ...parcel, codAmount: 0 })).rejects.toThrow('declaredValue');
    expect(calls.find((c) => c.url === '/shipment/book')).toBeUndefined();
  });

  it('puts Trax string errors into the refusal, not only "Error(s) in Input"', async () => {
    const adapter = trax({ status: 1, message: 'Error(s) in Input', errors: 'Parcel value is required when collection amount is zero, and should be greater then 0' });
    await expect(adapter.book(ctx, { ...parcel, codAmount: 0, declaredValue: 1275 })).rejects.toThrow('Parcel value is required when collection amount is zero');
  });
});

describe('Trax status texts', () => {
  const cases: Array<[string, ShipmentStatus]> = [
    // Sonic API document v2.0: tracking examples, the request replies and Appendix J.
    ['Shipment - Booked', ShipmentStatus.CREATED],
    ['Shipment - Arrival Service Center', ShipmentStatus.PICKED_UP],
    ['Shipment - Arrived at Origin', ShipmentStatus.IN_TRANSIT],
    ['Shipment - Out for Delivery', ShipmentStatus.OUT_FOR_DELIVERY],
    ['Shipment - Delivery Unsuccessful', ShipmentStatus.DELIVERY_ATTEMPT_FAILED],
    ['Replacement - Exchanged', ShipmentStatus.DELIVERED],
    ['Shipment - Return Confirm', ShipmentStatus.RETURN_IN_PROGRESS],
    ['Re-Attempt - Requested', ShipmentStatus.DELIVERY_ATTEMPT_FAILED],
    ['Intercept - Rebook', ShipmentStatus.ON_HOLD],
    ['Shipment - Non-Service Area', ShipmentStatus.DELIVERY_ATTEMPT_FAILED],
    ['Cancelled by merchant', ShipmentStatus.CANCELLED],
  ];
  it.each(cases)('%s', (text, status) => expect(mapStatus(Courier.TRAX, text).status).toBe(status));
});
