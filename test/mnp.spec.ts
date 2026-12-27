import { Courier, ShipmentStatus } from '@prisma/client';
import { MnpAdapter } from '../src/couriers/adapters/mnp.adapter';
import { CourierHttp } from '../src/couriers/http-client';
import { mapStatus } from '../src/couriers/status-mapper';

/** M&P replies in the shapes printed in its API manual (version 2025022404). */
type Call = { method: string; url: string; params?: any; data?: any; retries?: number };
let calls: Call[];

function mnp(overrides: Record<string, unknown> = {}) {
  calls = [];
  const replies: Record<string, unknown> = {
    Get_Cities_All: [{ City: ['Lahore'] }],
    Get_locations: { isSucces: true, locationList: [{ locationID: 1, locationName: 'Head office' }, { locationID: 2 }] },
    GetSubAccounts: { isSucces: true, locationList: [{ subAccountId: 6, shipperName: 'Shop' }] },
    GetSubAccountLocations: { isSucces: true, locationList: [{ locationID: 33130, locationName: 'Faisalabad DHA' }] },
    InsertBookingData: [{ isSuccess: 'true', message: 'Order saved successfully!', orderReferenceId: '544794010101495' }],
    Bulk_Consignment_Tracking_New: [{ isSuccess: 'true', tracking_Details: [{ ConsignmentNumber: 'CN1', CNTrackingDetail: [] }] }],
    ...overrides,
  };
  jest.spyOn(CourierHttp.prototype, 'request').mockImplementation(async (cfg: any, opts: any = {}) => {
    calls.push({ method: cfg.method, url: cfg.url, params: cfg.params, data: cfg.data, retries: opts.retries });
    const name = cfg.url.split('/').pop();
    if (!(name in replies)) throw new Error(`unexpected call ${cfg.url}`);
    return { status: 200, data: replies[name], headers: {} } as any;
  });
  return new MnpAdapter();
}

afterEach(() => jest.restoreAllMocks());

const ctx = (more: Record<string, unknown> = {}) => ({ id: 'a', courier: Courier.MNP, sandbox: false, credentials: { username: 'u', password: 'p', accountNo: '4T154', ...more } });
const order = { orderRef: '#1', codAmount: 100, weightKg: 1, pieces: 1, consignee: { name: 'Ali Khan', phone: '03001234567', address: 'House 1 Street 2', city: 'Lahore' } };
const sent = (name: string) => calls.filter((c) => c.url.endsWith(name));

describe('connecting with username and password', () => {
  const login = () => ({ id: 'v', courier: Courier.MNP, sandbox: false, credentials: { username: 'u', password: 'p' } });
  const accounts = (...list: [string, boolean][]) => ({ isSucces: true, locationList: list.map(([AccountNo, IsCod]) => ({ AccountNo, IsCod })) });

  it('fills in the only COD account, sub-account and location', async () => {
    const out = await mnp({ GetAccounts: accounts(['4T154', true], ['8435', false]) }).completeCredentials(login());
    expect(out).toEqual({ username: 'u', password: 'p', accountNo: '4T154', subAccountId: '6', locationId: '33130' });
    expect(sent('GetAccounts')[0].params).toEqual({ username: 'u', password: 'p' });
  });

  it('asks which, when there are several accounts', async () => {
    await expect(mnp({ GetAccounts: accounts(['4G132', true], ['8Z32', true]) }).completeCredentials(login())).rejects.toThrow('Send accountNo, one of: 4G132 (COD), 8Z32 (COD)');
  });

  it('asks which, when there are several sub-accounts', async () => {
    const two = { isSucces: true, locationList: [{ subAccountId: 6 }, { subAccountId: 9 }] };
    await expect(mnp({ GetAccounts: accounts(['4T154', true]), GetSubAccounts: two }).completeCredentials(login())).rejects.toThrow('Send subAccountId');
  });

  it('lists what there is to choose from', async () => {
    const out = await mnp({ GetAccounts: accounts(['4T154', true]) }).discoverAccounts(login());
    expect(out.accounts).toEqual([expect.objectContaining({ accountNo: '4T154', cod: true, subAccounts: [expect.objectContaining({ id: '6', locations: [expect.objectContaining({ id: '33130' })] })] })]);
  });
});

describe('pickup location belongs to the sub-account', () => {
  it('books from the sub-account location', async () => {
    const result = await mnp().book(ctx(), order);
    expect(sent('InsertBookingData')[0].data).toMatchObject({ locationID: '33130', subAccountId: 6 });
    expect(result.meta).toEqual({ pickupLocationId: '33130', shipperName: 'Shop' });
  });

  it('refuses a location of the account that the sub-account does not have', async () => {
    await expect(mnp().book(ctx(), { ...order, pickupAddressCode: '1' })).rejects.toThrow('not on this M&P account');
    expect(sent('InsertBookingData')).toHaveLength(0);
  });

  it('uses the account list when M&P has none for the sub-account', async () => {
    await mnp({ GetSubAccountLocations: { isSucces: false, message: 'No record found' } }).book(ctx(), { ...order, pickupAddressCode: '2' });
    expect(sent('InsertBookingData')[0].data.locationID).toBe('2');
  });
});

describe('return reasons from the M&P portal', () => {
  it.each(['ICA-Incomplete Address', 'NSA-Non Service Area', 'UL-Unable to Locate', 'NSC-No Such Consignee', 'CS-Consignee Shifted'])('%s', (text) => {
    expect(mapStatus(Courier.MNP, text).status).toBe(ShipmentStatus.DELIVERY_ATTEMPT_FAILED);
  });
  it('does not change other couriers', () => {
    expect(mapStatus(Courier.TCS, 'Consignee Shifted').status).toBe(ShipmentStatus.UNKNOWN);
  });
});

describe('M&P statuses from its manual', () => {
  it('a voided parcel is cancelled', () => expect(mapStatus(Courier.MNP, 'voided', 'VOIDED').status).toBe(ShipmentStatus.CANCELLED));
  it('"BOOKING" is booked', () => expect(mapStatus(Courier.MNP, 'BOOKING', 'BOOKING').status).toBe(ShipmentStatus.CREATED));
});

describe('find by order number', () => {
  it('returns only parcels with exactly that order number', async () => {
    const found = await mnp({
      CN_Detail_Customer_Order_No: [{ isSuccess: true, Details: [
        { consignmentNumber: 'CN1', CustomerOrderNo: '#1', CODAmount: 684, consigneePhoneNo: '3102180500' },
        { consignmentNumber: 'CN2', CustomerOrderNo: '#10', CODAmount: 684 },
      ] }],
    }).findByOrderRef(ctx(), '#1');
    expect(found).toEqual([{ trackingNumber: 'CN1', codAmount: 684, consigneePhone: '3102180500' }]);
    expect(sent('CN_Detail_Customer_Order_No')[0].data).toEqual({ UserName: 'u', Password: 'p', CustomerOrderRef: '#1', AccountNumber: '4T154' });
  });

  it('no records is an empty list, a refused login is not', async () => {
    await expect(mnp({ CN_Detail_Customer_Order_No: [{ isSuccess: false, message: 'No Record Found' }] }).findByOrderRef(ctx(), '#1')).resolves.toEqual([]);
    await expect(mnp({ CN_Detail_Customer_Order_No: [{ isSuccess: false, message: 'Invalid password' }] }).findByOrderRef(ctx(), '#1')).rejects.toThrow('Unauthorized');
  });
});

describe('shipper advice', () => {
  const list = [{ isSuccess: true, Details: [{ SNo: 1, CONSIGNMENTNUMBER: 'CN1', TICKETNO: '9678412', PENDINGREASON: 'Non Service Area', OrderRefNo: 'R1', ADDITIONALREMARKS: '', KPI: '6:20' }] }];
  const ok = [{ isSuccess: true, message: 'Success' }];

  it('lists open advices', async () => {
    const items = await mnp({ GetShipperAdvices: list }).listShipperAdvices(ctx(), {});
    expect(items).toEqual([expect.objectContaining({ trackingNumber: 'CN1', ticketNumber: '9678412', reason: 'Non Service Area', orderRef: 'R1', kpi: '6:20' })]);
    expect(sent('GetShipperAdvices')[0].params).toMatchObject({ Accountno: '4T154', reportcheckbox: '0' });
  });

  it('refuses more than 31 days', async () => {
    await expect(mnp({ GetShipperAdvices: list }).listShipperAdvices(ctx(), { from: '2026-01-01', to: '2026-03-01' })).rejects.toThrow('at most 31 days');
  });

  it('sends a re-attempt once, with M&P codes', async () => {
    await mnp({ CloseShipperAdvice: ok }).replyShipperAdvice(ctx(), 'CN1', { action: 'REATTEMPT', reattempt: 'NEW_ADDRESS', address: 'New house', phone: '+923001234567' });
    const calls_ = sent('CloseShipperAdvice');
    expect(calls_).toHaveLength(1);
    expect(calls_[0]).toMatchObject({ method: 'GET', retries: 0, params: { consignment: 'CN1', adviceoption: 3, reattempt: 2, consigneeaddress: 'New house', consigneeno: '03001234567' } });
  });

  it.each([
    ['re-attempt without saying how', { action: 'REATTEMPT' as const }, 'reattempt is required'],
    ['new address without an address', { action: 'REATTEMPT' as const, reattempt: 'NEW_ADDRESS' as const }, 'new address is required'],
  ])('refuses %s', async (_name, reply, message) => {
    await expect(mnp({ CloseShipperAdvice: ok }).replyShipperAdvice(ctx(), 'CN1', reply)).rejects.toThrow(message);
    expect(sent('CloseShipperAdvice')).toHaveLength(0);
  });

  it('refuses a parcel that is not on this account', async () => {
    await expect(mnp({ CloseShipperAdvice: ok }).replyShipperAdvice(ctx(), 'SOMEONE-ELSES', { action: 'RETURN' })).rejects.toThrow('on this account');
    expect(sent('CloseShipperAdvice')).toHaveLength(0);
  });
});

describe('payout report', () => {
  const report = [{
    isSuccess: true, BankName: 'Bank', BeneficiaryBankAccount: 'PK00SECRET',
    Details: [
      { PaymentID: 'P1', PaidOn: '2026-11-02T00:16:38', RRAmount: 754, InvoiceAmount: 4, NetPayable: 750, InstrumentMode: 'IBFT', InstrumentNumber: 'X1' },
      { PaymentID: 'P1', PaidOn: '2026-11-02T00:16:38', RRAmount: 733, InvoiceAmount: 0, NetPayable: 733, InstrumentMode: 'IBFT', InstrumentNumber: 'X1' },
    ],
  }];

  it('totals the rows and leaves the bank account out', async () => {
    const out = await mnp({ Payment_Report: report }).listSettlements(ctx(), { from: '2026-11-01', to: '2026-11-30', locationId: '33130' });
    expect(out.meta).toMatchObject({ locationId: '33130', count: 2, totalCod: 1487, totalInvoiceAmount: 4, totalNetPayable: 1483 });
    expect(JSON.stringify(out)).not.toContain('PK00SECRET');
  });

  it.each([
    ['a location this login does not have', { from: '2026-11-01', to: '2026-11-30', locationId: '999' }, 'Pass locationId'],
    ['no location when there are several', { from: '2026-11-01', to: '2026-11-30' }, 'Pass locationId'],
    ['no dates', { locationId: '1' }, 'Both from and to'],
    ['dates the wrong way round', { from: '2026-11-30', to: '2026-11-01', locationId: '1' }, 'on or before'],
  ])('refuses %s', async (_name, q, message) => {
    await expect(mnp({ Payment_Report: report }).listSettlements(ctx(), q)).rejects.toThrow(message);
    expect(sent('Payment_Report')).toHaveLength(0);
  });
});

describe('booking several parcels with InsertBulkBookingData', () => {
  const second = { ...order, orderRef: '#2', consignee: { ...order.consignee, name: 'Sara Khan' } };
  const reply = (list: unknown[], more: Record<string, unknown> = {}) => ({ InsertBulkBookingData: [{ isSuccess: true, message: 'Success; Details can be seen in OrderReferenceList', orderReferenceIdList: list, ...more }] });

  it('sends one request for all the parcels and matches each answer by order reference', async () => {
    const adapter = mnp(reply([{ orderRefNum: '#2', success: true, message: '544794010101499' }, { orderRefNum: '#1', success: true, message: '544794010101498' }]));
    const out = await adapter.bookMany(ctx(), [order, second]);
    expect(sent('InsertBulkBookingData')).toHaveLength(1);
    expect(sent('InsertBookingData')).toHaveLength(0);
    const data = sent('InsertBulkBookingData')[0].data;
    expect(data).toMatchObject({ username: 'u', password: 'p', locationID: '33130', subAccountId: 6 });
    expect(data.BulkConsignmentList).toHaveLength(2);
    expect(data.BulkConsignmentList[0]).toMatchObject({ id: 1, custRefNo: '#1', consigneeName: 'Ali Khan', destinationCityName: 'Lahore', consigneeEmail: '' });
    expect(sent('InsertBulkBookingData')[0].retries).toBe(0);
    expect(out[0]).toMatchObject({ ok: true, result: { trackingNumber: '544794010101498', meta: { pickupLocationId: '33130' } } });
    expect(out[1]).toMatchObject({ ok: true, result: { trackingNumber: '544794010101499' } });
  });

  it('keeps one refusal on its parcel and books the rest', async () => {
    const out = await mnp(reply([{ orderRefNum: '#1', success: true, message: '544794010101498' }, { orderRefNum: '#2', success: false, message: 'COD not allowed for this city' }])).bookMany(ctx(), [order, second]);
    expect(out[0].ok).toBe(true);
    expect(out[1]).toMatchObject({ ok: false, sent: true });
    expect((out[1] as any).error.message).toContain('COD not allowed');
    expect((out[1] as any).error.retriable).toBe(false);
  });

  it('does not send what M&P would refuse anyway, and still books the others', async () => {
    const out = await mnp(reply([{ orderRefNum: '#1', success: true, message: '544794010101498' }])).bookMany(ctx(), [order, { ...second, consignee: { ...second.consignee, phone: '123' } }]);
    expect(out[1]).toMatchObject({ ok: false, sent: false });
    expect(sent('InsertBulkBookingData')[0].data.BulkConsignmentList).toHaveLength(1);
  });

  it('calls a parcel M&P says nothing about unconfirmed, never refused', async () => {
    const out = await mnp(reply([{ orderRefNum: '#1', success: true, message: '544794010101498' }])).bookMany(ctx(), [order, second]);
    expect(out[1]).toMatchObject({ ok: false, sent: true });
    expect((out[1] as any).error.retriable).toBe(true);
    expect((out[1] as any).error.message).toContain('Check the M&P portal');
  });

  it('treats a refusal of the whole request, with a reason and no list, as nothing booked', async () => {
    const out = await mnp({ InsertBulkBookingData: [{ isSuccess: false, message: 'Invalid InsertType' }] }).bookMany(ctx(), [order, second]);
    for (const item of out) expect(item).toMatchObject({ ok: false, sent: true });
    expect((out[0] as any).error.retriable).toBe(false);
  });

  it('sends a parcel twice only once', async () => {
    const out = await mnp(reply([{ orderRefNum: '#1', success: true, message: '544794010101498' }])).bookMany(ctx(), [order, order]);
    expect(out[1]).toMatchObject({ ok: false, sent: false });
  });
});
