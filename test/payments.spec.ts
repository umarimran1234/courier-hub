import { Courier, PaymentState, ShipmentStatus } from '@prisma/client';
import { MnpAdapter } from '../src/couriers/adapters/mnp.adapter';
import { PostexAdapter } from '../src/couriers/adapters/postex.adapter';
import { CourierHttp } from '../src/couriers/http-client';
import { paymentDue, paymentUpdate, paymentView } from '../src/shipments/payment';
import { ShipmentsService } from '../src/shipments/shipments.service';

afterEach(() => jest.restoreAllMocks());

const subject = (more: Record<string, unknown> = {}) => ({
  status: ShipmentStatus.DELIVERED,
  codAmount: 1500,
  paymentState: null,
  paidAmount: null,
  paidAt: null,
  paymentRef: null,
  feeAmount: null,
  paymentRaw: null,
  ...more,
}) as any;

describe('what the saved payment columns become', () => {
  it('a delivered cash parcel with no payout is pending', () => {
    expect(paymentUpdate(subject(), undefined, false)).toEqual({ paymentState: PaymentState.PENDING });
  });

  it('prepaid and undelivered parcels have no payment state', () => {
    expect(paymentUpdate(subject({ codAmount: 0 }), undefined, false)).toEqual({});
    expect(paymentUpdate(subject({ status: ShipmentStatus.IN_TRANSIT }), undefined, false)).toEqual({});
    expect(paymentDue(subject({ status: ShipmentStatus.RETURNED }))).toBe(false);
  });

  it('saves the payout, the amount, the date and the courier words', () => {
    const paidAt = new Date('2026-12-10T00:00:00Z');
    const u = paymentUpdate(subject(), { paid: true, amountPaid: 1400, paidAt, reference: 'P-1', fees: 100, detail: { paymentId: 'P-1', note: undefined } }, true, new Date('2026-12-22'));
    expect(u).toMatchObject({ paymentState: PaymentState.PAID, paidAmount: 1400, paidAt, paymentRef: 'P-1', feeAmount: 100, paymentRaw: { paymentId: 'P-1' } });
    expect(u.paymentCheckedAt).toEqual(new Date('2026-12-22'));
    expect((u.paymentRaw as any).note).toBeUndefined();
  });

  it('never takes PAID back, and a silent reply keeps what was saved', () => {
    const saved = subject({ paymentState: PaymentState.PAID, paidAmount: 1400, paymentRef: 'P-1', paymentRaw: { paymentId: 'P-1' } });
    expect(paymentUpdate(saved, undefined, false)).toEqual({});
    expect(paymentUpdate(saved, { paid: undefined, detail: { instrumentNumber: 'X9' } }, false)).toEqual({ paymentRaw: { paymentId: 'P-1', instrumentNumber: 'X9' } });
  });

  it('a returned parcel keeps a reversal charge but gets no cash state', () => {
    expect(paymentUpdate(subject({ status: ShipmentStatus.RETURNED }), { fees: 80 }, false)).toEqual({ feeAmount: 80 });
  });

  it('the merchant view is empty until the courier says something', () => {
    expect(paymentView(subject())).toBeNull();
    expect(paymentView(subject({ paymentState: PaymentState.PENDING }))).toMatchObject({ state: 'PENDING', paid: false, amountPaid: null });
    expect(paymentView(subject({ status: ShipmentStatus.RETURNED, feeAmount: 80 }))).toMatchObject({ state: null, courierFees: 80 });
  });
});

describe('M&P payment fields (manual 6.2)', () => {
  const ctx = { id: 'a', courier: Courier.MNP, sandbox: false, credentials: { username: 'u', password: 'p', accountNo: '4T154' } };
  const tracking = (detail: Record<string, unknown>) => {
    jest.spyOn(CourierHttp.prototype, 'request').mockResolvedValue({
      status: 200,
      headers: {},
      data: [{ isSuccess: 'true', tracking_Details: [{ ConsignmentNumber: 'CN1', CNTrackingDetail: [{ TransactionTime: '06/12/2025 11:43:24', TrackingStatus: 'Delivered', TrackingNarration: 'Delivered' }], ...detail }] }],
    } as any);
    return new MnpAdapter();
  };

  it('reads a paid parcel', async () => {
    const [row] = await tracking({
      CODAmount: '1500',
      PaymentID: '20241182600',
      PaymentDate: '12 Dec 2025',
      AmountPaid: '1,400',
      InstrumentNumber: '2775822148001102',
      AdjustedPaymentID: '',
      CNTrackingInvDetail: [{ ConsignmentNumber: 'CN1', InvoiceNumber: 'INV-1', InvoiceDate: '12 Dec 2025', AmountInvoiced: '100', InvoiceType: 'Courier Invoice' }],
    }).trackMany(ctx, ['CN1']);
    expect(row.payment).toMatchObject({ paid: true, amountPaid: 1400, reference: '20241182600', fees: 100 });
    expect(row.payment?.paidAt?.toISOString()).toBe('2025-12-11T19:00:00.000Z');
    expect(row.payment?.detail).toMatchObject({ instrumentNumber: '2775822148001102', invoices: [{ invoiceNumber: 'INV-1', amount: 100, type: 'Courier Invoice' }] });
  });

  it('an unpaid parcel (the manual sample: null PaymentID, "0" AmountPaid) is not paid', async () => {
    const [row] = await tracking({ PaymentID: null, PaymentDate: null, AmountPaid: '0', CNTrackingInvDetail: [{ ConsignmentNumber: 'CN1', InvoiceNumber: null, AmountInvoiced: '0', InvoiceType: 'Courier Invoice' }] }).trackMany(ctx, ['CN1']);
    expect(row.payment?.paid).toBeUndefined();
    expect(row.payment?.reference).toBeUndefined();
    expect(row.payment?.paidAt).toBeUndefined();
  });

  it('getPayments returns the same fields for the payment job', async () => {
    const rows = await tracking({ PaymentID: '77', AmountPaid: '500' }).getPayments(ctx, ['CN1']);
    expect(rows).toEqual([{ trackingNumber: 'CN1', payment: expect.objectContaining({ paid: true, amountPaid: 500, reference: '77' }) }]);
  });
});

describe('PostEx payment fields (guide 3.14 and 3.8)', () => {
  const ctx = { id: 'a', courier: Courier.POSTEX, sandbox: false, credentials: { token: 't' } };
  const answer = (map: Record<string, any>) =>
    jest.spyOn(CourierHttp.prototype, 'request').mockImplementation(async (cfg: any) => {
      const hit = map[cfg.url.split('/').pop()];
      if (hit instanceof Error) throw hit;
      return { status: hit ? 200 : 404, data: hit ?? { statusCode: '404', statusMessage: 'ORDER NOT FOUND' }, headers: {} } as any;
    });

  it('a settled parcel carries the date and the receipt', async () => {
    answer({ 'CX-1': { statusCode: '200', statusMessage: 'SUCCESSFULLY OPERATED', dist: { orderRefNumber: '#1', trackingNumber: 'CX-1', settle: true, settlementDate: '2026-12-15', upfrontPaymentDate: '', cprNumber_1: 'CPR-77', reservePaymentDate: '', cprNumber_2: '' } } });
    const rows = await new PostexAdapter().getPayments(ctx, ['CX-1']);
    expect(rows[0].payment).toMatchObject({ paid: true, reference: 'CPR-77' });
    // A date with no time is Pakistan time: midnight on the 15th.
    expect(rows[0].payment.paidAt?.toISOString()).toBe('2026-12-14T19:00:00.000Z');
    expect(rows[0].payment.detail).toMatchObject({ settled: true, receipt1: 'CPR-77' });
  });

  it('an unsettled parcel is just not paid', async () => {
    answer({ 'CX-2': { statusCode: '200', statusMessage: 'SUCCESSFULLY OPERATED', dist: { trackingNumber: 'CX-2', settle: false, settlementDate: '' } } });
    const [row] = await new PostexAdapter().getPayments(ctx, ['CX-2']);
    expect(row.payment.paid).toBeUndefined();
    expect(row.payment.detail?.settled).toBe(false);
  });

  it('a parcel PostEx does not know is skipped, a bad token stops the run', async () => {
    answer({ 'CX-3': { statusCode: '200', dist: { settle: false } } });
    expect(await new PostexAdapter().getPayments(ctx, ['CX-3', 'CX-MISSING'])).toHaveLength(1);
    answer({ 'CX-4': { statusCode: '401', statusMessage: 'TOKEN IS INVALID' } });
    jest.spyOn(CourierHttp.prototype, 'request').mockResolvedValue({ status: 401, data: { statusCode: '401', statusMessage: 'TOKEN IS INVALID' }, headers: {} } as any);
    await expect(new PostexAdapter().getPayments(ctx, ['CX-4'])).rejects.toThrow('Unauthorized');
  });

  it('keeps the reversal charge from the order reply as the courier fee', async () => {
    answer({ 'CX-5': { statusCode: '200', statusMessage: 'SUCCESSFULLY OPERATED', dist: { trackingNumber: 'CX-5', transactionStatus: 'Returned', reversalFee: 100, reversalTax: 16, upfrontPayment: 0, balancePayment: 1200, transactionStatusHistory: [{ transactionStatusMessage: 'Returned', transactionStatusMessageCode: '0005', modifiedDatetime: '2026-12-10 10:00:00' }] } } });
    const r = await new PostexAdapter().track(ctx, 'CX-5');
    expect(r.payment).toEqual({ fees: 116, detail: { upfrontPayment: undefined, reservePayment: undefined, balancePayment: 1200, reversalFee: 100, reversalTax: 16 } });
  });

  it('an ordinary order reply with all-zero money fields adds nothing', async () => {
    answer({ 'CX-6': { statusCode: '200', dist: { trackingNumber: 'CX-6', transactionStatus: 'Delivered', upfrontPayment: 0, reservePayment: 0, balancePayment: 0 } } });
    expect((await new PostexAdapter().track(ctx, 'CX-6')).payment).toBeUndefined();
  });
});

describe('saving a tracking result', () => {
  function service(saved: any) {
    const update = jest.fn(async ({ data }: any) => ({ ...saved, ...data }));
    const prisma: any = { shipment: { update }, shipmentEvent: { createMany: jest.fn() }, unmappedStatus: { upsert: jest.fn(async () => undefined) }, tenant: { findUnique: jest.fn(async () => null) } };
    return { svc: new ShipmentsService(prisma, {} as any, {} as any, { enqueue: jest.fn() } as any), update };
  }
  const base = { id: 's1', tenantId: 't', courier: Courier.MNP, trackingNumber: 'CN1', status: ShipmentStatus.OUT_FOR_DELIVERY, isTerminal: false, codAmount: 1500, paymentState: null, paidAmount: null, paidAt: null, paymentRef: null, feeAmount: null, paymentRaw: null, redactedAt: null, rawStatus: '', deliveredAt: null, receiverName: null };
  const delivered = { trackingNumber: 'CN1', found: true, status: ShipmentStatus.DELIVERED, rawStatus: 'Delivered', events: [], raw: {} };

  it('delivery makes the money pending, and a payout in the same reply makes it paid', async () => {
    const a = service(base);
    await a.svc.applyTrackResult(base as any, delivered as any);
    expect(a.update.mock.calls[0][0].data.paymentState).toBe(PaymentState.PENDING);
    const b = service(base);
    await b.svc.applyTrackResult(base as any, { ...delivered, payment: { paid: true, amountPaid: 1400, reference: 'P1' } } as any);
    expect(b.update.mock.calls[0][0].data).toMatchObject({ paymentState: PaymentState.PAID, paidAmount: 1400, paymentRef: 'P1' });
  });

  it('a parcel still on the road records no money', async () => {
    const a = service(base);
    await a.svc.applyTrackResult(base as any, { ...delivered, status: ShipmentStatus.IN_TRANSIT, payment: { paid: true, amountPaid: 5 } } as any);
    expect(a.update.mock.calls[0][0].data.paymentState).toBeUndefined();
    expect(a.update.mock.calls[0][0].data.paidAmount).toBeUndefined();
  });

  it('applyPayment stamps the check even when the courier knew nothing', async () => {
    const a = service({ ...base, status: ShipmentStatus.DELIVERED, isTerminal: true });
    await a.svc.applyPayment({ ...base, status: ShipmentStatus.DELIVERED, isTerminal: true } as any, undefined);
    expect(a.update.mock.calls[0][0].data).toMatchObject({ paymentState: PaymentState.PENDING, paymentCheckedAt: expect.any(Date) });
  });
});

describe('cancelling a shipment twice', () => {
  const row = { id: 's1', tenantId: 't', courier: Courier.MNP, trackingNumber: 'CN1', accountId: 'a1', status: ShipmentStatus.CANCELLED, rawStatus: 'Cancelled', isTerminal: true, codAmount: 0, events: [] };
  const service = (shipment: any) => {
    const prisma: any = { shipment: { findFirst: jest.fn(async () => shipment), update: jest.fn() } };
    const adapter = { cancel: jest.fn() };
    const svc = new ShipmentsService(prisma, { get: () => adapter } as any, {} as any, { enqueue: jest.fn() } as any);
    return { svc, adapter, prisma };
  };

  it('answers ok without asking the courier again', async () => {
    const { svc, adapter, prisma } = service(row);
    await expect(svc.cancel({ id: 't' } as any, 's1')).resolves.toMatchObject({ ok: true, message: 'Already cancelled' });
    expect(adapter.cancel).not.toHaveBeenCalled();
    expect(prisma.shipment.update).not.toHaveBeenCalled();
  });

  it('still refuses a parcel that was delivered', async () => {
    const { svc } = service({ ...row, status: ShipmentStatus.DELIVERED });
    await expect(svc.cancel({ id: 't' } as any, 's1')).rejects.toThrow('already DELIVERED');
  });
});
