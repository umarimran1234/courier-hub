import axios from 'axios';
import { Courier } from '@prisma/client';
import { FedexAdapter } from '../src/couriers/adapters/fedex.adapter';
import { InstaworldAdapter } from '../src/couriers/adapters/instaworld.adapter';
import { LeopardsAdapter } from '../src/couriers/adapters/leopards.adapter';
import { MnpAdapter } from '../src/couriers/adapters/mnp.adapter';
import { PathaoAdapter } from '../src/couriers/adapters/pathao.adapter';
import { PostexAdapter } from '../src/couriers/adapters/postex.adapter';
import { ShiprocketAdapter } from '../src/couriers/adapters/shiprocket.adapter';
import { TcsAdapter } from '../src/couriers/adapters/tcs.adapter';
import { TraxAdapter } from '../src/couriers/adapters/trax.adapter';
import { CourierError } from '../src/couriers/courier.errors';
import { CourierAdapter } from '../src/couriers/courier.types';
import { CourierHttp } from '../src/couriers/http-client';

type Reply = { status?: number; data: any };

const timeout = (): never => {
  throw new CourierError('X', 'Network error: ECONNABORTED', { retriable: true });
};

function stub(route: (url: string) => Reply) {
  return jest.spyOn(CourierHttp.prototype, 'request').mockImplementation(async (cfg: any) => {
    const r = route(cfg.url);
    return { status: r.status ?? 200, data: r.data, headers: {} } as any;
  });
}

afterEach(() => jest.restoreAllMocks());

const ctx = (courier: Courier, credentials: Record<string, any>, id = 'acc') => ({ id, courier, sandbox: false, credentials });

const consignee = { name: 'Ali Khan', phone: '03001234567', address: 'House 1 Street 2', city: 'Lahore', email: 'a@b.com' };

interface Case {
  name: string;
  adapter: () => CourierAdapter;
  credentials: Record<string, any>;
  consignee?: Record<string, any>;
  bookUrl: string;
  /** Answers for every call made before the booking itself. */
  before: (url: string) => Reply | undefined;
  refusal: Reply;
}

const CASES: Case[] = [
  { name: 'POSTEX', adapter: () => new PostexAdapter(), credentials: { token: 't' }, bookUrl: '/v3/create-order', before: () => undefined, refusal: { data: { statusCode: '400', statusMessage: 'bad city' } } },
  {
    name: 'LEOPARDS',
    adapter: () => new LeopardsAdapter(),
    credentials: { apiKey: 'k', apiPassword: 'p' },
    bookUrl: 'bookPacket/format/json/',
    before: (u) => (u.startsWith('getAllCities') ? { data: { status: 1, city_list: [{ id: '789', name: 'Lahore' }] } } : undefined),
    refusal: { data: { status: 0, error: 'bad weight' } },
  },
  {
    name: 'TCS',
    adapter: () => new TcsAdapter(),
    credentials: { clientId: 'c', clientSecret: 's', username: 'u', password: 'p', accountNo: '1', costCenterCode: '1', shipperName: 'S', shipperAddress: 'A', shipperCity: 'Lahore', shipperMobile: '03001234567' },
    bookUrl: '/ecom/api/booking/create',
    before: (u) => (u === '/auth/api/auth' ? { data: { result: { accessToken: 'b' } } } : u === '/ecom/api/authentication/token' ? { data: { accesstoken: 'a' } } : undefined),
    refusal: { status: 400, data: { message: 'invalid city' } },
  },
  {
    name: 'MNP',
    adapter: () => new MnpAdapter(),
    credentials: { username: 'u', password: 'p', accountNo: 'X1' },
    bookUrl: '/mycodapi/api/Booking/InsertBookingData',
    before: (u) =>
      u.includes('Get_Cities_All') ? { data: { isSuccess: true, City: ['Lahore'] } }
      : u.includes('Get_locations') ? { data: { isSuccess: true, locationList: [{ locationID: 1 }] } }
      : u.includes('GetSubAccounts') ? { data: { isSuccess: true, locationList: [{ subAccountId: 7 }] } }
      : undefined,
    refusal: { data: { isSuccess: false, message: 'COD not allowed' } },
  },
  {
    name: 'INSTAWORLD',
    adapter: () => new InstaworldAdapter(),
    credentials: { apiKey: 'iw_test' },
    bookUrl: '/shipments',
    before: (u) => (u === '/me' ? { data: { data: { locations: [{ id: 1, is_active: true }] } } } : undefined),
    refusal: { status: 422, data: { error: { code: 'validation_failed', message: 'bad city' } } },
  },
  {
    name: 'TRAX',
    adapter: () => new TraxAdapter(),
    credentials: { apiKey: 'k' },
    bookUrl: '/shipment/book',
    before: (u) =>
      u === '/cities' ? { data: { status: 0, cities: [{ id: 223, name: 'Lahore' }] } }
      : u === '/pickup_addresses' ? { data: { status: 0, pickup_addresses: [{ id: 5, status: 1 }] } }
      : undefined,
    refusal: { data: { status: 1, message: 'bad phone' } },
  },
  {
    name: 'SHIPROCKET',
    adapter: () => new ShiprocketAdapter(),
    credentials: { email: 'a@b.com', password: 'p' },
    consignee: { ...consignee, phone: '9876543210', postalCode: '560001', state: 'Karnataka', country: 'IN' },
    bookUrl: '/shipments/create/forward-shipment',
    before: (u) =>
      u === '/auth/login' ? { data: { token: 't' } }
      : u === '/settings/company/pickup' ? { data: { data: { shipping_address: [{ pickup_location: 'Home', is_primary_location: 1 }] } } }
      : undefined,
    refusal: { status: 422, data: { message: 'bad pincode' } },
  },
];

describe.each(CASES)('$name booking tells "maybe booked" from "not booked"', (c) => {
  const run = async (route: (url: string) => Reply) => {
    stub(route);
    let sent = false;
    const error = await c
      .adapter()
      .book(ctx(c.name as Courier, c.credentials), {
        orderRef: '#1', codAmount: 100, weightKg: 1, pieces: 1, consignee: (c.consignee ?? consignee) as any,
        onSubmit: () => (sent = true),
      })
      .then(() => undefined, (e) => e as CourierError);
    return { sent, error: error! };
  };
  const answer = (book: () => Reply) => (url: string) => {
    if (url === c.bookUrl) return book();
    const r = c.before(url);
    if (!r) throw new Error(`unexpected call ${url}`);
    return r;
  };

  it('timeout while booking: sent, and not a refusal', async () => {
    const { sent, error } = await run(answer(timeout));
    expect(sent).toBe(true);
    expect(error.retriable).toBe(true);
  });

  it('courier says no: a clear refusal', async () => {
    const { sent, error } = await run(answer(() => c.refusal));
    expect(sent).toBe(true);
    expect(error).toBeInstanceOf(CourierError);
    expect(error.retriable).toBe(false);
  });

  // PostEx makes no call before the booking.
  (c.name === 'POSTEX' ? it.skip : it)('failure before the booking is sent: not marked as sent', async () => {
    const { sent } = await run(() => timeout());
    expect(sent).toBe(false);
  });
});

describe('M&P', () => {
  const account = ctx(Courier.MNP, { username: 'u', password: 'p', accountNo: 'X1' });

  it('reports a refused account number as a login problem, not "parcel not found"', async () => {
    stub(() => ({ data: { isSuccess: 'false', message: 'Invalid Account No' } }));
    await expect(new MnpAdapter().track(account, 'CN100')).rejects.toThrow('Unauthorized: Invalid Account No');
  });

  it('still reports an unknown consignment as not found', async () => {
    stub(() => ({ data: { isSuccess: 'false', message: 'Invalid Consignment Number' } }));
    await expect(new MnpAdapter().track(account, 'CN100')).resolves.toMatchObject({ found: false });
  });
});

describe('changed credentials are used at once', () => {
  it.each([
    ['FEDEX', () => new FedexAdapter(), { clientId: 'c', clientSecret: 'old' }, { clientSecret: 'new' }],
    ['PATHAO', () => new PathaoAdapter(), { clientId: 'c', clientSecret: 's', username: 'u', password: 'old' }, { password: 'new' }],
  ] as const)('%s does not reuse the old login token', async (name, make, before, change) => {
    const logins: any[] = [];
    jest.spyOn(CourierHttp.prototype, 'request').mockImplementation(async (cfg: any) => {
      if (/token/.test(cfg.url)) logins.push(cfg.data);
      return { status: 200, data: { access_token: `t${logins.length}`, output: {}, data: {} }, headers: {} } as any;
    });
    const adapter = make();
    await adapter.track(ctx(name as Courier, before), '123456789012');
    await adapter.track(ctx(name as Courier, before), '123456789012');
    expect(logins).toHaveLength(1);
    await adapter.track(ctx(name as Courier, { ...before, ...change }), '123456789012');
    expect(logins).toHaveLength(2);
  });
});

describe('circuit breaker', () => {
  it('marks a blocked request as never sent', async () => {
    jest.spyOn(axios.Axios.prototype, 'request').mockRejectedValue(Object.assign(new Error('down'), { code: 'ECONNREFUSED' }));
    const http = new CourierHttp('BREAKER-TEST', 'https://example.invalid');
    for (let i = 0; i < 5; i++) await http.request({ url: '/x' }, { retries: 0 }).catch(() => undefined);
    await expect(http.request({ url: '/x' }, { retries: 0 })).rejects.toMatchObject({ opts: { notSent: true } });
  });
});
