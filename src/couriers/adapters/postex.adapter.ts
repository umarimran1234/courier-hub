import { Injectable, Logger } from '@nestjs/common';
import { Courier, ShipmentStatus } from '@prisma/client';
import {
  AccountContext,
  BookingInput,
  BookingResult,
  Capabilities,
  CityInfo,
  CourierAdapter,
  PaymentInfo,
  TrackEvent,
  TrackResult,
} from '../courier.types';
import { CourierError } from '../courier.errors';
import { CourierHttp, asJson } from '../http-client';
import { mapStatus, resolveCurrent } from '../status-mapper';
import { chunk, normalizePkPhone, parseCourierDate, pick } from '../util';

/**
 * PostEx Merchant API (v4.1.9). Base: https://api.postex.pk/services/integration/api/order
 * Auth: `token` header (merchant API key from the PostEx dashboard).
 *
 * Built from PostEx's "Merchant API Integration Guide" v4.1.9 (docs/postex-merchant-api-guide-v4.1.9.pdf). The guide's
 * sample responses are loose, so tracking fields are still read defensively (several aliases).
 * UAT host: https://stg-api.postex.pk (used when the account is marked sandbox).
 */
const BASE = 'https://api.postex.pk/services/integration/api/order';
/** The UAT host from the PostEx guide (v4.1.9), used when the account is marked as sandbox. */
const UAT = 'https://stg-api.postex.pk/services/integration/api/order';
/** Third-party PostEx clients report a limit of 10 tracking numbers per bulk request. */
const BULK_SIZE = 10;
const NOT_FOUND_RE = /not found|no order|no record|invalid (tracking|order)|does not exist|no data/i;

@Injectable()
export class PostexAdapter implements CourierAdapter {
  readonly courier = Courier.POSTEX;
  readonly requiredCredentials = ['token'];
  private readonly log = new Logger('PostEx');
  readonly capabilities: Capabilities = {
    book: { supported: true, verified: true },
    track: { supported: true, verified: false },
    trackBulk: { supported: true, verified: false },
    cancel: { supported: true, verified: true },
    label: { supported: true, verified: false },
    cities: { supported: true, verified: true },
    webhook: { supported: false, verified: true },
    paymentStatus: { supported: true, verified: true },
    statusCatalog: { supported: true, verified: true },
  };

  private http(ctx: AccountContext) {
    return new CourierHttp('POSTEX', ctx.credentials.baseUrl || (ctx.sandbox ? UAT : BASE), { token: String(ctx.credentials.token || '') });
  }

  private body(res: { status: number; data: any }, what: string) {
    const body = asJson(res.data);
    if (res.status === 401 || res.status === 403) {
      throw new CourierError('POSTEX', 'Unauthorized: invalid or expired API token', { httpStatus: res.status, raw: body });
    }
    const code = String(pick(body, 'statusCode') ?? res.status);
    if (!code.startsWith('2')) {
      const msg = pick(body, 'statusMessage', 'message', 'error') ?? `HTTP ${res.status}`;
      throw new CourierError('POSTEX', `${what} failed: ${msg}`, { httpStatus: res.status, raw: body });
    }
    return body;
  }

  async verifyCredentials(ctx: AccountContext): Promise<void> {
    const res = await this.http(ctx).request({ method: 'GET', url: '/v2/get-operational-city' });
    this.body(res, 'Credential check');
  }

  async book(ctx: AccountContext, input: BookingInput): Promise<BookingResult> {
    const orderType = input.orderType === 'REVERSE' ? 'Reverse' : input.orderType === 'REPLACEMENT' ? 'Replacement' : 'Normal';
    const payload: Record<string, any> = {
      cityName: input.consignee.city,
      customerName: input.consignee.name,
      customerPhone: normalizePkPhone(input.consignee.phone),
      deliveryAddress: input.consignee.address,
      invoiceDivision: 1,
      invoicePayment: String(Math.round(input.codAmount)),
      items: input.pieces,
      // Mandatory in the guide (3.5.2), in kilograms.
      bookingWeight: Math.round(input.weightKg * 1000) / 1000,
      orderDetail: input.itemsDescription || `Order ${input.orderRef}`,
      orderRefNumber: input.orderRef,
      orderType,
      transactionNotes: input.remarks || '',
      pickupAddressCode: input.pickupAddressCode || ctx.credentials.pickupAddressCode || '',
    };
    if (ctx.credentials.storeAddressCode) payload.storeAddressCode = ctx.credentials.storeAddressCode;
    if (ctx.credentials.returnAddressCode) payload.returnAddressCode = ctx.credentials.returnAddressCode;

    input.onSubmit?.();
    const res = await this.http(ctx).request({ method: 'POST', url: '/v3/create-order', data: payload, headers: { 'Content-Type': 'application/json' } }, { retries: 0 });
    const body = this.body(res, 'Create order');
    const tn = pick(body?.dist, 'trackingNumber', 'tracking_number');
    // Nobody can say the parcel wasn't booked, so the caller must not just try again.
    if (!tn) throw new CourierError('POSTEX', 'Create order succeeded but no tracking number was returned', { retriable: true, raw: body });
    return { trackingNumber: String(tn), raw: body };
  }

  async track(ctx: AccountContext, trackingNumber: string): Promise<TrackResult> {
    const res = await this.http(ctx).request({ method: 'GET', url: `/v1/track-order/${encodeURIComponent(trackingNumber)}` });
    const raw = asJson(res.data);
    if (res.status === 401 || res.status === 403) this.body(res, 'Track');
    const code = String(pick(raw, 'statusCode') ?? res.status);
    const msg = String(pick(raw, 'statusMessage', 'message') ?? '');
    if (!code.startsWith('2')) {
      if (res.status === 404 || NOT_FOUND_RE.test(msg)) return this.notFound(trackingNumber, raw);
      throw new CourierError('POSTEX', `Track failed: ${msg || code}`, { raw, httpStatus: res.status });
    }
    const dist = pick(raw, 'dist', 'data', 'result');
    if (!dist) return this.notFound(trackingNumber, raw);
    return this.parseTracking(trackingNumber, this.unwrap(Array.isArray(dist) ? dist[0] : dist), raw);
  }

  async trackMany(ctx: AccountContext, trackingNumbers: string[]): Promise<TrackResult[]> {
    const out: TrackResult[] = [];
    for (const group of chunk(trackingNumbers, BULK_SIZE)) {
      let parsed: TrackResult[] | null = null;
      try {
        // The live API requires a `TrackingNumbers` request parameter (a JSON body is not accepted).
        const res = await this.http(ctx).request({
          method: 'GET',
          url: '/v1/track-bulk-order',
          params: { TrackingNumbers: group.join(',') },
        });
        const raw = asJson(res.data);
        const code = String(pick(raw, 'statusCode') ?? res.status);
        const dist = pick(raw, 'dist', 'data', 'result');
        if (code.startsWith('2') && Array.isArray(dist)) {
          const byTn = new Map<string, any>();
          for (const row of dist) {
            const d = this.unwrap(row);
            // A row without any status (e.g. only an error message) counts as missing and is looked up on its own.
            if (!pick(d, 'transactionStatus', 'orderStatus', 'status', 'transactionStatusHistory')) continue;
            const tn = pick(d, 'trackingNumber', 'tracking_number');
            if (tn) byTn.set(String(tn), d);
          }
          // Only trust bulk if it returned a row for every number; otherwise fall back per-number for the misses.
          parsed = group.map((tn) => (byTn.has(tn) ? this.parseTracking(tn, byTn.get(tn), raw) : (null as any)));
          const missing = group.filter((_, i) => !parsed![i]);
          for (const tn of missing) {
            parsed[group.indexOf(tn)] = await this.track(ctx, tn);
          }
        }
      } catch (e) {
        if (e instanceof CourierError && /Unauthorized/.test(e.message)) throw e;
        parsed = null;
      }
      if (!parsed) {
        this.log.warn(`bulk tracking unusable, looking up ${group.length} parcel(s) one by one`);
        parsed = [];
        for (const tn of group) {
          try {
            parsed.push(await this.track(ctx, tn));
          } catch (e) {
            if (e instanceof CourierError && /Unauthorized/.test(e.message)) throw e;
            parsed.push({ ...this.notFound(tn, { error: (e as Error).message }), found: false });
          }
        }
      }
      out.push(...parsed);
    }
    return out;
  }

  async cancel(ctx: AccountContext, trackingNumber: string) {
    const res = await this.http(ctx).request({ method: 'PUT', url: '/v1/cancel-order', data: { trackingNumber }, headers: { 'Content-Type': 'application/json' } }, { retries: 0 });
    const body = this.body(res, 'Cancel order');
    return { ok: true, message: String(pick(body, 'statusMessage') ?? 'Cancelled'), raw: body };
  }

  /** Airway bill (guide 3.10): GET /v1/getinvoice?trackingNumbers=CX-1,CX-2 answers with a PDF. */
  async getLabel(ctx: AccountContext, trackingNumber: string): Promise<{ contentType: string; data: Buffer }> {
    const res = await this.http(ctx).request({ method: 'GET', url: '/v1/getinvoice', params: { trackingNumbers: trackingNumber } }, { responseType: 'arraybuffer' });
    const buf = Buffer.isBuffer(res.data) ? res.data : Buffer.from(res.data as ArrayBuffer);
    if (buf.subarray(0, 4).toString('latin1') === '%PDF') return { contentType: 'application/pdf', data: buf };
    let body: any;
    try {
      body = JSON.parse(buf.toString('utf8'));
    } catch {
      throw new CourierError('POSTEX', `Airway bill: PostEx sent no PDF (HTTP ${res.status})`, { httpStatus: res.status });
    }
    this.body({ status: res.status, data: body }, 'Airway bill');
    throw new CourierError('POSTEX', 'Airway bill: PostEx answered without a PDF', { raw: body });
  }

  async getCities(ctx: AccountContext): Promise<CityInfo[]> {
    const res = await this.http(ctx).request({ method: 'GET', url: '/v2/get-operational-city' });
    const body = this.body(res, 'Get cities');
    const list: any[] = Array.isArray(body?.dist) ? body.dist : [];
    return list
      .map((c) => ({ name: String(pick(c, 'operationalCityName', 'cityName', 'name') ?? ''), extra: c }))
      .filter((c) => c.name);
  }

  async getPaymentStatus(ctx: AccountContext, trackingNumber: string) {
    const res = await this.http(ctx).request({ method: 'GET', url: `/v1/payment-status/${encodeURIComponent(trackingNumber)}` });
    return this.body(res, 'Payment status');
  }

  /**
   * Payment status (guide 3.14) for each parcel, one call each (the guide has no bulk version), four at a time.
   * A parcel PostEx doesn't know is left out; a bad token stops the whole run.
   */
  async getPayments(ctx: AccountContext, trackingNumbers: string[]): Promise<{ trackingNumber: string; payment: PaymentInfo }[]> {
    const out: { trackingNumber: string; payment: PaymentInfo }[] = [];
    for (const group of chunk(trackingNumbers, 4)) {
      const rows = await Promise.all(
        group.map(async (tn) => {
          try {
            const res = await this.http(ctx).request({ method: 'GET', url: `/v1/payment-status/${encodeURIComponent(tn)}` });
            return { trackingNumber: tn, payment: this.parsePayment(this.body(res, 'Payment status')?.dist) };
          } catch (e) {
            if (e instanceof CourierError && /Unauthorized/.test(e.message)) throw e;
            this.log.warn(`payment status for ${tn} unavailable: ${(e as Error).message}`);
            return null;
          }
        }),
      );
      out.push(...rows.filter((r): r is { trackingNumber: string; payment: PaymentInfo } => !!r));
    }
    return out;
  }

  /** Guide 3.14 reply: `settle` (paid out or not), `settlementDate`, and the upfront and reserve payment dates and receipts. */
  private parsePayment(dist: any): PaymentInfo {
    const flag = pick(dist, 'settle');
    const paid = flag === true || String(flag).toLowerCase() === 'true';
    const text = (v: unknown) => (String(v ?? '').trim() ? String(v).trim() : undefined);
    const receipt1 = text(pick(dist, 'cprNumber_1'));
    const receipt2 = text(pick(dist, 'cprNumber_2'));
    return {
      paid: paid ? true : undefined,
      paidAt: paid ? parseCourierDate(pick(dist, 'settlementDate')) : undefined,
      reference: receipt1 ?? receipt2,
      detail: {
        settled: flag === undefined ? undefined : paid,
        settlementDate: text(pick(dist, 'settlementDate')),
        upfrontPaymentDate: text(pick(dist, 'upfrontPaymentDate')),
        reservePaymentDate: text(pick(dist, 'reservePaymentDate')),
        receipt1,
        receipt2,
      },
    };
  }

  /**
   * Money fields on the order itself (guide 3.8). They are mostly zero; reversal fee and tax only appear when a
   * delivered parcel was reversed, so they are kept as the courier's charges.
   */
  private paymentFromOrder(d: any): PaymentInfo | undefined {
    const n = (key: string) => {
      const v = Number(pick(d, key));
      return Number.isFinite(v) && v !== 0 ? v : undefined;
    };
    const fee = (n('reversalFee') ?? 0) + (n('reversalTax') ?? 0);
    const detail = {
      upfrontPayment: n('upfrontPayment'),
      reservePayment: n('reservePayment'),
      balancePayment: n('balancePayment'),
      reversalFee: n('reversalFee'),
      reversalTax: n('reversalTax'),
    };
    if (Object.values(detail).every((v) => v === undefined)) return undefined;
    return { fees: fee > 0 ? Math.round(fee * 100) / 100 : undefined, detail };
  }

  async getStatusCatalog(ctx: AccountContext) {
    const res = await this.http(ctx).request({ method: 'GET', url: '/v1/get-order-status' });
    return this.body(res, 'Order status list');
  }

  // ---------------------------------------------------------------- parsing

  private notFound(trackingNumber: string, raw: unknown): TrackResult {
    return { trackingNumber, found: false, status: ShipmentStatus.UNKNOWN, rawStatus: 'NOT_FOUND', events: [], raw };
  }

  /** Some PostEx responses nest the order fields under `trackingResponse`. */
  private unwrap(row: any): any {
    return row?.trackingResponse ? { ...row, ...row.trackingResponse } : row;
  }

  private parseTracking(trackingNumber: string, d: any, raw: unknown): TrackResult {
    const history: any[] = pick(d, 'transactionStatusHistory', 'statusHistory', 'history', 'trackingHistory') ?? [];
    const events: TrackEvent[] = (Array.isArray(history) ? history : []).map((h, i) => {
      const rawStatus = String(pick(h, 'transactionStatusMessage', 'statusMessage', 'transactionStatus', 'status', 'message') ?? '');
      const code = pick(h, 'transactionStatusMessageCode', 'statusCode', 'code');
      const when = parseCourierDate(pick(h, 'modifiedDatetime', 'updatedAt', 'createDatetime', 'createdDatetime', 'dateTime', 'datetime', 'date', 'transactionDate'));
      return {
        // The code decides: the text of 0013 ends in a free-text reason. Codes are four digits ("0013").
        status: mapStatus(Courier.POSTEX, rawStatus, code != null && /^\d+$/.test(String(code).trim()) ? String(code).trim().padStart(4, '0') : code).status,
        rawStatus: rawStatus + (code ? ` [${code}]` : ''),
        occurredAt: when ?? new Date(i), // keep API order if unparsable
        note: pick(h, 'reason', 'remarks', 'note'),
      };
    });

    const headline = String(pick(d, 'transactionStatus', 'orderStatus', 'status') ?? '');
    const cur = resolveCurrent(events);
    const headMap = headline ? mapStatus(Courier.POSTEX, headline) : undefined;
    // Headline status is the courier's authoritative "current" value; fall back to history.
    const status = headMap?.matched ? headMap.status : cur?.status ?? ShipmentStatus.UNKNOWN;
    const rawStatus = headline || cur?.rawStatus || '';

    const delivered = events.filter((e) => e.status === ShipmentStatus.DELIVERED).sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime()).pop();
    return {
      trackingNumber,
      found: true,
      status,
      rawStatus,
      events,
      deliveredAt: status === ShipmentStatus.DELIVERED ? delivered?.occurredAt : undefined,
      receiverName: pick(d, 'receivedBy', 'receiverName'),
      payment: this.paymentFromOrder(d),
      raw,
    };
  }
}
