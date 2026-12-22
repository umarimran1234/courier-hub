/** One order from connecting to payment, including the background status check and the notification to the app. */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHmac } from 'crypto';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { CourierHttp } from '../../src/couriers/http-client';

const { TEST_DATABASE_URL, TEST_REDIS_URL } = process.env;
if (!TEST_DATABASE_URL || !TEST_REDIS_URL) throw new Error('Set TEST_DATABASE_URL and TEST_REDIS_URL to throwaway instances');
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.REDIS_URL = TEST_REDIS_URL;
process.env.ADMIN_KEY = 'admin-test-key';
process.env.ENCRYPTION_KEY = 'b'.repeat(64);
process.env.SYNC_ENABLED = 'false'; // no timer: the test starts the same scan the timer would
process.env.SYNC_MIN_RECHECK_MINUTES = '0';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { AppModule } = require('../../src/app.module');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { SyncProcessor } = require('../../src/sync/sync.service');

const mp = { cn: `FLOW-${Date.now()}`, status: 'Booked', paid: '0' };

async function fake(cfg: any): Promise<any> {
  const name = String(cfg.url).split('/').pop()!;
  const reply = (data: any) => ({ status: 200, data, headers: {} });
  switch (name) {
    case 'GetAccounts': return reply({ isSucces: true, locationList: [{ AccountNo: '4T154', IsCod: true }] });
    case 'Get_locations': return reply({ isSucces: true, locationList: [{ locationID: 41, locationAddress: 'Plot 5' }] });
    case 'GetSubAccounts': return reply({ isSucces: true, locationList: [{ subAccountId: 7, shipperName: 'My Store', shipperAddress: 'Plot 5' }] });
    case 'GetSubAccountLocations': return reply({ isSucces: true, locationList: [{ locationID: 41, locationAddress: 'Plot 5' }] });
    case 'Get_Cities_All': return reply([{ City: ['Lahore'] }]);
    case 'InsertBookingData': return reply([{ isSuccess: 'true', orderReferenceId: mp.cn }]);
    case 'Bulk_Consignment_Tracking_New':
      return reply([{ isSuccess: 'true', tracking_Details: [{ ConsignmentNumber: mp.cn, CODAmount: '2500', AmountPaid: mp.paid, CNTrackingDetail: [{ TrackingStatus: mp.status, TransactionTime: mp.status === 'Booked' ? '12/18/2026 10:00:00' : '12/19/2026 10:00:00' }] }] }]);
    case 'GetProofOfDelivery': return reply({ isSuccess: true, proofOfDeliveryList: { ReceivedBy: 'Ali' } });
    default: throw new Error(`unrouted ${cfg.url}`);
  }
}

describe('M&P, one order end to end', () => {
  let app: INestApplication;
  let base: string;
  let hook: Server;
  const received: { body: any; raw: string; signature: string }[] = [];

  beforeAll(async () => {
    jest.spyOn(CourierHttp.prototype, 'request').mockImplementation(fake as any);
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.listen(0);
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    // stands in for the Shopify app
    hook = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        received.push({ raw, body: JSON.parse(raw), signature: String(req.headers['x-courierhub-signature']) });
        res.end('ok');
      });
    });
    await new Promise<void>((r) => hook.listen(0, '127.0.0.1', () => r()));
  });
  afterAll(async () => {
    hook.close();
    await app.close();
  });

  const call = async (method: string, path: string, key?: string, body?: unknown) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (key) headers['x-api-key'] = key;
    else headers['x-admin-key'] = 'admin-test-key';
    const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { status: res.status, text, json: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : undefined };
  };

  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 100));
    expect(check()).toBe(true);
  };

  it('connect, book, label, loadsheet, status updates, payment', async () => {
    const webhookUrl = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/updates`;
    const merchant = (await call('POST', '/v1/admin/tenants', undefined, { name: 'flow', webhookUrl })).json;
    const key = merchant.apiKey;

    expect((await call('POST', '/v1/accounts', key, { courier: 'MNP', credentials: { username: 'u', password: 'p' } })).status).toBe(201);
    const booked = await call('POST', '/v1/shipments', key, { courier: 'MNP', orderRef: '#1001', codAmount: 2500, consignee: { name: 'Ali Khan', phone: '+923001234567', address: 'House 1 Street 2', city: 'lahore' } });
    expect(booked.json).toMatchObject({ trackingNumber: mp.cn, status: 'CREATED' });
    expect((await call('GET', `/v1/shipments/${booked.json.id}/label`, key)).text).toContain(mp.cn);
    const sheet = await call('POST', '/v1/loadsheets', key, { courier: 'MNP' });
    expect((await call('GET', `/v1/loadsheets/${sheet.json.id}`, key)).text).toContain(mp.cn);

    const statusNow = async () => (await call('GET', `/v1/shipments/${booked.json.id}`, key)).json.status;
    for (const [atMnp, ours] of [['Out for Delivery', 'OUT_FOR_DELIVERY'], ['DELIVERED', 'DELIVERED']]) {
      mp.status = atMnp;
      const before = received.length;
      await app.get(SyncProcessor).process({ name: 'scan' } as any);
      await until(() => received.length > before);
      expect(received[received.length - 1].body).toMatchObject({ event: 'shipment.status_changed', shipment: { orderRef: '#1001', trackingNumber: mp.cn, status: ours } });
      expect(await statusNow()).toBe(ours);
    }
    for (const n of received) expect(n.signature).toBe(createHmac('sha256', merchant.webhookSecret).update(n.raw).digest('hex'));

    mp.paid = '2500';
    expect((await call('GET', `/v1/shipments/${booked.json.id}/payment-status`, key)).json).toMatchObject({ codAmount: '2500', amountPaid: '2500', proofOfDelivery: { ReceivedBy: 'Ali' } });
  });
});
