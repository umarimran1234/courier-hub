/** M&P features through the real app. Same requirements as booking-safety.e2e.ts; courier HTTP is stubbed. */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AddressInfo } from 'net';
import { CourierHttp } from '../../src/couriers/http-client';
import { CourierError } from '../../src/couriers/courier.errors';

const { TEST_DATABASE_URL, TEST_REDIS_URL } = process.env;
if (!TEST_DATABASE_URL || !TEST_REDIS_URL) throw new Error('Set TEST_DATABASE_URL and TEST_REDIS_URL to throwaway instances');
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.REDIS_URL = TEST_REDIS_URL;
process.env.ADMIN_KEY = 'admin-test-key';
process.env.ENCRYPTION_KEY = 'b'.repeat(64);
process.env.SYNC_ENABLED = 'false';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { AppModule } = require('../../src/app.module');

interface Parcel { cn: string; ref: string; cod: number; phone: string; status: string }

/** The fake M&P: what it holds, and whether the booking reply gets lost. */
const mp = { parcels: [] as Parcel[], lose: 'nothing' as 'nothing' | 'reply-after-booking' | 'request', n: 0, replies: [] as any[] };

async function fake(cfg: any): Promise<any> {
  const name = String(cfg.url).split('/').pop()!;
  const reply = (data: any) => ({ status: 200, data, headers: {} });
  switch (name) {
    case 'GetAccounts': return reply({ isSucces: true, locationList: [{ AccountNo: 'X1' }] });
    case 'Get_locations': return reply({ isSucces: true, locationList: [{ locationID: 1 }] });
    case 'GetSubAccounts': return reply({ isSucces: true, locationList: [{ subAccountId: 7 }] });
    case 'GetSubAccountLocations': return reply({ isSucces: true, locationList: [{ locationID: 41 }] });
    case 'Get_Cities_All': return reply([{ City: ['Lahore'] }]);
    case 'InsertBookingData': {
      if (cfg.data.consigneeName === 'Refuse Me') return reply([{ isSuccess: 'false', message: 'COD not allowed' }]);
      const cn = `MNP-${Date.now()}-${++mp.n}`;
      if (mp.lose !== 'request') mp.parcels.push({ cn, ref: cfg.data.custRefNo, cod: cfg.data.codAmount, phone: cfg.data.consigneeMobNo, status: 'Booked' });
      if (mp.lose !== 'nothing') throw new CourierError('MNP', 'Network error: ECONNABORTED', { retriable: true });
      return reply([{ isSuccess: 'true', orderReferenceId: cn }]);
    }
    case 'InsertBulkBookingData': {
      const list = (cfg.data.BulkConsignmentList as any[]).map((item) => {
        if (item.consigneeName === 'Refuse Me') return { orderRefNum: item.custRefNo, success: false, message: 'COD not allowed' };
        const cn = `MNP-${Date.now()}-${++mp.n}`;
        mp.parcels.push({ cn, ref: item.custRefNo, cod: item.codAmount, phone: item.consigneeMobNo, status: 'Booked' });
        return { orderRefNum: item.custRefNo, success: true, message: cn };
      });
      return reply([{ isSuccess: true, message: 'Success; Details can be seen in OrderReferenceList', orderReferenceIdList: list }]);
    }
    case 'CN_Detail_Customer_Order_No':
      return reply([{ isSuccess: true, Details: mp.parcels.filter((p) => p.ref === cfg.data.CustomerOrderRef).map((p) => ({ consignmentNumber: p.cn, CustomerOrderNo: p.ref, CODAmount: p.cod, consigneePhoneNo: p.phone.slice(1) })) }]);
    case 'Bulk_Consignment_Tracking_New':
      return reply([{ isSuccess: 'true', tracking_Details: mp.parcels.filter((p) => cfg.data.Consignments.includes(p.cn)).map((p) => ({ ConsignmentNumber: p.cn, CNTrackingDetail: [{ TrackingStatus: p.status, TransactionTime: '12/18/2026 10:00:00' }] })) }]);
    case 'VoidConsignment': return reply([{ isSuccess: true, orderReferenceIdList: [{ consignmentNumber: cfg.data.consignmentNumberList[0], success: true, message: 'CN marked void' }] }]);
    case 'GetProofOfDelivery': return reply({ isSuccess: true, proofOfDeliveryList: { ReceivedBy: 'Waqar' } });
    case 'GetShipperAdvices': return reply([{ isSuccess: true, Details: [{ CONSIGNMENTNUMBER: mp.parcels[0]?.cn, PENDINGREASON: 'Refused to Received' }] }]);
    case 'CloseShipperAdvice': mp.replies.push(cfg.params); return reply([{ isSuccess: true, message: 'Success' }]);
    case 'Payment_Report': return reply([{ isSuccess: true, Details: [{ PaymentID: 'P1', RRAmount: 100, InvoiceAmount: 10, NetPayable: 90 }] }]);
    default: throw new Error(`unrouted ${cfg.url}`);
  }
}

describe('M&P e2e', () => {
  let app: INestApplication;
  let base: string;

  const call = async (method: string, path: string, key?: string, body?: unknown) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (key) headers['x-api-key'] = key;
    else headers['x-admin-key'] = 'admin-test-key';
    const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined };
  };

  const merchant = async () => {
    const t = (await call('POST', '/v1/admin/tenants', undefined, { name: 'm' })).json;
    const acc = await call('POST', '/v1/accounts', t.apiKey, { courier: 'MNP', credentials: { username: 'u', password: 'p', accountNo: 'X1' } });
    expect(acc.status).toBe(201);
    return t.apiKey as string;
  };

  const order = (orderRef: string, extra: Record<string, unknown> = {}, name = 'Ali Khan') => ({
    courier: 'MNP', orderRef, codAmount: 2500, consignee: { name, phone: '03001234567', address: 'House 1 Street 2', city: 'Lahore' }, ...extra,
  });

  beforeAll(async () => {
    jest.spyOn(CourierHttp.prototype, 'request').mockImplementation(fake as any);
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.listen(0);
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    mp.parcels = [];
    mp.replies = [];
    mp.lose = 'nothing';
  });

  it('a lost booking reply is settled by itself when M&P has the parcel', async () => {
    const key = await merchant();
    mp.lose = 'reply-after-booking';
    const res = await call('POST', '/v1/shipments', key, order('#A1'));
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ trackingNumber: mp.parcels[0].cn, orderRef: '#A1', status: 'CREATED' });
    expect((await call('GET', '/v1/bookings/unconfirmed', key)).json.items).toEqual([]);
    expect(mp.parcels).toHaveLength(1);
  });

  it('stays unconfirmed when M&P shows nothing, and "check" picks it up later', async () => {
    const key = await merchant();
    mp.lose = 'request';
    const first = await call('POST', '/v1/shipments', key, order('#A2'));
    expect(first.json.code).toBe('BOOKING_UNCONFIRMED');
    const path = `/v1/bookings/${first.json.bookingId}`;
    expect((await call('POST', `${path}/check`, key)).json.state).toBe('UNKNOWN');

    // It turns up: "not booked" is now refused, and check saves it.
    mp.parcels.push({ cn: `LATE-${Date.now()}`, ref: '#A2', cod: 2500, phone: '03001234567', status: 'Booked' });
    const release = await call('POST', `${path}/resolve`, key, { notBooked: true });
    expect(release.status).toBe(409);
    expect(release.json.message).toContain('shows parcel');
    expect((await call('POST', `${path}/check`, key)).json).toMatchObject({ state: 'BOOKED', shipment: { orderRef: '#A2' } });
  });

  it.each([
    ['another COD amount', { cod: 999 }],
    ['another phone', { phone: '03009999999' }],
    ['already delivered (an old order with the same number)', { status: 'DELIVERED' }],
    ['voided', { status: 'CN marked void' }],
  ])('does not take a parcel with %s', async (_name, difference) => {
    const key = await merchant();
    mp.lose = 'request';
    mp.parcels.push({ cn: `OLD-${Date.now()}-${++mp.n}`, ref: '#A3', cod: 2500, phone: '03001234567', status: 'Booked', ...difference });
    expect((await call('POST', '/v1/shipments', key, order('#A3'))).json.code).toBe('BOOKING_UNCONFIRMED');
  });

  it('does not guess between two matching parcels', async () => {
    const key = await merchant();
    mp.lose = 'reply-after-booking';
    mp.parcels.push({ cn: `TWIN-${Date.now()}`, ref: '#A4', cod: 2500, phone: '03001234567', status: 'Booked' });
    expect((await call('POST', '/v1/shipments', key, order('#A4'))).json.code).toBe('BOOKING_UNCONFIRMED');
  });

  it('books many orders and reports each one', async () => {
    const key = await merchant();
    const res = await call('POST', '/v1/shipments/bulk', key, { items: [order('#B1'), order('#B2', {}, 'Refuse Me'), order('#B1'), order('#B3')] });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ booked: 2, failed: 2 });
    expect(res.json.results.map((r: any) => r.ok)).toEqual([true, false, false, true]);
    expect(res.json.results[1].error.message).toContain('COD not allowed');
    expect(res.json.results[2].error.statusCode).toBe(409);
    expect(mp.parcels).toHaveLength(2);
    expect((await call('POST', '/v1/shipments/bulk', key, { items: [] })).status).toBe(400);
    expect((await call('POST', '/v1/shipments/bulk', key, { items: Array.from({ length: 26 }, (_, i) => order(`#C${i}`)) })).status).toBe(400);
  });

  const page = async (path: string, key: string) => {
    const res = await fetch(base + path, { headers: { 'x-api-key': key } });
    return { status: res.status, type: res.headers.get('content-type'), csp: res.headers.get('content-security-policy'), text: await res.text() };
  };

  it('prints labels for one parcel or many', async () => {
    const key = await merchant();
    const other = await merchant();
    const booked = await call('POST', '/v1/shipments/bulk', key, { items: [order('#L1', { pieces: 2 }), order('#L2'), order('#L3')] });
    const [a, b, c] = booked.json.results.map((r: any) => r.shipment);

    const one = await page(`/v1/shipments/${a.id}/label`, key);
    expect(one.status).toBe(200);
    expect(one.type).toContain('text/html');
    expect(one.csp).toContain("default-src 'none'");
    for (const part of [a.trackingNumber, 'House 1 Street 2', '03001234567', 'COD: Rs 2,500', 'Pieces: 2', '#L1', '<svg']) expect(one.text).toContain(part);
    expect((await page(`/v1/shipments/${a.id}/label`, other)).status).toBe(404);

    expect((await call('POST', `/v1/shipments/${c.id}/cancel`, key)).status).toBe(201);
    expect((await page(`/v1/shipments/${c.id}/label`, key)).status).toBe(400);
    const many = await call('POST', '/v1/shipments/labels', key, { ids: [b.id, c.id, a.id, 'nope', b.id] });
    expect(many.json.printed).toEqual([b.id, a.id]);
    expect(many.json.skipped.map((x: any) => x.id)).toEqual([c.id, 'nope']);
    expect(many.json.html.match(/<section class="label">/g)).toHaveLength(2);
    expect(many.json.html.indexOf(b.trackingNumber)).toBeLessThan(many.json.html.indexOf(a.trackingNumber));
    expect((await call('POST', '/v1/shipments/labels', other, { ids: [a.id] })).json).toMatchObject({ printed: [], html: null });
  });

  it('a booking confirmed after a timeout can still be labelled', async () => {
    const key = await merchant();
    mp.lose = 'reply-after-booking';
    const booked = (await call('POST', '/v1/shipments', key, order('#L4'))).json;
    expect((await page(`/v1/shipments/${booked.id}/label`, key)).text).toContain('House 1 Street 2');
  });

  it('connects with username and password only', async () => {
    const t = (await call('POST', '/v1/admin/tenants', undefined, { name: 'm' })).json;
    const login = { username: 'u', password: 'p' };
    const found = await call('POST', '/v1/accounts/discover', t.apiKey, { courier: 'MNP', credentials: login });
    expect(found.json.accounts).toMatchObject([{ accountNo: 'X1', subAccounts: [{ id: '7', locations: [{ id: '41' }] }] }]);
    expect((await call('GET', '/v1/accounts', t.apiKey)).json).toEqual([]);
    expect((await call('POST', '/v1/accounts', t.apiKey, { courier: 'MNP', credentials: login })).status).toBe(201);
    expect((await call('GET', '/v1/couriers/mnp/account-info', t.apiKey)).json.bookingDefaults).toMatchObject({ accountNo: 'X1', subAccountId: 7, locationId: '41' });
    expect((await call('POST', '/v1/accounts/discover', t.apiKey, { courier: 'POSTEX', credentials: {} })).status).toBe(400);
    expect((await call('POST', '/v1/accounts', t.apiKey, { courier: 'MNP', label: 'x', credentials: { username: 'u' } })).status).toBe(400);
  });

  it('loadsheet: make, find, print, undo', async () => {
    const key = await merchant();
    const other = await merchant();
    const booked = await call('POST', '/v1/shipments/bulk', key, { items: [order('#S1'), order('#S2', { pieces: 2 }), order('#S3')] });
    const [a, b, c] = booked.json.results.map((r: any) => r.shipment);

    const sheet = await call('POST', '/v1/loadsheets', key, { courier: 'MNP', shipmentIds: [a.id, b.id, 'nope'], riderName: 'Aslam', riderCode: 'R-7' });
    expect(sheet.status).toBe(201);
    expect(sheet.json).toMatchObject({ count: 2, totalCod: 5000, skipped: [{ id: 'nope' }] });
    expect(sheet.json.reference).toMatch(/^LS-\d{8}-[A-Z0-9]{6}$/);

    // "everything waiting" takes only what isn't on a sheet yet
    const rest = await call('POST', '/v1/loadsheets', key, { courier: 'MNP' });
    expect(rest.json).toMatchObject({ count: 1 });
    expect((await call('POST', '/v1/loadsheets', key, { courier: 'MNP' })).status).toBe(400);
    expect((await call('POST', '/v1/loadsheets', key, { courier: 'MNP', shipmentIds: [c.id] })).json.skipped).toMatchObject([{ reason: 'Already on a loadsheet' }]);

    const printed = await page(`/v1/loadsheets/${sheet.json.id}`, key);
    expect(printed.type).toContain('text/html');
    expect(printed.csp).toContain("default-src 'none'");
    for (const part of [a.trackingNumber, b.trackingNumber, 'Aslam', 'R-7', 'X1', 'Total: 2 parcel(s)', '5,000']) expect(printed.text).toContain(part);
    expect(printed.text).not.toContain(c.trackingNumber);

    const today = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);
    expect((await call('GET', `/v1/loadsheets?from=${today}&to=${today}`, key)).json.items).toHaveLength(2);
    expect((await call('GET', '/v1/loadsheets?from=19/12/2026', key)).status).toBe(400);
    expect((await page(`/v1/loadsheets/${sheet.json.id}`, other)).status).toBe(404);
    expect((await call('GET', '/v1/loadsheets', other)).json.items).toEqual([]);

    await call('POST', `/v1/shipments/${a.id}/cancel`, key);
    const after = await page(`/v1/loadsheets/${sheet.json.id}`, key);
    expect(after.text).toContain('CANCELLED: do not hand over');
    expect(after.text).toContain('Total: 1 parcel(s)');

    expect((await call('DELETE', `/v1/loadsheets/${sheet.json.id}`, key)).status).toBe(200);
    expect((await call('POST', '/v1/loadsheets', key, { courier: 'MNP' })).json).toMatchObject({ count: 1 });

    // once M&P has a parcel, its sheet is kept
    mp.parcels.forEach((p) => (p.status = 'DELIVERED'));
    await call('POST', `/v1/shipments/${c.id}/refresh`, key);
    expect((await call('DELETE', `/v1/loadsheets/${rest.json.id}`, key)).status).toBe(409);
  });

  it('serves proof of delivery, shipper advice and payouts', async () => {

    const key = await merchant();
    const booked = (await call('POST', '/v1/shipments', key, order('#D1'))).json;
    expect((await call('GET', `/v1/shipments/${booked.id}/proof-of-delivery`, key)).json.proofOfDelivery).toEqual({ ReceivedBy: 'Waqar' });

    expect((await call('GET', '/v1/couriers/mnp/shipper-advices', key)).json).toMatchObject({ count: 1, items: [{ trackingNumber: booked.trackingNumber }] });
    const path = `/v1/couriers/mnp/shipper-advices/${booked.trackingNumber}`;
    expect((await call('POST', path, key, { action: 'DESTROY' })).status).toBe(400);
    expect((await call('POST', path, key, { action: 'RETURN' })).status).toBe(200);
    expect(mp.replies).toMatchObject([{ consignment: booked.trackingNumber, adviceoption: 2 }]);

    const payouts = await call('GET', '/v1/couriers/mnp/settlements?from=2026-12-01&to=2026-12-19&locationId=41', key);
    expect(payouts.json.meta).toMatchObject({ count: 1, totalNetPayable: 90 });
    expect((await call('GET', '/v1/couriers/mnp/settlements?from=2026-12-01&to=2026-12-19&locationId=5', key)).status).toBe(422);
    expect((await call('GET', '/v1/couriers/postex/shipper-advices', key)).status).toBe(400);
  });
});
