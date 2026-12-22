/** Leopards through the real app. Same requirements as booking-safety.e2e.ts; courier HTTP is stubbed. */
import { NestExpressApplication } from '@nestjs/platform-express';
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
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { configureApp } = require('../../src/app.setup');

const lcs = { n: 0, parcels: [] as any[], lose: '' as '' | 'book' | 'sheet', refuseSheet: false, sheets: 0 };

async function fake(cfg: any): Promise<any> {
  const reply = (data: any) => ({ status: 200, data, headers: {} });
  const lost = () => new CourierError('LEOPARDS', 'Network error: ECONNABORTED', { retriable: true });
  switch (cfg.url.split('/')[0]) {
    case 'getAllCities': return reply(cfg.data.api_key === 'good' ? { status: 1, error: '0', city_list: [{ id: 789, name: 'Lahore' }] } : { status: 0, error: 'Invalid API Key' });
    case 'bookPacket': {
      const cn = `LE${Date.now()}${++lcs.n}`;
      lcs.parcels.push({ cn, ref: cfg.data.booked_packet_order_id, cod: cfg.data.booked_packet_collect_amount, phone: cfg.data.consignment_phone });
      if (lcs.lose === 'book') throw lost();
      return reply({ status: 1, error: 0, track_number: cn, slip_link: `https://lcs.test/slip/${cn}` });
    }
    case 'trackBookedPacket':
      return reply({ status: 1, error: 0, packet_list: lcs.parcels.filter((p) => cfg.data.track_numbers.includes(p.cn)).map((p) => ({ track_number: p.cn, booked_packet_status: 'Pickup Request not Send' })) });
    case 'getShipmentDetailsByOrderID':
      return reply({ status: 1, error: '', data: lcs.parcels.filter((p) => cfg.data.shipment_order_id.includes(p.ref)).map((p) => ({ track_number: p.cn, booked_packet_order_id: p.ref, booked_packet_collect_amount: String(p.cod), consignment_phone: p.phone })) });
    case 'generateLoadSheet':
      if (lcs.refuseSheet) return reply({ status: 0, error: { [cfg.data.cn_numbers[0]]: 'not allowed' } });
      lcs.sheets++;
      if (lcs.lose === 'sheet') throw lost();
      return reply({ status: '1', error: 'null', load_sheet_id: 5000 + lcs.sheets });
    case 'downloadLoadSheet': return reply(Buffer.from('%PDF-1.4 sheet'));
    case 'getPaymentDetails': return reply({ status: 1, error: '0', payment_list: [{ booked_packet_cn: cfg.params.cn_numbers, status: 'Paid', invoice_cheque_no: 'CH1' }] });
    case 'getShippingCharges': return reply({ status: 1, error: '0', data: [] });
    case 'getInvoices': return reply({ status: 1, error: '0', data: [{ invoice_cheque_no: 'CH1', invoice_cheque_date: '2026-12-01', invoice_cheque_amount: 900 }] });
    default: throw new Error(`unrouted ${cfg.url}`);
  }
}

describe('Leopards e2e', () => {
  let app: NestExpressApplication;
  let base: string;
  let db: PrismaClient;

  const raw = async (method: string, path: string, key?: string, body?: unknown) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (key) headers['x-api-key'] = key;
    else headers['x-admin-key'] = 'admin-test-key';
    return fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  };
  const call = async (...args: Parameters<typeof raw>) => {
    const res = await raw(...args);
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : undefined };
  };
  const merchant = async () => {
    const t = (await call('POST', '/v1/admin/tenants', undefined, { name: 'm' })).json;
    const acc = await call('POST', '/v1/accounts', t.apiKey, { courier: 'LEOPARDS', sandbox: true, credentials: { apiKey: 'good', apiPassword: 'p' } });
    expect(acc.status).toBe(201);
    return { key: t.apiKey as string, push: `/v1/webhooks/leopards/${acc.json.webhookToken}` };
  };
  const order = (orderRef: string, extra = {}) => ({ courier: 'LEOPARDS', orderRef, codAmount: 2500, consignee: { name: 'Ali Khan', phone: '03001234567', address: 'House 1 Street 2', city: 'Lahore' }, ...extra });
  const book = async (key: string, ref: string) => (await call('POST', '/v1/shipments', key, order(ref))).json;

  beforeAll(async () => {
    jest.spyOn(CourierHttp.prototype, 'request').mockImplementation(fake as any);
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication<NestExpressApplication>({ logger: false, rawBody: true });
    configureApp(app);
    await app.listen(0);
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    db = new PrismaClient();
  });
  afterAll(async () => {
    await db.$disconnect();
    await app.close();
  });
  beforeEach(() => Object.assign(lcs, { parcels: [], lose: '', refuseSheet: false, sheets: 0 }));

  it('refuses a wrong key', async () => {
    const t = (await call('POST', '/v1/admin/tenants', undefined, { name: 'm' })).json;
    expect((await call('POST', '/v1/accounts', t.apiKey, { courier: 'LEOPARDS', credentials: { apiKey: 'bad', apiPassword: 'p' } })).status).toBe(400);
  });

  it('push: statuses, receiver, order of steps, and the documented replies', async () => {
    const m = await merchant();
    const s = await book(m.key, '#P1');
    const item = (status: string, time: string, more = {}) => ({ cn_number: s.trackingNumber, status, receiver_name: '', reason: '', activity_date: `2027-01-05 ${time}`, ...more });
    const now = async () => (await call('GET', `/v1/shipments/${s.id}`, m.key)).json;

    // newest listed first, one unreadable item, one parcel that isn't ours
    const first = await call('POST', m.push, undefined, { data: [item('AC', '12:00:00'), { nonsense: true }, { cn_number: 'SOMEONE', status: 'Delivered' }, item('Arrived At Station', '09:00:00')] });
    expect(first).toEqual({ status: 202, json: [{ status: 1, errors: [] }] });
    expect((await now()).status).toBe('OUT_FOR_DELIVERY');

    // a late, older step doesn't move it back, but is kept in the history
    await call('POST', m.push, undefined, { data: [item('Dispatched', '10:00:00')] });
    expect(await now()).toMatchObject({ status: 'OUT_FOR_DELIVERY' });
    expect((await now()).events.map((e: any) => e.rawStatus)).toContain('Dispatched');

    await call('POST', m.push, undefined, { data: [item('Delivered to Vendor', '13:00:00')] });
    expect((await now()).status).toBe('RETURN_IN_PROGRESS');
    await call('POST', m.push, undefined, { data: [item('Delivered', '14:00:00', { receiver_name: 'Waqar' })] });
    expect(await now()).toMatchObject({ status: 'DELIVERED', receiverName: 'Waqar' });

    expect((await call('POST', '/v1/webhooks/leopards/wrong', undefined, { data: [] }))).toMatchObject({ status: 401, json: [{ status: 0 }] });
    expect((await call('POST', m.push, undefined, { hello: 1 })).status).toBe(400);
    expect((await call('POST', '/v1/webhooks/trax/wrong', undefined, {})).status).toBe(404);
  });

  it('push: takes a batch larger than 100 KB', async () => {
    const m = await merchant();
    const data = Array.from({ length: 1500 }, (_, i) => ({ cn_number: `XX${i}`, status: 'Delivered', receiver_name: 'x'.repeat(40), reason: '', activity_date: '2027-01-05 10:00:00' }));
    expect(JSON.stringify(data).length).toBeGreaterThan(150_000);
    expect((await call('POST', m.push, undefined, { data })).status).toBe(202);
  });

  it('a lost booking reply is settled by order number', async () => {
    const m = await merchant();
    lcs.lose = 'book';
    const res = await call('POST', '/v1/shipments', m.key, order('#T1'));
    expect(res).toMatchObject({ status: 201, json: { trackingNumber: lcs.parcels[0].cn } });
    expect((await call('POST', '/v1/shipments', m.key, order('#T2', { orderType: 'REVERSE' }))).status).toBe(422);
    expect(lcs.parcels).toHaveLength(1);
  });

  it('labels come back as links', async () => {
    const m = await merchant();
    const [a, b] = [await book(m.key, '#L1'), await book(m.key, '#L2')];
    const out = (await call('POST', '/v1/shipments/labels', m.key, { ids: [a.id, b.id] })).json;
    expect(out).toMatchObject({ html: null, skipped: [], links: [{ id: a.id, url: `https://lcs.test/slip/${a.trackingNumber}` }, { id: b.id }] });
  });

  it('loadsheet is made and printed by Leopards', async () => {
    const m = await merchant();
    await book(m.key, '#S1');
    expect((await call('POST', '/v1/loadsheets', m.key, { courier: 'LEOPARDS' })).json.message).toContain('riderName');
    const rider = { courier: 'LEOPARDS', riderName: 'Aslam', riderCode: '77' };

    lcs.refuseSheet = true;
    expect((await call('POST', '/v1/loadsheets', m.key, rider)).status).toBe(422);
    lcs.refuseSheet = false;
    const sheet = await call('POST', '/v1/loadsheets', m.key, rider); // the refusal freed the parcel
    expect(sheet).toMatchObject({ status: 201, json: { reference: '5001', count: 1 } });
    const pdf = await raw('GET', `/v1/loadsheets/${sheet.json.id}`, m.key);
    expect([pdf.headers.get('content-type'), (await pdf.text()).slice(0, 4)]).toEqual(['application/pdf', '%PDF']);
    expect((await call('DELETE', `/v1/loadsheets/${sheet.json.id}`, m.key)).status).toBe(409);
  });

  it('a loadsheet whose reply was lost is never made twice', async () => {
    const m = await merchant();
    await book(m.key, '#S2');
    const rider = { courier: 'LEOPARDS', riderName: 'Aslam', riderCode: '77' };
    lcs.lose = 'sheet';
    const lost = await call('POST', '/v1/loadsheets', m.key, rider);
    expect(lost).toMatchObject({ status: 409, json: { code: 'LOADSHEET_UNCONFIRMED' } });
    const path = `/v1/loadsheets/${lost.json.loadsheetId}`;
    lcs.lose = '';
    expect((await call('POST', '/v1/loadsheets', m.key, rider)).status).toBe(400); // parcel is held
    expect((await call('GET', path, m.key)).status).toBe(409);
    expect((await call('DELETE', path, m.key)).status).toBe(409);
    expect((await call('POST', `${path}/resolve`, m.key, { loadsheetNumber: '5001' })).status).toBe(409); // too soon
    await db.loadsheet.update({ where: { id: lost.json.loadsheetId }, data: { createdAt: new Date(Date.now() - 120_000) } });
    expect((await call('POST', `${path}/resolve`, m.key, {})).status).toBe(400);
    expect((await call('POST', `${path}/resolve`, m.key, { loadsheetNumber: '5001' })).json).toMatchObject({ reference: '5001' });
    expect((await raw('GET', path, m.key)).headers.get('content-type')).toBe('application/pdf');
    expect(lcs.sheets).toBe(1);
  });

  it('filters by day, erases a customer, replaces a key, and deletes a merchant', async () => {
    const m = await merchant();
    const other = await merchant();
    const [a] = [await book(m.key, '#D1'), await book(m.key, '#D2')];
    await book(other.key, '#D1');
    const today = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);
    expect((await call('GET', `/v1/shipments?from=${today}&to=${today}`, m.key)).json.items).toHaveLength(2);
    expect((await call('GET', '/v1/shipments?from=19/12/2026', m.key)).status).toBe(400);

    const push = (status: string, extra = {}) => call('POST', m.push, undefined, { data: [{ cn_number: a.trackingNumber, status, receiver_name: 'Waqar', reason: 'left with Waqar', activity_date: '2027-01-05 14:00:00', ...extra }] });
    await push('Delivered');
    expect((await call('POST', '/v1/tenant/redact-customer', m.key, { orderRefs: ['#D1', '#D2'] })).json).toEqual({ redacted: 1, stillInProgress: ['#D2'] });
    await push('Delivered', { activity_date: '2027-01-05 15:00:00' }); // must not bring the name back
    const stored = JSON.stringify(await db.shipment.findUniqueOrThrow({ where: { id: a.id }, include: { events: true } })) + JSON.stringify(await db.bookingAttempt.findMany({ where: { shipmentId: a.id } }));
    for (const personal of ['Ali Khan', '03001234567', 'House 1', 'Waqar']) expect(stored).not.toContain(personal);
    expect((await call('GET', `/v1/shipments/${a.id}`, m.key)).json).toMatchObject({ orderRef: '#D1', codAmount: 2500, status: 'DELIVERED' });
    expect((await call('GET', '/v1/shipments?orderRef=%23D1', other.key)).json.items[0].consigneeName).toBe('Ali Khan');

    const id = a.tenantId;
    const fresh = (await call('POST', `/v1/admin/tenants/${id}/rotate-key`)).json.apiKey;
    expect((await call('GET', '/v1/tenant', m.key)).status).toBe(401);
    expect((await call('GET', '/v1/tenant', fresh)).status).toBe(200);
    expect((await call('DELETE', `/v1/admin/tenants/${id}`, undefined, { confirmName: 'wrong' })).status).toBe(400);
    expect((await call('DELETE', `/v1/admin/tenants/${id}`, fresh, { confirmName: 'm' })).status).toBe(401);
    expect((await call('DELETE', `/v1/admin/tenants/${id}`, undefined, { confirmName: 'm' })).json).toEqual({ ok: true, deletedShipments: 2 });
    expect(await db.shipment.count({ where: { tenantId: id } })).toBe(0);
    expect((await call('GET', '/v1/shipments', other.key)).json.items).toHaveLength(1);
  });

  it('serves payment status and payouts', async () => {
    const m = await merchant();
    const s = await book(m.key, '#M1');
    expect((await call('GET', `/v1/shipments/${s.id}/payment-status`, m.key)).json).toMatchObject({ status: 'Paid', reference: 'CH1' });
    expect((await call('GET', '/v1/couriers/leopards/settlements?from=2026-12-01&to=2026-12-31', m.key)).json.meta).toEqual({ count: 1, totalAmount: 900 });
  });
});
