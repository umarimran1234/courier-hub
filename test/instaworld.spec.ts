import { Courier, ShipmentStatus } from '@prisma/client';
import { InstaworldAdapter } from '../src/couriers/adapters/instaworld.adapter';
import { CourierHttp } from '../src/couriers/http-client';

type Call = { method: string; url: string; data?: any; headers?: any; params?: any };
type Reply = { status?: number; data: any; headers?: any };
let calls: Call[];

/** Replies follow the shapes in InstaWorld Merchant API v2 (docs/instaworld-merchant-api-v2.openapi.yaml). */
function insta(replies: Record<string, (cfg: any) => Reply>) {
  calls = [];
  jest.spyOn(CourierHttp.prototype, 'request').mockImplementation(async (cfg: any) => {
    calls.push({ method: cfg.method, url: cfg.url, data: cfg.data, headers: cfg.headers, params: cfg.params });
    const key = Object.keys(replies).find((k) => cfg.url === k || cfg.url.startsWith(k));
    if (!key) throw new Error(`unexpected call ${cfg.method} ${cfg.url}`);
    const r = replies[key](cfg);
    return { status: r.status ?? 200, data: r.data, headers: r.headers ?? {} } as any;
  });
  return new InstaworldAdapter();
}
afterEach(() => jest.restoreAllMocks());

let n = 0;
/** A different key each time so the account lookup cache never leaks between tests. */
const ctx = () => ({ id: 'a', courier: Courier.INSTAWORLD, sandbox: false, credentials: { apiKey: `iw_test_${++n}` } });
const brandMe = (locations: any[]) => ({ data: { brand: { id: 1, name: 'Shop' }, credential: { type: 'brand', scopes: ['shipments:read', 'shipments:write', 'settlements:read'] }, locations } });
const loc = (id: number, name: string) => ({ id, name, is_active: true });

const parcel = {
  orderRef: 'ORD-11045',
  weightKg: 1,
  pieces: 2,
  codAmount: 1500,
  itemsDescription: 'Kurta - Blue / M',
  remarks: 'Call before delivery',
  consignee: { name: 'Ayesha Khan', phone: '+923311234567', email: 'a@x.com', address: 'House 12, Street 4, DHA Phase 5', city: 'LAHORE' },
} as any;

const created = (extra: any = {}) => ({ status: 201, data: { data: { id: 7, tracking_number: 'IW123456', status: { code: 'BOOKED' }, ...extra } } });

describe('InstaWorld booking', () => {
  it('books with the order number as the idempotency key and the shape the spec asks for', async () => {
    const a = insta({ '/me': () => ({ data: brandMe([loc(812, 'Main')]) }), '/shipments': () => created() });
    const c = ctx();
    const r = await a.book(c, parcel);
    expect(r.trackingNumber).toBe('IW123456');

    const post = calls.find((x) => x.method === 'POST')!;
    expect(post.headers['Idempotency-Key']).toBe('ORD-11045');
    expect(post.data).toMatchObject({
      location_id: 812,
      ref_no: 'ORD-11045',
      payment: { type: 'cod', amount: 1500 },
      consignee: { first_name: 'Ayesha', last_name: 'Khan', phone: '03311234567', email: 'a@x.com', address: 'House 12, Street 4, DHA Phase 5', city: 'LAHORE' },
      open_parcel_feature: false,
      remarks: 'Call before delivery',
    });
    // The parcel weight is split over the pieces so the total stays 1 kg.
    expect(post.data.items).toHaveLength(2);
    expect(post.data.items.reduce((s: number, i: any) => s + i.kg, 0)).toBeCloseTo(1, 3);
  });

  it('sends a prepaid order as "paid" and a pinned courier / open parcel when the account asks', async () => {
    const a = insta({ '/me': () => ({ data: brandMe([loc(812, 'Main')]) }), '/shipments': () => created() });
    const c: any = ctx();
    c.credentials.courier = 'TCS';
    c.credentials.openParcelFeature = 'true';
    await a.book(c, { ...parcel, codAmount: 0 });
    const post = calls.find((x) => x.method === 'POST')!;
    expect(post.data.payment.type).toBe('paid');
    expect(post.data.courier).toBe('TCS');
    expect(post.data.open_parcel_feature).toBe(true);
  });

  it('stops when a brand-wide key has several pickup locations and none was chosen', async () => {
    const a = insta({ '/me': () => ({ data: brandMe([loc(1, 'Lahore'), loc(2, 'Karachi')]) }) });
    await expect(a.book(ctx(), parcel)).rejects.toThrow(/several pickup locations/);
    expect(calls.some((x) => x.method === 'POST')).toBe(false);
  });

  it('uses the chosen location without asking /me', async () => {
    const a = insta({ '/shipments': () => created() });
    const c: any = ctx();
    c.credentials.locationId = '2';
    await a.book(c, parcel);
    expect(calls[0].data.location_id).toBe(2);
  });

  it('refuses reverse and replacement orders before calling InstaWorld', async () => {
    const a = insta({});
    await expect(a.book(ctx(), { ...parcel, orderType: 'REVERSE' })).rejects.toThrow(/forward shipments only/);
    expect(calls).toHaveLength(0);
  });

  it('says plainly that nothing was booked when no courier accepts (502 booking_failed)', async () => {
    const a = insta({
      '/me': () => ({ data: brandMe([loc(812, 'Main')]) }),
      '/shipments': () => ({ status: 502, data: { error: { code: 'booking_failed', message: 'No courier accepted the shipment', details: [], request_id: 'req_1' } } }),
    });
    await expect(a.book(ctx(), parcel)).rejects.toThrow(/No courier accepted.*booking_failed/);
  });

  it('shows the city problem InstaWorld reports', async () => {
    const a = insta({
      '/me': () => ({ data: brandMe([loc(812, 'Main')]) }),
      '/shipments': () => ({ status: 422, data: { error: { code: 'city_not_serviceable', message: 'Insta does not provide service in CHINIOT.', details: [{ field: 'consignee.city', issue: 'not_serviceable' }], request_id: 'req_2' } } }),
    });
    await expect(a.book(ctx(), parcel)).rejects.toThrow(/CHINIOT.*consignee\.city: not_serviceable/);
  });

  it('explains an idempotency conflict (same order number, different details)', async () => {
    const a = insta({
      '/me': () => ({ data: brandMe([loc(812, 'Main')]) }),
      '/shipments': () => ({ status: 409, data: { error: { code: 'idempotency_conflict', message: 'conflict', details: [], request_id: 'r' } } }),
    });
    await expect(a.book(ctx(), parcel)).rejects.toThrow(/already has a booking for "ORD-11045"/);
  });

  it('does not hand back a cancelled booking that InstaWorld replayed', async () => {
    const a = insta({
      '/me': () => ({ data: brandMe([loc(812, 'Main')]) }),
      '/shipments': () => ({ ...created({ status: { code: 'CANCELLED' } }), headers: { 'idempotent-replayed': 'true' } }),
    });
    await expect(a.book(ctx(), parcel)).rejects.toThrow(/cancelled booking IW123456/);
  });

  // InstaWorld replays the FIRST answer for a repeated key, so the body still says BOOKED for a parcel since cancelled.
  const replayed = (tracking: string) => ({ ...created({ tracking_number: tracking, status: { code: 'BOOKED' } }), headers: { 'idempotent-replayed': 'true' } });
  const events = (code: string, label: string) => ({ data: { data: [{ status: code, status_label: label, occurred_at: '2026-12-22T19:34:13+05:00' }], meta: { current_status: { code, label } } } });

  it('books again under a new key when the replayed parcel was cancelled since (a cancelled order is booked a second time)', async () => {
    let posts = 0;
    const a = insta({
      '/me': () => ({ data: brandMe([loc(812, 'Main')]) }),
      '/shipments/IW-DEAD/events': () => events('CANCELLED', 'Cancelled'),
      '/shipments': () => (++posts === 1 ? replayed('IW-DEAD') : created({ tracking_number: 'IW-NEW' })),
    });
    const r = await a.book(ctx(), parcel);
    expect(r.trackingNumber).toBe('IW-NEW');
    const keys = calls.filter((x) => x.method === 'POST').map((x) => x.headers['Idempotency-Key']);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe('ORD-11045');
    expect(keys[1]).toMatch(/^ORD-11045:.+/);
  });

  it('keeps a replayed parcel that is still live (a retry after a timeout must not make a second parcel)', async () => {
    const a = insta({
      '/me': () => ({ data: brandMe([loc(812, 'Main')]) }),
      '/shipments/IW-LIVE/events': () => events('BOOKED', 'Booked, awaiting pickup'),
      '/shipments': () => replayed('IW-LIVE'),
    });
    const r = await a.book(ctx(), parcel);
    expect(r.trackingNumber).toBe('IW-LIVE');
    expect(calls.filter((x) => x.method === 'POST')).toHaveLength(1);
  });

  it('keeps the replayed parcel when its status cannot be checked, rather than risking a second one', async () => {
    const a = insta({
      '/me': () => ({ data: brandMe([loc(812, 'Main')]) }),
      '/shipments/IW-X/events': () => ({ status: 500, data: { error: { code: 'server_error', message: 'boom' } } }),
      '/shipments': () => replayed('IW-X'),
    });
    const r = await a.book(ctx(), parcel);
    expect(r.trackingNumber).toBe('IW-X');
    expect(calls.filter((x) => x.method === 'POST')).toHaveLength(1);
  });

  it('does not call a reply without a tracking number a failed booking', async () => {
    const a = insta({ '/me': () => ({ data: brandMe([loc(812, 'Main')]) }), '/shipments': () => ({ status: 201, data: { data: {} } }) });
    await expect(a.book(ctx(), parcel)).rejects.toThrow(/without a tracking number/);
  });
});

describe('InstaWorld tracking', () => {
  const events = {
    data: [
      { status: 'BOOKED', status_label: 'Booked', occurred_at: '2026-12-20T10:00:00+05:00', recorded_at: '2026-12-20T10:01:00+05:00' },
      { status: 'PICKED_UP', status_label: 'Picked up', occurred_at: '2026-12-20T15:00:00+05:00' },
      { status: 'OUT_FOR_DELIVERY', status_label: 'Out for delivery', occurred_at: '2026-12-21T09:00:00+05:00', courier_status_raw: 'Out for delivery' },
    ],
    meta: { tracking_number: 'IW1', current_status: { code: 'OUT_FOR_DELIVERY', group: 'in_transit', label: 'Out for delivery' } },
  };

  it('reads history and the current status', async () => {
    const a = insta({ '/shipments/IW1/events': () => ({ data: events }) });
    const r = await a.track(ctx(), 'IW1');
    expect(r.found).toBe(true);
    expect(r.status).toBe(ShipmentStatus.OUT_FOR_DELIVERY);
    expect(r.events.map((e) => e.status)).toEqual([ShipmentStatus.CREATED, ShipmentStatus.PICKED_UP, ShipmentStatus.OUT_FOR_DELIVERY]);
  });

  it('maps delivered and sets the delivery time', async () => {
    const a = insta({
      '/shipments/IW1/events': () => ({
        data: {
          data: [{ status: 'DELIVERED', status_label: 'Delivered', occurred_at: '2026-12-21T13:00:00+05:00' }],
          meta: { current_status: { code: 'DELIVERED', label: 'Delivered' } },
        },
      }),
    });
    const r = await a.track(ctx(), 'IW1');
    expect(r.status).toBe(ShipmentStatus.DELIVERED);
    expect(r.deliveredAt?.toISOString()).toBe('2026-12-21T08:00:00.000Z');
  });

  it('orders the history by when InstaWorld recorded each step, not by the courier\'s backdated time', async () => {
    const a = insta({
      '/shipments/IW1/events': () => ({
        data: {
          data: [
            { status: 'OUT_FOR_DELIVERY', status_label: 'Out for delivery', occurred_at: '2026-12-21T10:00:00Z', recorded_at: '2026-12-21T10:00:00Z' },
            { status: 'DELIVERY_ATTEMPT_FAILED', status_label: 'Delivery attempt failed', occurred_at: '2026-12-21T09:00:00Z', recorded_at: '2026-12-21T11:00:00Z' },
          ],
          meta: {},
        },
      }),
    });
    expect((await a.track(ctx(), 'IW1')).status).toBe(ShipmentStatus.DELIVERY_ATTEMPT_FAILED);
  });

  it.each([
    ['RTO_INITIATED', ShipmentStatus.RETURN_IN_PROGRESS],
    ['RTO_IN_TRANSIT', ShipmentStatus.RETURN_IN_PROGRESS],
    ['RTO_RECEIVED_AT_HUB', ShipmentStatus.RETURN_IN_PROGRESS],
    ['ACTION_REQUIRED', ShipmentStatus.ON_HOLD],
    ['CLAIM_IN_PROCESS', ShipmentStatus.ON_HOLD],
    ['CLAIM_APPROVED', ShipmentStatus.LOST_OR_DAMAGED],
    ['BOOKING_IN_PROCESS', ShipmentStatus.CREATED],
    ['RTO_RETURNED_TO_SHIPPER', ShipmentStatus.RETURNED],
    ['DELIVERY_ATTEMPT_FAILED', ShipmentStatus.DELIVERY_ATTEMPT_FAILED],
    ['CANCELLED', ShipmentStatus.CANCELLED],
    ['ON_HOLD', ShipmentStatus.ON_HOLD],
  ])('maps the public status %s', async (code, expected) => {
    const a = insta({ '/shipments/IW1/events': () => ({ data: { data: [], meta: { current_status: { code, label: code } } } }) });
    expect((await a.track(ctx(), 'IW1')).status).toBe(expected);
  });

  it('reports a parcel InstaWorld does not know as not found', async () => {
    const a = insta({ '/shipments/NOPE/events': () => ({ status: 404, data: { error: { code: 'not_found', message: 'not found', details: [], request_id: 'r' } } }) });
    const r = await a.track(ctx(), 'NOPE');
    expect(r.found).toBe(false);
  });

  it('tracks several parcels with one read each and keeps the order', async () => {
    const a = insta({ '/shipments/': (cfg) => ({ data: { data: [], meta: { current_status: { code: cfg.url.includes('A') ? 'DELIVERED' : 'BOOKED', label: '' } } } }) });
    const r = await a.trackMany(ctx(), ['A1', 'B2', 'A3']);
    expect(r.map((x) => x.status)).toEqual([ShipmentStatus.DELIVERED, ShipmentStatus.CREATED, ShipmentStatus.DELIVERED]);
    expect(calls).toHaveLength(3);
  });

  it('turns the rate limit into a message that says when to retry', async () => {
    const a = insta({ '/shipments/IW1/events': () => ({ status: 429, data: { error: { code: 'rate_limited', message: 'slow down', details: [], request_id: 'r' } }, headers: { 'retry-after': '30' } }) });
    await expect(a.track(ctx(), 'IW1')).rejects.toThrow(/rate limit.*retry after 30s/);
  });
});

describe('InstaWorld cancel and label', () => {
  it('cancels while the parcel is booked', async () => {
    const a = insta({ '/shipments/IW1/cancel': () => ({ data: { data: { status: { code: 'CANCELLED' } } } }) });
    const r = await a.cancel(ctx(), 'IW1');
    expect(r.ok).toBe(true);
    expect(calls[0].method).toBe('POST');
  });

  it('says so when the parcel was already picked up (409 shipment_not_cancellable)', async () => {
    const a = insta({ '/shipments/IW1/cancel': () => ({ status: 409, data: { error: { code: 'shipment_not_cancellable', message: 'Already picked up', details: [], request_id: 'r' } } }) });
    await expect(a.cancel(ctx(), 'IW1')).rejects.toThrow(/Already picked up.*shipment_not_cancellable/);
  });

  it('returns the AWB PDF', async () => {
    const a = insta({ '/shipments/IW1/awb': () => ({ data: Buffer.from('%PDF-1.7 fake') }) });
    const r = await a.getLabel(ctx(), 'IW1');
    expect(r.contentType).toBe('application/pdf');
  });

  it('shows awb_unavailable instead of a broken PDF', async () => {
    const a = insta({ '/shipments/IW1/awb': () => ({ status: 502, data: Buffer.from(JSON.stringify({ error: { code: 'awb_unavailable', message: 'AWB could not be rendered', details: [], request_id: 'r' } })) }) });
    await expect(a.getLabel(ctx(), 'IW1')).rejects.toThrow(/AWB could not be rendered/);
  });
});

describe('InstaWorld account checks', () => {
  it('rejects a key without the read scope', async () => {
    const a = insta({ '/me': () => ({ data: { data: { credential: { type: 'brand', scopes: ['shipments:write'] }, locations: [] } } }) });
    await expect(a.verifyCredentials(ctx())).rejects.toThrow(/shipments:read/);
  });

  it('rejects a location the key cannot see and lists the ones it can', async () => {
    const a = insta({ '/me': () => ({ data: brandMe([loc(1, 'Lahore')]) }) });
    const c: any = ctx();
    c.credentials.locationId = '9';
    await expect(a.verifyCredentials(c)).rejects.toThrow(/locationId 9 is not visible.*1 \(Lahore\)/);
  });

  it('explains a rejected key (including the old v1 location key)', async () => {
    const a = insta({ '/me': () => ({ status: 401, data: { error: { code: 'invalid_api_key', message: 'bad', details: [], request_id: 'r' } } }) });
    await expect(a.verifyCredentials(ctx())).rejects.toThrow(/Unauthorized.*v2 key/);
  });
});
