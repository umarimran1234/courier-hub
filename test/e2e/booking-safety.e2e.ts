/**
 * Booking safety end to end: real Nest app, Postgres and Redis; courier HTTP is stubbed.
 * Needs TEST_DATABASE_URL (a throwaway database with migrations applied) and TEST_REDIS_URL.
 * The names are separate from DATABASE_URL on purpose, so the tests can't write to the database in .env by accident.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AddressInfo } from 'net';
import { PrismaClient } from '@prisma/client';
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

/** What the fake couriers do next, and what they were asked. */
const courier = {
  n: 0,
  booking: 'ok' as 'ok' | 'timeout' | 'refuse' | 'slow' | 'preflight-timeout',
  forcedNumber: undefined as string | undefined,
  known: new Set<string>(),
  bookings: 0,
  voidedFrom: [] as string[],
  paymentLogins: [] as string[],
  badPassword: 'wrong',
};

const timeout = () => new CourierError('X', 'Network error: ECONNABORTED', { retriable: true });

async function fake(cfg: any): Promise<any> {
  const u: string = cfg.url;
  const reply = (data: any, status = 200) => ({ status, data, headers: {} });
  const password = cfg.params?.password ?? cfg.data?.password ?? cfg.data?.Password;
  if (password === courier.badPassword) return reply({ isSuccess: false, message: 'Invalid password' });

  // PostEx
  if (u === '/v2/get-operational-city') return reply({ statusCode: '200', dist: [] });
  if (u === '/v3/create-order') {
    courier.bookings++;
    if (courier.booking === 'timeout') throw timeout();
    if (courier.booking === 'refuse') return reply({ statusCode: '400', statusMessage: 'Invalid city' });
    if (courier.booking === 'slow') await new Promise((r) => setTimeout(r, 300));
    const tn = courier.forcedNumber ?? `CX-${Date.now()}-${++courier.n}`;
    courier.known.add(tn);
    return reply({ statusCode: '200', dist: { trackingNumber: tn } });
  }
  if (u.startsWith('/v1/track-order/')) {
    const tn = decodeURIComponent(u.split('/').pop()!);
    if (!courier.known.has(tn)) return reply({ statusCode: '400', statusMessage: 'No order found' });
    return reply({ statusCode: '200', dist: { trackingNumber: tn, transactionStatus: 'Out for Delivery' } });
  }
  if (u === '/v1/cancel-order') return reply({ statusCode: '200' });

  // M&P
  if (u.includes('GetAccounts')) return reply({ isSuccess: true, locationList: [{ AccountNo: 'X1' }, { AccountNo: 'X2' }] });
  if (u.includes('Get_locations')) return reply({ isSuccess: true, locationList: [{ locationID: 1, locationName: 'A' }, { locationID: 2, locationName: 'B' }] });
  if (u.includes('GetSubAccounts')) return reply({ isSuccess: true, locationList: [{ subAccountId: 7 }] });
  if (u.includes('Get_Cities_All')) {
    if (courier.booking === 'preflight-timeout') throw timeout();
    return reply({ isSuccess: true, City: ['Lahore'] });
  }
  if (u.includes('InsertBookingData')) {
    courier.bookings++;
    return reply({ isSuccess: true, orderReferenceId: `MNP-${Date.now()}-${++courier.n}` });
  }
  if (u.includes('VoidConsignment')) {
    courier.voidedFrom.push(String(cfg.data.locationID));
    return reply({ isSuccess: true });
  }
  if (u.includes('Bulk_Consignment_Tracking')) {
    courier.paymentLogins.push(cfg.data.Password);
    return reply({ isSuccess: true, tracking_Details: cfg.data.Consignments.map((tn: string) => ({ ConsignmentNumber: tn, CODAmount: '2500', CNTrackingDetail: [{ TrackingStatus: 'DELIVERED', TransactionTime: '12/18/2026 10:00:00' }] })) });
  }
  if (u.includes('GetProofOfDelivery')) return reply({ isSuccess: true, proofOfDeliveryList: [] });
  throw new Error(`unrouted ${u}`);
}

describe('booking safety e2e', () => {
  let app: INestApplication;
  let base: string;
  let db: PrismaClient;

  const call = async (method: string, path: string, key?: string, body?: unknown) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (key) headers['x-api-key'] = key;
    else headers['x-admin-key'] = 'admin-test-key';
    const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined };
  };

  const MNP_CREDS = { username: 'u', password: 'secret-1', accountNo: 'X1' };

  /** A new merchant with PostEx and M&P connected. */
  const merchant = async () => {
    const t = (await call('POST', '/v1/admin/tenants', undefined, { name: 'm' })).json;
    const postex = await call('POST', '/v1/accounts', t.apiKey, { courier: 'POSTEX', credentials: { token: 'tok' } });
    const mnp = await call('POST', '/v1/accounts', t.apiKey, { courier: 'MNP', credentials: MNP_CREDS });
    expect([postex.status, mnp.status]).toEqual([201, 201]);
    return { id: t.id as string, key: t.apiKey as string, postex: postex.json.id as string, mnp: mnp.json.id as string };
  };

  const order = (orderRef: string, extra: Record<string, unknown> = {}) => ({
    courier: 'POSTEX', orderRef, codAmount: 2500, consignee: { name: 'Ali Khan', phone: '03001234567', address: 'House 1 Street 2', city: 'Lahore' }, ...extra,
  });

  beforeAll(async () => {
    jest.spyOn(CourierHttp.prototype, 'request').mockImplementation(fake as any);
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.listen(0);
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    db = new PrismaClient();
  });

  afterAll(async () => {
    await db.$disconnect();
    await app.close();
  });

  beforeEach(() => {
    courier.booking = 'ok';
    courier.forcedNumber = undefined;
    courier.bookings = 0;
    courier.voidedFrom = [];
    courier.paymentLogins = [];
  });

  // ---------------------------------------------------------------- 1. timeouts

  it('a timed-out booking blocks a second one until it is confirmed by tracking number', async () => {
    const m = await merchant();
    const other = await merchant();
    courier.booking = 'timeout';
    const first = await call('POST', '/v1/shipments', m.key, order('#1'));
    expect(first.status).toBe(409);
    expect(first.json).toMatchObject({ code: 'BOOKING_UNCONFIRMED', retriable: false });

    courier.booking = 'ok';
    for (const extra of [{}, { allowDuplicate: true }]) {
      const again = await call('POST', '/v1/shipments', m.key, order('#1', extra));
      expect(again.status).toBe(409);
      expect(again.json.bookingId).toBe(first.json.bookingId);
    }
    expect(courier.bookings).toBe(1);

    const path = `/v1/bookings/${first.json.bookingId}/resolve`;
    expect((await call('GET', '/v1/bookings/unconfirmed', m.key)).json.items).toMatchObject([{ orderRef: '#1', codAmount: 2500 }]);
    expect((await call('GET', '/v1/bookings/unconfirmed', other.key)).json.items).toEqual([]);
    expect((await call('POST', path, other.key, { notBooked: true })).status).toBe(404);
    expect((await call('POST', path, m.key, {})).status).toBe(400);
    expect((await call('POST', path, m.key, { trackingNumber: 'CX-unknown' })).status).toBe(400);

    courier.known.add('CX-found-in-portal');
    const done = await call('POST', path, m.key, { trackingNumber: 'CX-found-in-portal' });
    expect(done.status).toBe(200);
    expect(done.json.shipment).toMatchObject({ trackingNumber: 'CX-found-in-portal', orderRef: '#1', codAmount: 2500, status: 'OUT_FOR_DELIVERY' });
    expect((await call('GET', '/v1/bookings/unconfirmed', m.key)).json.items).toEqual([]);
    expect((await call('POST', path, m.key, { notBooked: true })).status).toBe(409);
    expect((await call('POST', '/v1/shipments', m.key, order('#1'))).json.message).toContain('already booked');
    expect(courier.bookings).toBe(1);
  });

  it('"nothing was booked" releases the order', async () => {
    const m = await merchant();
    courier.booking = 'timeout';
    const first = await call('POST', '/v1/shipments', m.key, order('#2'));
    expect((await call('POST', `/v1/bookings/${first.json.bookingId}/resolve`, m.key, { notBooked: true })).status).toBe(200);
    courier.booking = 'ok';
    expect((await call('POST', '/v1/shipments', m.key, order('#2'))).status).toBe(201);
  });

  it('a clear refusal, or a failure before anything is sent, can be booked again at once', async () => {
    const m = await merchant();
    courier.booking = 'refuse';
    expect((await call('POST', '/v1/shipments', m.key, order('#3'))).status).toBe(422);
    courier.booking = 'preflight-timeout';
    const pre = await call('POST', '/v1/shipments', m.key, order('#4', { courier: 'MNP', pickupAddressCode: '1' }));
    expect(pre.status).toBe(503);
    courier.booking = 'ok';
    expect((await call('POST', '/v1/shipments', m.key, order('#3'))).status).toBe(201);
    expect((await call('GET', '/v1/bookings/unconfirmed', m.key)).json.items).toEqual([]);
  });

  it('two requests for one order at the same moment reach the courier once', async () => {
    const m = await merchant();
    courier.booking = 'slow';
    const both = await Promise.all([1, 2].map(() => call('POST', '/v1/shipments', m.key, order('#5'))));
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(courier.bookings).toBe(1);
  });

  it('a request that died mid-booking is offered for checking once stale', async () => {
    const m = await merchant();
    const row = await db.bookingAttempt.create({
      data: { tenantId: m.id, accountId: m.postex, courier: 'POSTEX', orderRef: '#6', lockKey: `${m.id}:POSTEX:#6`, details: { codAmount: 1, consigneeName: 'A', consigneePhone: '0', city: 'Lahore' } },
    });
    expect((await call('GET', '/v1/bookings/unconfirmed', m.key)).json.items).toEqual([]);
    expect((await call('POST', `/v1/bookings/${row.id}/resolve`, m.key, { notBooked: true })).status).toBe(409);
    await db.bookingAttempt.update({ where: { id: row.id }, data: { updatedAt: new Date(Date.now() - 3600_000) } });
    expect((await call('GET', '/v1/bookings/unconfirmed', m.key)).json.items).toHaveLength(1);
    expect((await call('POST', '/v1/shipments', m.key, order('#6'))).json.code).toBe('BOOKING_UNCONFIRMED');
  });

  it('a booking the courier accepted but we could not save stays locked, with its tracking number', async () => {
    const m = await merchant();
    courier.forcedNumber = `CX-SAME-${Date.now()}`;
    expect((await call('POST', '/v1/shipments', m.key, order('#7a'))).status).toBe(201);
    // the same tracking number again can't be stored (unique), which stands in for any failed save
    const second = await call('POST', '/v1/shipments', m.key, order('#7b'));
    expect(second.json).toMatchObject({ saved: false, trackingNumber: courier.forcedNumber });
    expect((await call('POST', '/v1/shipments', m.key, order('#7b'))).json).toMatchObject({ code: 'BOOKING_UNCONFIRMED', trackingNumber: courier.forcedNumber });
    expect(courier.bookings).toBe(2);
  });

  // ---------------------------------------------------------------- 2. M&P cancel

  it('M&P cancel voids from the location the parcel was booked from', async () => {
    const m = await merchant();
    const booked = await call('POST', '/v1/shipments', m.key, order('#8', { courier: 'MNP', pickupAddressCode: '2' }));
    expect(booked.status).toBe(201);
    expect(booked.json.courierMeta).toBeUndefined();
    const cancel = await call('POST', `/v1/shipments/${booked.json.id}/cancel`, m.key);
    expect(cancel.status).toBe(201);
    expect(courier.voidedFrom).toEqual(['2']);

    const again = await call('POST', '/v1/shipments', m.key, order('#8b', { courier: 'MNP', pickupAddressCode: '2' }));
    await call('POST', `/v1/shipments/${again.json.id}/cancel`, m.key, { pickupAddressCode: '1' });
    expect(courier.voidedFrom).toEqual(['2', '1']);
  });

  // ---------------------------------------------------------------- 3. deleting an account

  it('deleting an account keeps its history, erases its credentials and lets the merchant reconnect', async () => {
    const m = await merchant();
    const booked = (await call('POST', '/v1/shipments', m.key, order('#9', { courier: 'MNP', pickupAddressCode: '1' }))).json;
    expect((await call('DELETE', `/v1/accounts/${m.mnp}`, m.key)).status).toBe(409); // still in progress
    await call('POST', `/v1/shipments/${booked.id}/refresh`, m.key); // delivered
    const token = (await db.courierAccount.findUniqueOrThrow({ where: { id: m.mnp } })).webhookToken;
    expect((await call('DELETE', `/v1/accounts/${m.mnp}`, m.key)).status).toBe(200);

    expect((await call('GET', `/v1/shipments/${booked.id}`, m.key)).json).toMatchObject({ codAmount: 2500, status: 'DELIVERED' });
    expect((await call('GET', '/v1/accounts', m.key)).json.map((a: any) => a.courier)).toEqual(['POSTEX']);
    expect((await call('POST', `/v1/accounts/${m.mnp}/verify`, m.key)).status).toBe(404);
    expect((await call('POST', `/v1/webhooks/mnp/${token}`, m.key, {})).status).toBe(404);
    const row = await db.courierAccount.findUniqueOrThrow({ where: { id: m.mnp } });
    expect(row.deletedAt).not.toBeNull();
    expect(row.credentialsEnc).not.toContain('secret-1');
    expect((await call('GET', `/v1/shipments/${booked.id}/payment-status`, m.key)).status).toBe(404); // nothing connected

    const re = await call('POST', '/v1/accounts', m.key, { courier: 'MNP', credentials: { ...MNP_CREDS, password: 'secret-2' } });
    expect(re.status).toBe(201); // same label is free again
    courier.paymentLogins = [];
    expect((await call('GET', `/v1/shipments/${booked.id}/payment-status`, m.key)).json).toMatchObject({ codAmount: '2500' });
    expect(courier.paymentLogins).toEqual(['secret-2']);
  });

  it('an account without shipments is really deleted, and deleting a whole merchant still works', async () => {
    const m = await merchant();
    expect((await call('DELETE', `/v1/accounts/${m.mnp}`, m.key)).status).toBe(200);
    expect(await db.courierAccount.findUnique({ where: { id: m.mnp } })).toBeNull();
    await call('POST', '/v1/shipments', m.key, order('#10'));
    await expect(db.courierAccount.delete({ where: { id: m.postex } })).rejects.toThrow(); // the database refuses too
    await db.tenant.delete({ where: { id: m.id } });
    expect(await db.shipment.count({ where: { tenantId: m.id } })).toBe(0);
  });

  // ---------------------------------------------------------------- 4. changing credentials

  it('updates credentials only when the courier accepts them', async () => {
    const m = await merchant();
    const patch = (body: unknown) => call('PATCH', `/v1/accounts/${m.mnp}`, m.key, body);
    const stored = async () => (await db.courierAccount.findUniqueOrThrow({ where: { id: m.mnp } })).credentialsEnc;
    const before = await stored();

    expect((await patch({ credentials: { password: courier.badPassword } })).status).toBe(400);
    expect((await patch({ credentials: { accountNo: 'X2' } })).json.message).toContain("can't be changed");
    expect((await patch({ credentials: { username: '' } })).json.message).toContain('Missing credential fields');
    expect((await patch({ credentials: { baseUrl: 'https://elsewhere.example' } })).json.message).toContain('every credential again');
    expect((await patch({})).status).toBe(400);
    expect(await stored()).toBe(before);

    const ok = await patch({ credentials: { password: 'secret-9' } });
    expect(ok.status).toBe(200);
    expect(JSON.stringify(ok.json)).not.toContain('secret-9');
    const booked = (await call('POST', '/v1/shipments', m.key, order('#11', { courier: 'MNP', pickupAddressCode: '1' }))).json;
    courier.paymentLogins = [];
    await call('GET', `/v1/shipments/${booked.id}/payment-status`, m.key);
    expect(courier.paymentLogins).toEqual(['secret-9']);

    expect((await patch({ active: false })).json.active).toBe(false);
    expect((await patch({ active: true })).json.active).toBe(true);
  });
});
