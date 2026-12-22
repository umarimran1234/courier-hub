import { Courier, ShipmentStatus } from '@prisma/client';
import { LeopardsAdapter } from '../src/couriers/adapters/leopards.adapter';
import { CourierHttp } from '../src/couriers/http-client';
import { mapStatus } from '../src/couriers/status-mapper';

/** Replies in the shapes printed in "eCom Merchant APIs V2" and "Push API 1.0". */
type Call = { method: string; url: string; params?: any; data?: any; retries?: number };
let calls: Call[];

function leopards(replies: Record<string, unknown>) {
  calls = [];
  const all: Record<string, unknown> = { getAllCities: { status: 1, error: '0', city_list: [{ id: 789, name: 'Lahore', allow_as_destination: true }] }, ...replies };
  jest.spyOn(CourierHttp.prototype, 'request').mockImplementation(async (cfg: any, opts: any = {}) => {
    calls.push({ method: cfg.method, url: cfg.url, params: cfg.params, data: cfg.data, retries: opts.retries });
    const name = cfg.url.split('/')[0];
    if (!(name in all)) throw new Error(`unexpected call ${cfg.url}`);
    const r: any = all[name];
    return { status: 200, data: typeof r === 'function' ? r(cfg) : r, headers: {} } as any;
  });
  return new LeopardsAdapter();
}
afterEach(() => jest.restoreAllMocks());

const ctx = (more: Record<string, unknown> = {}) => ({ id: 'a', courier: Courier.LEOPARDS, sandbox: true, credentials: { apiKey: 'k', apiPassword: 'p', ...more } });
const order = { orderRef: '#1', codAmount: 100, weightKg: 1, pieces: 1, consignee: { name: 'Ali', phone: '03001234567', address: 'House 1', city: 'lahore' } };
const sent = (name: string) => calls.filter((c) => c.url.startsWith(name));
const S = ShipmentStatus;

describe('the 16 statuses of the Push API', () => {
  it.each([
    ['Consignment Booked', 'RC', S.PICKED_UP],
    ['Assigned To Courier', 'AC', S.OUT_FOR_DELIVERY],
    ['Delivered', 'DV', S.DELIVERED],
    ['First Attempt In Forward Leg', 'PN1', S.DELIVERY_ATTEMPT_FAILED],
    ['Second Attempt In Forward Leg', 'PN2', S.DELIVERY_ATTEMPT_FAILED],
    ['Being Return', 'RO', S.RETURN_IN_PROGRESS],
    ['First Attempt In Reverse Leg', 'RN1', S.RETURN_IN_PROGRESS],
    ['Second Attempt In Reverse Leg', 'RN2', S.RETURN_IN_PROGRESS],
    ['Returned to Warehouse', 'RW', S.RETURNED],
    ['Delivered to Warehouse', 'DW', S.RETURN_IN_PROGRESS],
    ['Returned to Shipper', 'RS', S.RETURNED],
    ['Delivered to Vendor', 'DR', S.RETURN_IN_PROGRESS],
    ['Arrived At Station', 'AR', S.IN_TRANSIT],
    ['Dispatched', 'DP', S.IN_TRANSIT],
    ['Ready for Return', 'NR', S.RETURN_IN_PROGRESS],
    ['Shipment Picked', 'SP', S.PICKED_UP],
  ])('%s (%s)', (name, code, status) => {
    for (const text of [name, code, `${name} (Terminal Status)`]) expect(mapStatus(Courier.LEOPARDS, text).status).toBe(status);
  });
  it('codes mean nothing for other couriers', () => expect(mapStatus(Courier.POSTEX, 'DV').status).toBe(S.UNKNOWN));
  it('a parcel just booked is still "created"', () => expect(mapStatus(Courier.LEOPARDS, 'Pickup Request not Send').status).toBe(S.CREATED));
  it('reads the tracking API\'s own spellings', () => {
    expect(mapStatus(Courier.LEOPARDS, 'Assign to Courier').status).toBe(S.OUT_FOR_DELIVERY);
    expect(mapStatus(Courier.LEOPARDS, 'Drop Off at Express Center').status).toBe(S.PICKED_UP);
    // Undocumented: left to the parcel's history rather than guessed.
    expect(mapStatus(Courier.LEOPARDS, 'Pending')).toEqual({ status: S.UNKNOWN, matched: false });
  });
});

describe('booking', () => {
  const ok = { bookPacket: { status: 1, error: 0, track_number: 'KI1', slip_link: 'https://x.test/slip' } };
  it.each(['REVERSE', 'REPLACEMENT'] as const)('refuses a %s order without calling Leopards', async (orderType) => {
    await expect(leopards(ok).book(ctx(), { ...order, orderType })).rejects.toThrow('Only normal');
    expect(calls).toHaveLength(0);
  });
  it('sends the shipper id only when there is one', async () => {
    await leopards(ok).book(ctx(), order);
    expect(sent('bookPacket')[0].data).not.toHaveProperty('shipment_id');
    await leopards(ok).book(ctx({ shipperId: '55' }), order);
    expect(sent('bookPacket')[0].data.shipment_id).toBe(55);
  });
  it('reports a wrong key as a login problem', async () => {
    await expect(leopards({ getAllCities: { status: 0, error: 'Invalid API Key' } }).verifyCredentials(ctx())).rejects.toThrow('Unauthorized');
  });
});

describe('push', () => {
  it('reads every documented field', () => {
    expect(new LeopardsAdapter().parseWebhook({ cn_number: 'KI1', status: 'Delivered', receiver_name: 'Ali', reason: '', activity_date: '2026-12-19 14:05:00' })).toEqual({
      trackingNumber: 'KI1', rawStatus: 'Delivered', receiverName: 'Ali', note: undefined, occurredAt: new Date('2026-12-19T09:05:00Z'),
    });
  });
  it('answers as documented', () => {
    const a = new LeopardsAdapter();
    expect(a.webhookReply('accepted', [])).toEqual({ status: 202, body: [{ status: 1, errors: [] }] });
    expect(a.webhookReply('unauthorized', ['x'])).toEqual({ status: 401, body: [{ status: 0, errors: ['x'] }] });
    expect(a.webhookReply('invalid', ['x']).status).toBe(400);
  });
});

describe('money', () => {
  const payment = { status: 1, error: '0', payment_list: [{ booked_packet_cn: 'KI1', status: 'Paid', invoice_cheque_no: 'CH9', invoice_cheque_date: '2026-12-01', payment_method: 'IBFT' }] };
  it('joins payment and charges', async () => {
    const out = await leopards({ getPaymentDetails: payment, getShippingCharges: { status: 1, error: '0', data: [{ cn_number: 'KI1', shipment_charges: '200', booked_packet_collect_amount: '2500', net_charges: '232' }] } }).getPaymentStatus(ctx(), 'KI1');
    expect(out).toMatchObject({ status: 'Paid', reference: 'CH9', paidOn: '2026-12-01', codAmount: 2500, charges: { shipping: 200, net: 232, returning: null } });
    expect(sent('getPaymentDetails')[0]).toMatchObject({ method: 'GET', params: { cn_numbers: 'KI1' } });
  });
  it('still answers when charges are not there yet', async () => {
    const out = await leopards({ getPaymentDetails: payment, getShippingCharges: { status: 0, error: 'Something else' } }).getPaymentStatus(ctx(), 'KI1');
    expect(out).toMatchObject({ status: 'Paid', charges: null });
  });
  it('filters payouts by date and totals them', async () => {
    const data = [['A', '2026-11-30', 100], ['B', '2026-12-01', 200], ['C', '2026-12-31', 300], ['D', '', 5]].map(([n, d, a]) => ({ invoice_cheque_no: n, invoice_cheque_date: d, invoice_cheque_amount: a }));
    const out = await leopards({ getInvoices: { status: 1, error: '0', data } }).listSettlements(ctx(), { from: '2026-12-01', to: '2026-12-31' });
    expect(out.data.map((r) => r.reference)).toEqual(['B', 'C', 'D']);
    expect(out.meta).toEqual({ count: 3, totalAmount: 505 });
    expect(sent('getInvoices')[0].params).toMatchObject({ start_date: '2026-12-01', end_date: '2026-12-31' });
  });
  it('always sends a date range, and "No Packet Found" is an empty list', async () => {
    const out = await leopards({ getInvoices: { status: 0, error: 'No Packet Found' } }).listSettlements(ctx(), {});
    expect(out).toEqual({ data: [], meta: { count: 0, totalAmount: 0 } });
    expect(sent('getInvoices')[0].params).toEqual({ api_key: 'k', api_password: 'p', start_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), end_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
  });
});

describe('loadsheet', () => {
  const input = { trackingNumbers: ['KI1', 'KI2'], riderName: 'Aslam', riderCode: '77' };
  it('is made once and returns its number', async () => {
    expect(await leopards({ generateLoadSheet: { status: '1', error: 'null', load_sheet_id: 123 } }).createLoadsheet(ctx(), input)).toEqual({ id: '123' });
    expect(sent('generateLoadSheet')[0]).toMatchObject({ retries: 0, data: { cn_numbers: ['KI1', 'KI2'], courier_name: 'Aslam', courier_code: '77' } });
  });
  it('says which parcel was refused', async () => {
    await expect(leopards({ generateLoadSheet: { status: 0, error: { KI2: 'already in a load sheet' } } }).createLoadsheet(ctx(), input)).rejects.toMatchObject({ message: expect.stringContaining('KI2: already in a load sheet'), retriable: false });
  });
  it('an unreadable answer is not a refusal', async () => {
    await expect(leopards({ generateLoadSheet: '<html>' }).createLoadsheet(ctx(), input)).rejects.toMatchObject({ retriable: true });
  });
  it('downloads a PDF, and nothing else', async () => {
    expect((await leopards({ downloadLoadSheet: Buffer.from('%PDF-1.4') }).downloadLoadsheet(ctx(), '123')).contentType).toBe('application/pdf');
    await expect(leopards({ downloadLoadSheet: Buffer.from('{"status":0,"error":"No such sheet"}') }).downloadLoadsheet(ctx(), '123')).rejects.toThrow('No such sheet');
  });
});

describe('shipper advice', () => {
  const second = { status: '1', error: '0', totalrecords: 2, data: [{ id: 9, cn_number: 'KI1', reason: 'Refused', shipper_advice_status: '' }, { id: 10, cn_number: 'KI2', shipper_advice_status: 'RA' }] };
  const first = { status: 1, error: '', packet_list: [{ track_number: 'KI1', pending_reason: 'Refused', advice_text: '' }] };
  it.each([['second', second], ['first', first]])('reads the %s documented format', async (_n, reply) => {
    expect(await leopards({ shipperAdviceList: reply }).listShipperAdvices(ctx(), {})).toEqual([expect.objectContaining({ trackingNumber: 'KI1', reason: 'Refused' })]);
  });
  it('sends re-attempt with the id Leopards gave, once', async () => {
    await leopards({ shipperAdviceList: second, updateShipperAdvice: { status: '1', error: '0', data: 'Shipper Advice Updated successfully' } }).replyShipperAdvice(ctx(), 'KI1', { action: 'REATTEMPT', remarks: 'call first' });
    expect(sent('updateShipperAdvice')).toHaveLength(1);
    expect(sent('updateShipperAdvice')[0]).toMatchObject({ retries: 0, data: { data: [{ id: 9, cn_number: 'KI1', shipper_advice_status: 'RA', shipper_remarks: 'call first' }] } });
  });
  it.each([
    ['hold', { action: 'HOLD' as const }, 'only takes'],
    ['a new address', { action: 'REATTEMPT' as const, reattempt: 'NEW_ADDRESS' as const, address: 'x' }, 'Write it in remarks'],
  ])('refuses %s', async (_n, reply, message) => {
    await expect(leopards({ shipperAdviceList: second }).replyShipperAdvice(ctx(), 'KI1', reply)).rejects.toThrow(message);
  });
  it('refuses a parcel with no open advice', async () => {
    await expect(leopards({ shipperAdviceList: second }).replyShipperAdvice(ctx(), 'KI2', { action: 'RETURN' })).rejects.toThrow('no open shipper advice');
  });
});

describe('tracking', () => {
  it('one bad number does not hide the others in its batch', async () => {
    const reply = (cfg: any) => {
      const asked: string[] = cfg.data.track_numbers.split(',');
      if (asked.includes('BAD')) return { status: 0, error: 'Invalid tracking number', packet_list: null };
      return { status: 1, error: 0, packet_list: asked.map((n) => ({ track_number: n, booked_packet_status: 'Dispatched' })) };
    };
    const out = await leopards({ trackBookedPacket: reply }).trackMany(ctx(), ['KI1', 'KI2', 'BAD', 'KI3']);
    expect(out.map((r) => [r.trackingNumber, r.found])).toEqual([['KI1', true], ['KI2', true], ['BAD', false], ['KI3', true]]);
  });
});

describe('look-ups', () => {
  it('finds by exact order number', async () => {
    const data = [{ track_number: 'KI1', booked_packet_order_id: '#1', booked_packet_collect_amount: '100.00', consignment_phone: '03001234567' }, { track_number: 'KI2', booked_packet_order_id: '#10' }];
    expect(await leopards({ getShipmentDetailsByOrderID: { status: 1, error: '', data } }).findByOrderRef(ctx(), '#1')).toEqual([{ trackingNumber: 'KI1', codAmount: 100, consigneePhone: '03001234567' }]);
    expect(await leopards({ getShipmentDetailsByOrderID: { status: 0, error: 'No record found' } }).findByOrderRef(ctx(), '#1')).toEqual([]);
  });
  it.each([['object', { KI1: { CN_Number: 'KI1', Receiver_Name: 'Ali' } }], ['list', [{ KI1: { CN_Number: 'KI1', Receiver_Name: 'Ali' } }]]])('reads proof of delivery as %s', async (_n, data) => {
    expect(await leopards({ getElectronicProofOfDelivery: { status: 1, error: '0', data } }).getProofOfDelivery(ctx(), 'KI1')).toMatchObject({ receivedBy: 'Ali' });
  });
});
