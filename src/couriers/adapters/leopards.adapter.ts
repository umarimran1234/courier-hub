import { Injectable } from '@nestjs/common';
import { Courier, ShipmentStatus } from '@prisma/client';
import { createHash } from 'crypto';
import {
  AccountContext,
  BookingInput,
  BookingResult,
  Capabilities,
  CityInfo,
  CourierAdapter,
  FoundBooking,
  SettlementQuery,
  ShipperAdvice,
  ShipperAdviceQuery,
  ShipperAdviceReply,
  TrackEvent,
  TrackResult,
} from '../courier.types';
import { CourierError, NotSupportedError } from '../courier.errors';
import { CourierHttp, asJson } from '../http-client';
import { mapStatus, resolveCurrent } from '../status-mapper';
import { TtlCache, chunk, normalizePkPhone, parseCourierDate, pick } from '../util';

/**
 * Leopards (LCS) Merchant API.
 *  prod:    https://merchantapi.leopardscourier.com/api/
 *  staging: https://merchantapistaging.leopardscourier.com/api/
 * Auth: api_key + api_password sent with every request.
 * From "eCom Merchant APIs V2" and "Push API 1.0". Calls are POSTed as JSON, except payments, charges, invoices
 * and proof of delivery: Leopards only takes those as GET, with the login in the query string (a POST is refused).
 *
 * Nothing here has been run with a real account yet; the test server answers and refuses a wrong API key.
 * The document spells the tracking history keys two ways (JSON vs XML sample), so both are read.
 */
const PROD = 'https://merchantapi.leopardscourier.com/api/';
const STAGING = 'https://merchantapistaging.leopardscourier.com/api/';

interface LcsCity extends CityInfo {
  id: string;
}

const AUTH_ERROR = /unauthori[sz]ed|authenticat|invalid (api|key|password)|credential/i;
/** A refusal that is only about the numbers asked for, e.g. "Invalid tracking number" or "No record found". */
const UNKNOWN_NUMBER =
  /(track(ing)?|\bcn\b|consignment|packet|shipment|record|data|result)[^.]{0,30}(not found|not exist|invalid)|\b(no|invalid)\s+(valid\s+)?(track|\bcn\b|consignment|packet|shipment|record|data|result)/i;

const ADVICE_PAGE = 100;
const ADVICE_MAX = 1000;
const ADVICE_DEFAULT_DAYS = 30;
const ADVICE_CODE: Partial<Record<ShipperAdviceReply['action'], string>> = { REATTEMPT: 'RA', RETURN: 'RT' };

const isoDay = (daysAgo: number) => new Date(Date.now() + 5 * 3600_000 - daysAgo * 86_400_000).toISOString().slice(0, 10);
const amount = (value: unknown) => {
  const n = Number(value);
  return value === undefined || value === null || value === '' || !Number.isFinite(n) ? null : n;
};

const isOk = (body: any) => {
  const st = pick(body, 'status');
  return st === 1 || st === '1' || st === true;
};

@Injectable()
export class LeopardsAdapter implements CourierAdapter {
  readonly courier = Courier.LEOPARDS;
  readonly requiredCredentials = ['apiKey', 'apiPassword'];
  /** `verified: false` until each has been run with a real account. */
  readonly capabilities: Capabilities = {
    book: { supported: true, verified: false },
    track: { supported: true, verified: false },
    trackBulk: { supported: true, verified: false },
    cancel: { supported: true, verified: false },
    label: { supported: true, verified: false }, // slip_link returned at booking time
    cities: { supported: true, verified: false },
    webhook: { supported: true, verified: false },
    paymentStatus: { supported: true, verified: false },
    statusCatalog: { supported: false, verified: true },
  };

  private cityCache = new TtlCache<LcsCity[]>(6 * 60 * 60 * 1000);

  private http(ctx: AccountContext) {
    return new CourierHttp('LEOPARDS', ctx.credentials.baseUrl || (ctx.sandbox ? STAGING : PROD));
  }

  private auth(ctx: AccountContext) {
    return { api_key: ctx.credentials.apiKey, api_password: ctx.credentials.apiPassword };
  }

  private ensureOk(body: any, what: string) {
    if (typeof body === 'string') throw new CourierError('LEOPARDS', `${what}: Leopards sent an unreadable answer`, { raw: body });
    if (!isOk(body)) {
      const reason = this.reason(body);
      throw new CourierError('LEOPARDS', `${AUTH_ERROR.test(reason) ? 'Unauthorized: ' : ''}${what} failed: ${reason}`, { raw: body });
    }
    return body;
  }

  /** Errors come as text, or as an object of problems per field or per parcel. */
  private reason(body: any): string {
    const err = pick(body, 'error', 'message');
    if (err && typeof err === 'object') {
      return Object.entries(err).slice(0, 10).map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join('; ');
    }
    return err === undefined ? 'no reason given' : String(err);
  }

  /** A read (cities, tracking). Anything that isn't Leopards' own JSON answer is an error, never "no data". */
  private async read(ctx: AccountContext, url: string, data: Record<string, unknown>, what: string, method: 'GET' | 'POST' = 'POST') {
    const input = { ...this.auth(ctx), ...data };
    const res = await this.http(ctx).request({ method, url, ...(method === 'GET' ? { params: input } : { data: input }) });
    const body = asJson(res.data);
    const readable = !!body && typeof body === 'object' && pick(body, 'status') !== undefined;
    if (res.status === 401 || res.status === 403) {
      const reason = readable ? pick(body, 'error', 'message') : undefined;
      throw new CourierError('LEOPARDS', `Unauthorized: ${what} was refused (HTTP ${res.status})${reason ? `: ${reason}` : ''}`, { httpStatus: res.status, raw: body });
    }
    if (!readable) throw new CourierError('LEOPARDS', `${what}: Leopards sent an unreadable answer (HTTP ${res.status})`, { httpStatus: res.status, raw: body });
    return body;
  }

  async verifyCredentials(ctx: AccountContext): Promise<void> {
    await this.getCities(ctx, true);
  }

  async getCities(ctx: AccountContext, force = false): Promise<LcsCity[]> {
    const key = createHash('sha256').update(JSON.stringify([ctx.sandbox, ctx.credentials.baseUrl, ctx.credentials.apiKey, ctx.credentials.apiPassword])).digest('hex');
    if (!force) {
      const c = this.cityCache.get(key);
      if (c) return c;
    }
    const body = this.ensureOk(await this.read(ctx, 'getAllCities/format/json/', {}, 'Get cities'), 'Get cities');
    const list: any[] = Array.isArray(body.city_list) ? body.city_list : [];
    const cities: LcsCity[] = list
      .map((c) => ({ id: String(pick(c, 'id', 'city_id')), name: String(pick(c, 'name', 'city_name') ?? ''), extra: c }))
      .filter((c) => c.id && c.name);
    this.cityCache.set(key, cities);
    return cities;
  }

  private async resolveCity(ctx: AccountContext, name: string): Promise<LcsCity> {
    if (/^\d+$/.test(name.trim())) return { id: name.trim(), name };
    // A parcel must not go to a city that merely looks like the one typed, so only the exact name counts.
    const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');
    const cities = await this.getCities(ctx);
    const hit = cities.find((c) => !!plain(name) && plain(c.name) === plain(name));
    if (!hit) {
      const sample = cities.filter((c) => plain(c.name).startsWith(plain(name).slice(0, 2))).slice(0, 5).map((c) => c.name);
      throw new CourierError('LEOPARDS', `Unknown destination city "${name}"${sample.length ? `. Did you mean: ${sample.join(', ')}?` : ''}`, { retriable: false });
    }
    const allowed = pick(hit.extra, 'allow_as_destination');
    if (allowed === false || allowed === 0 || allowed === '0') {
      throw new CourierError('LEOPARDS', `Leopards does not deliver to "${hit.name}"`, { retriable: false });
    }
    return hit;
  }

  async book(ctx: AccountContext, input: BookingInput): Promise<BookingResult> {
    if (input.orderType && input.orderType !== 'NORMAL') {
      throw new CourierError('LEOPARDS', 'Only normal Leopards shipments can be booked here (no reverse or replacement orders)', { retriable: false });
    }
    const shipperId = String(ctx.credentials.shipperId ?? '').trim();
    if (shipperId && !/^\d+$/.test(shipperId)) throw new CourierError('LEOPARDS', 'shipperId must be the number Leopards gave the shipper', { retriable: false });
    const dest = await this.resolveCity(ctx, input.consignee.city);
    const origin = ctx.credentials.originCityId ? String(ctx.credentials.originCityId) : 'self';
    const form: Record<string, any> = {
      ...this.auth(ctx),
      booked_packet_weight: Math.round(input.weightKg * 1000), // grams
      booked_packet_no_piece: input.pieces,
      booked_packet_collect_amount: Math.round(input.codAmount),
      booked_packet_order_id: input.orderRef,
      origin_city: origin,
      destination_city: dest.id,
      // 'self' = use the shipper details registered on the Leopards account
      ...(shipperId ? { shipment_id: Number(shipperId) } : {}),
      shipment_name_eng: ctx.credentials.shipperName || 'self',
      shipment_email: ctx.credentials.shipperEmail || 'self',
      shipment_phone: ctx.credentials.shipperPhone || 'self',
      shipment_address: ctx.credentials.shipperAddress || 'self',
      consignment_name_eng: input.consignee.name,
      consignment_email: input.consignee.email || ctx.credentials.fallbackEmail || '',
      consignment_phone: normalizePkPhone(input.consignee.phone),
      consignment_phone_two: input.consignee.phone2 ? normalizePkPhone(input.consignee.phone2) : '',
      consignment_address: input.consignee.address,
      special_instructions: input.remarks || input.itemsDescription || 'Handle with care',
      shipment_type: input.serviceCode || ctx.credentials.shipmentType || '',
    };
    // Never retried: a second try could book the same parcel twice.
    input.onSubmit?.();
    const res = await this.http(ctx).request({ method: 'POST', url: 'bookPacket/format/json/', data: form }, { retries: 0 });
    const answer = asJson(res.data);
    // An answer that can't be read doesn't say the parcel wasn't booked, so the caller must not just try again.
    if (!answer || typeof answer !== 'object' || pick(answer, 'status') === undefined) {
      throw new CourierError('LEOPARDS', `Book packet: Leopards sent an unreadable answer (HTTP ${res.status}). Check the Leopards portal before booking again.`, { retriable: true, raw: answer });
    }
    const body = this.ensureOk(answer, 'Book packet');
    const tn = pick(body, 'track_number', 'cn_number');
    if (!tn) throw new CourierError('LEOPARDS', 'Booking succeeded but no track_number was returned', { retriable: true, raw: body });
    return { trackingNumber: String(tn), labelUrl: pick(body, 'slip_link') ? String(pick(body, 'slip_link')) : undefined, raw: body };
  }

  async track(ctx: AccountContext, trackingNumber: string): Promise<TrackResult> {
    const [r] = await this.trackMany(ctx, [trackingNumber]);
    return r;
  }

  async trackMany(ctx: AccountContext, trackingNumbers: string[]): Promise<TrackResult[]> {
    const results: TrackResult[] = [];
    for (const group of chunk(trackingNumbers, 25)) {
      const body = await this.read(ctx, 'trackBookedPacket/format/json/', { track_numbers: group.join(',') }, 'Tracking');
      const ok = isOk(body);
      if (!ok) {
        // Only a refusal about the numbers themselves means "not found"; anything else is a real problem.
        const reason = this.reason(body);
        if (AUTH_ERROR.test(reason)) throw new CourierError('LEOPARDS', `Unauthorized: ${reason}`, { raw: body });
        if (!UNKNOWN_NUMBER.test(reason)) throw new CourierError('LEOPARDS', `Tracking failed: ${reason}`, { raw: body });
        // One bad number can fail the whole call: split until only the bad one is left out.
        if (group.length > 1) {
          const half = Math.ceil(group.length / 2);
          results.push(...(await this.trackMany(ctx, group.slice(0, half))), ...(await this.trackMany(ctx, group.slice(half))));
          continue;
        }
      }
      const list: any[] = ok ? (Array.isArray(body.packet_list) ? body.packet_list : body.packet_list ? [body.packet_list] : []) : [];
      const byTn = new Map<string, any>();
      for (const p of list) {
        const tn = pick(p, 'track_number', 'cn_number', 'tracking_number');
        if (tn) byTn.set(String(tn).toUpperCase(), p);
      }
      for (const tn of group) {
        const p = byTn.get(tn.toUpperCase());
        results.push(p ? this.parsePacket(tn, p, body) : { trackingNumber: tn, found: false, status: ShipmentStatus.UNKNOWN, rawStatus: 'NOT_FOUND', events: [], raw: body });
      }
    }
    return results;
  }

  async cancel(ctx: AccountContext, trackingNumber: string) {
    const res = await this.http(ctx).request(
      { method: 'POST', url: 'cancelBookedPackets/format/json/', data: { ...this.auth(ctx), cn_numbers: trackingNumber } },
      { retries: 0 },
    );
    const body = this.ensureOk(asJson(res.data), 'Cancel packet');
    return { ok: true, message: String(pick(body, 'message') ?? 'Cancelled'), raw: body };
  }

  async getLabel(): Promise<never> {
    // The slip link is returned when booking and stored on the shipment (see ShipmentsService.getLabel).
    throw new NotSupportedError('LEOPARDS', 'Label re-generation (use the stored slip link from booking)');
  }

  // ---------------------------------------------------------------- push updates

  /** One entry of `data` in a push: cn_number, status, receiver_name, reason, activity_date (Push API 1.0). */
  parseWebhook(p: any) {
    const tn = pick(p, 'cn_number', 'track_number', 'tracking_number');
    const st = pick(p, 'status');
    if (!tn || !st) return null;
    return {
      trackingNumber: String(tn).trim(),
      rawStatus: String(st).trim(),
      occurredAt: parseCourierDate(pick(p, 'activity_date')),
      note: pick(p, 'reason') ? String(pick(p, 'reason')) : undefined,
      receiverName: pick(p, 'receiver_name') ? String(pick(p, 'receiver_name')) : undefined,
    };
  }

  webhookReply(outcome: 'accepted' | 'unauthorized' | 'invalid', errors: string[]) {
    return { status: { accepted: 202, unauthorized: 401, invalid: 400 }[outcome], body: [{ status: outcome === 'accepted' ? 1 : 0, errors }] };
  }

  // ---------------------------------------------------------------- money

  /** Leopards' rows for a report. "No record" is an empty list, not an error. */
  private async rows(ctx: AccountContext, url: string, data: Record<string, unknown>, what: string, list: string, method: 'GET' | 'POST' = 'GET'): Promise<any[]> {
    const body = await this.read(ctx, url, data, what, method);
    if (!isOk(body)) {
      const reason = this.reason(body);
      if (!AUTH_ERROR.test(reason) && UNKNOWN_NUMBER.test(reason)) return [];
    }
    const found = this.ensureOk(body, what)[list];
    return Array.isArray(found) ? found : [];
  }

  private sameCn(value: unknown, trackingNumber: string) {
    return String(value ?? '').trim().toUpperCase() === trackingNumber.trim().toUpperCase();
  }

  async getPaymentStatus(ctx: AccountContext, trackingNumber: string) {
    const payments = await this.rows(ctx, 'getPaymentDetails/format/json/', { cn_numbers: trackingNumber }, 'Payment details', 'payment_list');
    const p = payments.find((row) => this.sameCn(pick(row, 'booked_packet_cn'), trackingNumber)) ?? (payments.length === 1 ? payments[0] : undefined);
    // Charges only exist once invoiced, and must not hide the payment answer.
    let c: any;
    try {
      const charges = await this.rows(ctx, 'getShippingCharges/format/json/', { cn_numbers: trackingNumber }, 'Shipping charges', 'data');
      c = charges.find((row) => this.sameCn(pick(row, 'cn_number'), trackingNumber));
    } catch (e) {
      if (e instanceof CourierError && /Unauthorized/.test(e.message)) throw e;
    }
    return {
      trackingNumber,
      status: pick(p, 'status') ?? null,
      paymentMethod: pick(p, 'payment_method') ?? null,
      billingMethod: pick(p, 'billing_method') ?? pick(c, 'billing_method') ?? null,
      reference: pick(p, 'invoice_cheque_no') ?? pick(c, 'invoice_cheque_no') ?? null,
      paidOn: pick(p, 'invoice_cheque_date') ?? pick(c, 'invoice_cheque_date') ?? null,
      message: pick(p, 'message') ?? null,
      codAmount: amount(pick(c, 'booked_packet_collect_amount')),
      charges: c
        ? {
            weightCharged: amount(pick(c, 'weight_charged')),
            shipping: amount(pick(c, 'shipment_charges')),
            cashHandling: amount(pick(c, 'cash_handling_charges')),
            returning: amount(pick(c, 'return_charges')),
            insurance: amount(pick(c, 'insurance_charges')),
            fuel: amount(pick(c, 'fuel_surcharge_amount')),
            gst: amount(pick(c, 'gst_amount')),
            net: amount(pick(c, 'net_charges')),
            gross: amount(pick(c, 'gross_charges')),
          }
        : null,
    };
  }

  /**
   * Payouts Leopards lists. Its document shows no dates, but the live server refuses the call without
   * `start_date` and `end_date` (found by trying), so they are always sent: the last 90 days unless asked otherwise.
   * The same range is applied again here, in case Leopards ignores it.
   */
  async listSettlements(ctx: AccountContext, q: SettlementQuery) {
    const all = await this.rows(ctx, 'getInvoices/format/json/', { start_date: q.from ?? isoDay(90), end_date: q.to ?? isoDay(0) }, 'Invoices', 'data');
    const day = (value: unknown) => {
      const at = parseCourierDate(value ? String(value) : undefined);
      return at ? new Date(at.getTime() + 5 * 3600_000).toISOString().slice(0, 10) : null;
    };
    const data = all
      .map((row) => ({
        reference: String(pick(row, 'invoice_cheque_no') ?? ''),
        date: day(pick(row, 'invoice_cheque_date')),
        amount: amount(pick(row, 'invoice_cheque_amount')),
        bank: pick(row, 'bank_name') ?? null,
        method: pick(row, 'payment_method_name') ?? null,
        status: pick(row, 'pay_status_name') ?? null,
      }))
      // A payout whose date can't be read is shown rather than silently left out.
      .filter((row) => !row.date || ((!q.from || row.date >= q.from) && (!q.to || row.date <= q.to)));
    return { data, meta: { count: data.length, totalAmount: Math.round(data.reduce((sum, row) => sum + (row.amount ?? 0), 0) * 100) / 100 } };
  }

  // ---------------------------------------------------------------- loadsheet

  async createLoadsheet(ctx: AccountContext, input: { trackingNumbers: string[]; riderName: string; riderCode: string }) {
    const res = await this.http(ctx).request(
      {
        method: 'POST',
        url: 'generateLoadSheet/format/json/',
        data: { ...this.auth(ctx), cn_numbers: input.trackingNumbers, courier_name: input.riderName, courier_code: input.riderCode },
      },
      { retries: 0 },
    );
    const answer = asJson(res.data);
    const unclear = (why: string) => new CourierError('LEOPARDS', `Loadsheet: ${why}`, { retriable: true, httpStatus: res.status, raw: answer });
    if (!answer || typeof answer !== 'object' || pick(answer, 'status') === undefined) throw unclear(`Leopards sent an unreadable answer (HTTP ${res.status})`);
    const id = pick(this.ensureOk(answer, 'Loadsheet'), 'load_sheet_id');
    if (!id) throw unclear('Leopards accepted it but sent no loadsheet number');
    return { id: String(id) };
  }

  async downloadLoadsheet(ctx: AccountContext, id: string) {
    const res = await this.http(ctx).request(
      { method: 'POST', url: 'downloadLoadSheet/', data: { ...this.auth(ctx), load_sheet_id: /^\d+$/.test(id) ? Number(id) : id, response_type: 'PDF' } },
      { responseType: 'arraybuffer' },
    );
    const data = Buffer.isBuffer(res.data) ? res.data : Buffer.from(res.data as ArrayBuffer);
    if (data.subarray(0, 4).toString('latin1') === '%PDF') return { contentType: 'application/pdf', data };
    const body = asJson(data.toString('utf8'));
    if (body && typeof body === 'object') this.ensureOk(body, 'Loadsheet download');
    throw new CourierError('LEOPARDS', `Loadsheet download: Leopards sent no PDF (HTTP ${res.status})`, { httpStatus: res.status });
  }

  // ---------------------------------------------------------------- failed deliveries (shipper advice)

  /**
   * The document describes this call twice, with different field names. Both sets are sent and both answers are read,
   * until the test server shows which one is real.
   */
  private async advices(ctx: AccountContext, q: ShipperAdviceQuery): Promise<{ id?: string; given: boolean; advice: ShipperAdvice }[]> {
    const from = q.from ?? (q.trackingNumber ? '' : isoDay(ADVICE_DEFAULT_DAYS));
    const to = q.to ?? (q.trackingNumber ? '' : isoDay(0));
    const out: { id?: string; given: boolean; advice: ShipperAdvice }[] = [];
    for (let start = 0; start < ADVICE_MAX; start += ADVICE_PAGE) {
      const body = await this.read(
        ctx,
        'shipperAdviceList/format/json/',
        {
          product: '', status: '', origionID: '', destinationID: '', dateFrom: from, toDate: to, Cn_number: q.trackingNumber ?? '', start, length: ADVICE_PAGE,
          ...(from ? { from_date: from } : {}),
          ...(to ? { to_date: to } : {}),
        },
        'Shipper advice list',
      );
      if (!isOk(body) && !AUTH_ERROR.test(this.reason(body)) && UNKNOWN_NUMBER.test(this.reason(body))) break;
      this.ensureOk(body, 'Shipper advice list');
      const paged = Array.isArray(body.data);
      const list: any[] = paged ? body.data : Array.isArray(body.packet_list) ? body.packet_list : [];
      for (const row of list) {
        const text = (...keys: string[]) => String(pick(row, ...keys) ?? '').trim() || undefined;
        const trackingNumber = text('cn_number', 'track_number');
        if (!trackingNumber) continue;
        const code = text('shipper_advice_status');
        out.push({
          id: text('id'),
          given: code ? ['RA', 'RT'].includes(code.toUpperCase()) : !!text('advice_text'),
          advice: {
            trackingNumber,
            ticketNumber: text('id'),
            ticketDate: text('created_date', 'advice_date_created'),
            bookingDate: text('booked_packet_date'),
            destination: text('dst_name', 'destination_city_name'),
            reason: text('reason', 'pending_reason'),
            note: text('status_description', 'booked_packet_status', 'status'),
            callStatus: code ?? text('advice_text'),
            remarks: text('shipper_remarks', 'remarks'),
          },
        });
      }
      if (!paged || list.length < ADVICE_PAGE) break;
    }
    return q.trackingNumber ? out.filter((row) => this.sameCn(row.advice.trackingNumber, q.trackingNumber!)) : out;
  }

  async listShipperAdvices(ctx: AccountContext, q: ShipperAdviceQuery): Promise<ShipperAdvice[]> {
    return (await this.advices(ctx, q)).filter((row) => row.given === !!q.closed).map((row) => row.advice);
  }

  async replyShipperAdvice(ctx: AccountContext, trackingNumber: string, reply: ShipperAdviceReply) {
    const refuse = (message: string) => new CourierError('LEOPARDS', message, { retriable: false });
    const code = ADVICE_CODE[reply.action];
    if (!code) throw refuse('Leopards only takes REATTEMPT or RETURN');
    if (reply.address || reply.phone || (reply.reattempt && reply.reattempt !== 'SAME_ADDRESS')) {
      throw refuse('Leopards has no field for a new address, phone or other re-attempt choice. Write it in remarks.');
    }
    const open = (await this.advices(ctx, { trackingNumber })).filter((row) => !row.given);
    const target = open[open.length - 1];
    if (!target) throw refuse(`Leopards has no open shipper advice for ${trackingNumber}`);
    if (!target.id) throw refuse('Leopards listed this advice without its id, so it cannot be answered here. Use the Leopards portal.');
    const res = await this.http(ctx).request(
      {
        method: 'POST',
        url: 'updateShipperAdvice/format/json/',
        data: {
          ...this.auth(ctx),
          data: [{ id: /^\d+$/.test(target.id) ? Number(target.id) : target.id, cn_number: target.advice.trackingNumber, shipper_advice_status: code, shipper_remarks: reply.remarks ?? '' }],
        },
      },
      { retries: 0 },
    );
    const body = this.ensureOk(asJson(res.data), 'Shipper advice');
    return { ok: true, message: typeof body.data === 'string' ? body.data : 'Sent to Leopards' };
  }

  // ---------------------------------------------------------------- look-ups

  /** Used to confirm a booking that timed out. */
  async findByOrderRef(ctx: AccountContext, orderRef: string): Promise<FoundBooking[]> {
    const found = await this.rows(ctx, 'getShipmentDetailsByOrderID/format/json/', { shipment_order_id: [orderRef] }, 'Order lookup', 'data', 'POST');
    return found
      .filter((row) => String(pick(row, 'booked_packet_order_id') ?? '').trim() === orderRef.trim())
      .flatMap((row) => {
        const trackingNumber = String(pick(row, 'track_number') ?? '').trim();
        return trackingNumber ? [{ trackingNumber, codAmount: Number(pick(row, 'booked_packet_collect_amount') ?? 0), consigneePhone: String(pick(row, 'consignment_phone') ?? '') }] : [];
      });
  }

  async getProofOfDelivery(ctx: AccountContext, trackingNumber: string) {
    const body = await this.read(ctx, 'getElectronicProofOfDelivery/format/json/', { cn_number: trackingNumber }, 'Proof of delivery', 'GET');
    if (!isOk(body) && !AUTH_ERROR.test(this.reason(body)) && UNKNOWN_NUMBER.test(this.reason(body))) return null;
    // `data` is keyed by consignment number, or a list of such objects.
    const entries = [this.ensureOk(body, 'Proof of delivery').data].flat().flatMap((entry: any) => (entry && typeof entry === 'object' ? [entry, ...Object.values(entry)] : []));
    const p: any = entries.find((entry: any) => this.sameCn(pick(entry, 'CN_Number'), trackingNumber));
    if (!p) return null;
    return {
      status: pick(p, 'Status_Detail', 'Status') ?? null,
      date: pick(p, 'Arrival_Date') ?? null,
      receivedBy: pick(p, 'Receiver_Name') ?? null,
      relation: pick(p, 'Relation') ?? null,
      reason: pick(p, 'Reason') ?? null,
      rider: pick(p, 'Cour_Name') ?? null,
      signatureImage: pick(p, 'Sig_Url') ?? null,
      latitude: pick(p, 'Latitude') ?? null,
      longitude: pick(p, 'Longitude') ?? null,
    };
  }

  // ---------------------------------------------------------------- parsing

  private parsePacket(trackingNumber: string, p: any, raw: unknown): TrackResult {
    const detail: any[] = pick(p, 'Tracking Detail', 'tracking_detail', 'TrackingDetail', 'trackingDetails') ?? [];
    // A step without a name or a readable date is left out rather than shown blank or dated 1970.
    const steps = (Array.isArray(detail) ? detail : []).flatMap((d): { event: TrackEvent; receiver?: string }[] => {
      const rawStatus = String(pick(d, 'Status', 'Staus', 'Activity') ?? '').trim();
      const date = pick(d, 'Activity_Date', 'Activity Date', 'date');
      const occurredAt = parseCourierDate(date, pick(d, 'Activity_Time', 'Activity Time', 'time')) ?? parseCourierDate(date);
      if (!rawStatus || !occurredAt) return [];
      const event: TrackEvent = {
        status: mapStatus(Courier.LEOPARDS, rawStatus).status,
        rawStatus,
        occurredAt,
        location: pick(d, 'Location', 'City'),
        note: pick(d, 'Reason', 'Remarks'),
      };
      return [{ event, receiver: pick(d, 'Reciever_Name', 'Reciever Name', 'Receiver_Name', 'Receiver Name') }];
    });
    const events = steps.map((s) => s.event);

    const headline = String(pick(p, 'booked_packet_status', 'status', 'packet_status') ?? '');
    const headMap = headline ? mapStatus(Courier.LEOPARDS, headline) : undefined;
    const cur = resolveCurrent(events);
    const status = headMap?.matched ? headMap.status : cur?.status ?? ShipmentStatus.UNKNOWN;
    const rawStatus = headline || cur?.rawStatus || '';

    // Receiver and delivery time only exist for a delivered parcel. The packet's remarks field holds the
    // receiver then, but a failure reason otherwise (the document spells it three ways).
    const isDelivered = status === ShipmentStatus.DELIVERED;
    const delivery = steps.filter((s) => s.event.status === ShipmentStatus.DELIVERED).sort((a, b) => a.event.occurredAt.getTime() - b.event.occurredAt.getTime()).pop();
    const receiver = delivery?.receiver ?? pick(p, 'status_remarks', 'status_reamrks', 'stauts_remarks', 'Reciever_Name', 'receiver_name', 'received_by');
    return {
      trackingNumber,
      found: true,
      status,
      rawStatus,
      events,
      deliveredAt: isDelivered ? delivery?.event.occurredAt ?? parseCourierDate(pick(p, 'activity_date', 'acitivity_date')) : undefined,
      receiverName: isDelivered && receiver ? String(receiver) : undefined,
      raw,
    };
  }
}
