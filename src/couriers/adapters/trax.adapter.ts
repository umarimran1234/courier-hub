import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { Courier, ShipmentStatus } from '@prisma/client';
import {
  AccountContext,
  BookingInput,
  BookingResult,
  Capabilities,
  CityInfo,
  CourierAdapter,
  TrackEvent,
  TrackResult,
} from '../courier.types';
import { CourierError } from '../courier.errors';
import { CourierHttp, asJson } from '../http-client';
import { mapStatus, resolveCurrent } from '../status-mapper';
import { TtlCache, chunk, normalizePkPhone, parseCourierDate, pick } from '../util';

/**
 * Trax "Sonic" API v2.0 (Trax's PDF "API Documentation-SONIC", April 2022).
 *   live:    https://sonic.pk/api        testing: https://app.sonic.pk/api   ("sandbox": true)
 *   Auth:    `Authorization: <API key>` (no "Bearer"), from the Sonic portal > Profile > API Key.
 *   Answers: always HTTP 200; `status: 0` = success, `status: 1` = refused with `message` (checked live).
 *
 * Booking needs ids, not names: the pickup address id (GET /pickup_addresses) and the destination city id
 * (GET /cities). Both are looked up here, so a merchant only types the city name.
 * Push updates: Sonic portal > Settings > Shipment Status Subscription, URL POST /v1/webhooks/trax/<webhookToken>.
 *
 * Checked live: hosts, auth header and the error envelope. Booking/tracking shapes follow the PDF but have
 * not been run with a real key.
 */
const LIVE = 'https://sonic.pk/api';
const TESTING = 'https://app.sonic.pk/api';
const C = 'TRAX';

const SHIPPING_MODES: Record<string, string> = { '1': 'Rush', '2': 'Saver Plus', '3': 'Swift', '4': 'Same Day' };
const AUTH_RE = /api token|authori[sz]ation|unauthori[sz]ed|invalid (api )?key/i;
const NOT_FOUND_RE = /not found|no (shipment|record|data)|does not exist|invalid tracking|tracking number (is )?invalid|doesn't exist/i;

interface TraxCity extends CityInfo {
  id: string;
}

const isOk = (body: any) => body && typeof body === 'object' && (body.status === 0 || body.status === '0');
const digits = (v: unknown) => /^\d+$/.test(String(v ?? '').trim());

/** Today's date in Pakistan (UTC+5), as YYYY-MM-DD. */
const pkToday = () => new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10);

@Injectable()
export class TraxAdapter implements CourierAdapter {
  readonly courier = Courier.TRAX;
  /**
   * Optional: `pickupAddressId`, `fallbackEmail` (Trax requires a consignee email; used when the order has none),
   * `productTypeId` (default 24 Other), `shippingModeId` (default 1 Rush), `chargesModeId` (default 4 Reimbursement;
   * 3 for a corporate invoicing account), `deliveryTypeId` (1 doorstep, 2 hub to hub; invoicing accounts),
   * `informationDisplay` (1 = show your contact on the airway bill), `openShipment` (1 = consignee may open).
   */
  readonly requiredCredentials = ['apiKey'];
  readonly capabilities: Capabilities = {
    book: { supported: true, verified: false },
    track: { supported: true, verified: false },
    trackBulk: { supported: true, verified: false },
    cancel: { supported: true, verified: false },
    label: { supported: true, verified: false },
    cities: { supported: true, verified: false },
    webhook: { supported: true, verified: false },
    paymentStatus: { supported: true, verified: false },
    statusCatalog: { supported: false, verified: true },
  };

  private cityCache = new TtlCache<TraxCity[]>(6 * 60 * 60 * 1000);
  private pickupCache = new TtlCache<any[]>(10 * 60 * 1000);

  // ------------------------------------------------------------------ plumbing

  private key(ctx: AccountContext) {
    return String(ctx.credentials.apiKey || '').trim();
  }

  private cacheKey(ctx: AccountContext) {
    return createHash('sha256').update(`${ctx.sandbox}|${this.key(ctx)}`).digest('hex');
  }

  private http(ctx: AccountContext) {
    const key = this.key(ctx);
    if (!key) throw new CourierError(C, 'Unauthorized: apiKey is required (Sonic portal > Profile > API Key)', { retriable: false });
    // The host is fixed: the key is only ever sent to Trax.
    return new CourierHttp(C, ctx.sandbox ? TESTING : LIVE, { Authorization: key, Accept: 'application/json' });
  }

  private refusal(body: any): string {
    const msg = pick(body, 'message', 'error') ?? 'no reason given';
    // Trax puts field errors in an object, and some business rules in a plain string.
    const errors = typeof body?.errors === 'string'
      ? body.errors.trim()
      : body?.errors && typeof body.errors === 'object'
        ? Object.entries(body.errors).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`).slice(0, 5).join('; ')
        : '';
    return `${typeof msg === 'string' ? msg : JSON.stringify(msg)}${errors ? ` (${errors})` : ''}`;
  }

  /** A JSON answer from Trax; anything else (HTML, empty) is an error, never "no data". */
  private body(res: { status: number; data: any }, what: string): any {
    const body = asJson(res.data);
    if (!body || typeof body !== 'object' || body.status === undefined) {
      throw new CourierError(C, `${what}: Trax sent an unreadable answer (HTTP ${res.status})`, { httpStatus: res.status, retriable: res.status >= 500, raw: body });
    }
    if (!isOk(body) && AUTH_RE.test(String(pick(body, 'message') ?? ''))) {
      throw new CourierError(C, `Unauthorized: ${this.refusal(body)}`, { httpStatus: res.status, raw: body });
    }
    return body;
  }

  private ok(res: { status: number; data: any }, what: string): any {
    const body = this.body(res, what);
    if (!isOk(body)) throw new CourierError(C, `${what} failed: ${this.refusal(body)}`, { httpStatus: res.status, raw: body });
    return body;
  }

  private get(ctx: AccountContext, url: string, params?: Record<string, unknown>) {
    return this.http(ctx).request({ method: 'GET', url, params });
  }

  // ------------------------------------------------------------------ account

  async verifyCredentials(ctx: AccountContext): Promise<void> {
    await this.pickupAddresses(ctx, true);
  }

  private async pickupAddresses(ctx: AccountContext, fresh = false): Promise<any[]> {
    const ck = this.cacheKey(ctx);
    if (!fresh) {
      const c = this.pickupCache.get(ck);
      if (c) return c;
    }
    const body = this.ok(await this.get(ctx, '/pickup_addresses'), 'Pickup addresses');
    const list = Array.isArray(body.pickup_addresses) ? body.pickup_addresses : [];
    this.pickupCache.set(ck, list);
    return list;
  }

  /** The pickup addresses (their ids are what `pickupAddressId` takes). */
  async getAccountInfo(ctx: AccountContext) {
    return { pickupAddresses: await this.pickupAddresses(ctx, true) };
  }

  async getCities(ctx: AccountContext, fresh = false): Promise<TraxCity[]> {
    const ck = this.cacheKey(ctx);
    if (!fresh) {
      const c = this.cityCache.get(ck);
      if (c) return c;
    }
    const body = this.ok(await this.get(ctx, '/cities'), 'Get cities');
    const cities: TraxCity[] = (Array.isArray(body.cities) ? body.cities : [])
      .map((c: any) => ({ id: String(pick(c, 'id') ?? ''), name: String(pick(c, 'name') ?? ''), extra: c }))
      .filter((c: TraxCity) => c.id && c.name);
    this.cityCache.set(ck, cities);
    return cities;
  }

  // ------------------------------------------------------------------ booking

  private async resolvePickup(ctx: AccountContext, explicit: unknown): Promise<string> {
    if (explicit !== undefined && explicit !== null && String(explicit).trim() !== '') {
      if (!digits(explicit)) throw new CourierError(C, `pickupAddressId must be the numeric id of a Trax pickup address, got "${explicit}"`, { retriable: false });
      return String(explicit).trim();
    }
    const active = (await this.pickupAddresses(ctx)).filter((a: any) => a.status === undefined || a.status === 1 || a.status === '1');
    const chosen = active.find((a: any) => a.default === true || a.default === 1) ?? (active.length === 1 ? active[0] : undefined);
    if (chosen?.id !== undefined) return String(chosen.id);
    if (!active.length) throw new CourierError(C, 'This Trax account has no active pickup address. Add one in the Sonic portal first', { retriable: false });
    throw new CourierError(
      C,
      `This Trax account has several pickup addresses: save pickupAddressId on the account. Addresses: ${active.map((a: any) => `${a.id} = ${a.address ?? ''}${a.city?.name ? `, ${a.city.name}` : ''}`).join('; ')}`,
      { retriable: false },
    );
  }

  /** Only an exact city name counts (spacing and case aside): a parcel must not go to a look-alike city. */
  private async resolveCity(ctx: AccountContext, typed: string, modeId: string): Promise<TraxCity> {
    const cities = await this.getCities(ctx);
    const plain = (t: string) => t.toLowerCase().replace(/[^a-z0-9]/g, '');
    const hit = digits(typed) ? cities.find((c) => c.id === typed.trim()) : cities.find((c) => !!plain(typed) && plain(c.name) === plain(typed));
    if (!hit) {
      const near = cities.filter((c) => plain(c.name).startsWith(plain(typed).slice(0, 3))).slice(0, 5).map((c) => c.name);
      throw new CourierError(C, `Trax has no city called "${typed}"${near.length ? `. Did you mean: ${near.join(', ')}?` : ''}`, { retriable: false });
    }
    const regular = (hit.extra as any)?.delivery?.Regular;
    if (Array.isArray(regular)) {
      const mode = SHIPPING_MODES[modeId];
      if (!regular.length) throw new CourierError(C, `Trax does not deliver regular shipments to ${hit.name}`, { retriable: false });
      if (mode && !regular.some((m: string) => String(m).toLowerCase().replace(/\s+/g, '') === mode.toLowerCase().replace(/\s+/g, ''))) {
        throw new CourierError(C, `Trax delivers to ${hit.name} only by ${regular.join(', ')}, not ${mode}. Change shippingModeId on the account`, { retriable: false });
      }
    }
    return hit;
  }

  async book(ctx: AccountContext, input: BookingInput): Promise<BookingResult> {
    const cr = ctx.credentials;
    if (input.orderType && input.orderType !== 'NORMAL') {
      throw new CourierError(C, 'Only regular Trax shipments can be booked through the hub (no replacement or try & buy)', { retriable: false });
    }
    const pieces = Math.max(1, Math.round(input.pieces || 1));
    if (pieces > 10) throw new CourierError(C, 'Trax books at most 10 pieces in one shipment', { retriable: false });
    if (input.orderRef.length > 100) throw new CourierError(C, 'orderRef is longer than the 100 characters Trax accepts', { retriable: false });
    const email = input.consignee.email || cr.fallbackEmail;
    if (!email) throw new CourierError(C, 'Trax needs an email for every parcel. Add fallbackEmail to the Trax account (used when the order has none)', { retriable: false });
    // Trax refuses a prepaid parcel (COD 0) unless parcel_value is greater than 0.
    const parcelValue = Math.round(input.declaredValue && input.declaredValue > 0 ? input.declaredValue : input.codAmount);
    if (!(parcelValue > 0)) throw new CourierError(C, 'Trax needs the goods value for a prepaid parcel. Set declaredValue.', { retriable: false });

    const modeId = digits(input.serviceCode) ? String(input.serviceCode).trim() : digits(cr.shippingModeId) ? String(cr.shippingModeId) : '1';
    const chargesModeId = digits(cr.chargesModeId) ? Number(cr.chargesModeId) : 4;
    const [pickup, city] = await Promise.all([this.resolvePickup(ctx, input.pickupAddressCode ?? cr.pickupAddressId), this.resolveCity(ctx, input.consignee.city, modeId)]);
    const yes = (v: unknown) => [true, 1, '1', 'true', 'yes'].includes(typeof v === 'string' ? v.trim().toLowerCase() : (v as any));

    const payload: Record<string, any> = {
      service_type_id: 1, // Regular
      pickup_address_id: Number(pickup),
      information_display: yes(cr.informationDisplay) ? 1 : 0,
      consignee_city_id: Number(city.id),
      consignee_name: input.consignee.name.slice(0, 100),
      consignee_address: input.consignee.address.slice(0, 190),
      consignee_phone_number_1: normalizePkPhone(input.consignee.phone),
      ...(input.consignee.phone2 ? { consignee_phone_number_2: normalizePkPhone(input.consignee.phone2) } : {}),
      consignee_email_address: email,
      order_id: input.orderRef,
      item_product_type_id: digits(cr.productTypeId) ? Number(cr.productTypeId) : 24, // 24 = Other
      item_description: (input.itemsDescription || `Order ${input.orderRef}`).slice(0, 190),
      item_quantity: pieces,
      item_insurance: 0,
      pickup_date: pkToday(),
      ...(input.remarks || input.fragile ? { special_instructions: [input.remarks, input.fragile ? 'Fragile' : ''].filter(Boolean).join('. ').slice(0, 190) } : {}),
      estimated_weight: input.weightKg,
      shipping_mode_id: Number(modeId),
      ...(modeId === '4' ? { same_day_timing_id: 2 } : {}),
      amount: Math.round(input.codAmount),
      parcel_value: parcelValue,
      payment_mode_id: input.codAmount > 0 ? 1 : 4, // 1 COD, 4 Prepaid
      charges_mode_id: chargesModeId,
      ...(digits(cr.deliveryTypeId) ? { delivery_type_id: Number(cr.deliveryTypeId) } : chargesModeId === 3 ? { delivery_type_id: 1 } : {}),
      open_shipment: yes(cr.openShipment) ? 1 : 0,
      pieces_quantity: pieces,
    };

    // Never retried: a second try could book the same parcel twice.
    input.onSubmit?.();
    const res = await this.http(ctx).request({ method: 'POST', url: '/shipment/book', data: payload, headers: { 'Content-Type': 'application/json' } }, { retries: 0 });
    const answer = asJson(res.data);
    // An answer that can't be read doesn't say the parcel wasn't booked, so the caller must not just try again.
    if (!answer || typeof answer !== 'object' || answer.status === undefined) {
      throw new CourierError(C, `Book shipment: Trax sent an unreadable answer (HTTP ${res.status}). Check the Sonic portal before booking again`, { retriable: true, raw: answer });
    }
    const body = this.ok(res, 'Book shipment');
    const tn = pick(body, 'tracking number', 'tracking_number', 'trackingNumber');
    if (!tn) throw new CourierError(C, 'Booking succeeded but no tracking number was returned. Check the Sonic portal before booking again', { retriable: true, raw: body });
    return { trackingNumber: String(tn).trim(), raw: body };
  }

  async cancel(ctx: AccountContext, trackingNumber: string) {
    const res = await this.http(ctx).request({ method: 'POST', url: '/shipment/cancel', data: { tracking_number: trackingNumber }, headers: { 'Content-Type': 'application/json' } }, { retries: 0 });
    const body = this.ok(res, 'Cancel shipment');
    return { ok: true, message: String(pick(body, 'message') ?? 'Cancelled'), raw: body };
  }

  async getLabel(ctx: AccountContext, trackingNumber: string): Promise<{ contentType: string; data: Buffer }> {
    const res = await this.http(ctx).request({ method: 'GET', url: '/shipment/air_waybill', params: { tracking_number: trackingNumber, type: 1 } }, { responseType: 'arraybuffer' });
    const buf = Buffer.isBuffer(res.data) ? res.data : Buffer.from(res.data as ArrayBuffer);
    if (buf.subarray(0, 4).toString('latin1') === '%PDF') return { contentType: 'application/pdf', data: buf };
    let body: any;
    try {
      body = JSON.parse(buf.toString('utf8'));
    } catch {
      throw new CourierError(C, `Airway bill: Trax sent no PDF (HTTP ${res.status})`, { httpStatus: res.status });
    }
    this.ok({ status: res.status, data: body }, 'Airway bill');
    throw new CourierError(C, 'Airway bill: Trax answered without a PDF', { raw: body });
  }

  /** Payment status and the payments made for this parcel, plus its charges. */
  async getPaymentStatus(ctx: AccountContext, trackingNumber: string) {
    const [payments, charges] = await Promise.all([
      this.get(ctx, '/shipment/payments', { tracking_number: trackingNumber }).then((r) => this.ok(r, 'Payment status')),
      this.get(ctx, '/shipment/charges', { tracking_number: trackingNumber }).then((r) => this.body(r, 'Charges')),
    ]);
    return {
      trackingNumber,
      currentPaymentStatus: pick(payments, 'current_payment_status'),
      payments: payments.payments ?? [],
      charges: isOk(charges) ? charges.charges : null,
    };
  }

  // ------------------------------------------------------------------ tracking

  private notFound(trackingNumber: string, raw: unknown): TrackResult {
    return { trackingNumber, found: false, status: ShipmentStatus.UNKNOWN, rawStatus: 'NOT_FOUND', events: [], raw };
  }

  async track(ctx: AccountContext, trackingNumber: string): Promise<TrackResult> {
    // type 1 = general tracking: parcel statuses only (type 0 mixes in weight and payment statuses).
    const body = this.body(await this.get(ctx, '/shipment/track', { tracking_number: trackingNumber, type: 1 }), 'Tracking');
    if (!isOk(body)) {
      const reason = this.refusal(body);
      if (NOT_FOUND_RE.test(reason)) return this.notFound(trackingNumber, body);
      throw new CourierError(C, `Tracking failed: ${reason}`, { raw: body });
    }
    const d = Array.isArray(body.details) ? body.details[0] : body.details;
    if (!d) return this.notFound(trackingNumber, body);

    const history: any[] = Array.isArray(d.tracking_history) ? d.tracking_history : [];
    // Trax lists newest first and gives two steps of one scan the same timestamp; keep their order on ties.
    const newestFirst = history.length > 1 && Number(history[0]?.timestamp) >= Number(history[history.length - 1]?.timestamp);
    const events: TrackEvent[] = history.flatMap((h, i): TrackEvent[] => {
      const rawStatus = String(pick(h, 'status') ?? '').trim();
      const ts = Number(pick(h, 'timestamp'));
      const base = Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000) : parseCourierDate(pick(h, 'date_time', 'date time'));
      if (!rawStatus || !base) return [];
      const tie = newestFirst ? history.length - i : i;
      return [{
        status: this.map(rawStatus),
        rawStatus,
        occurredAt: new Date(base.getTime() + tie),
        note: pick(h, 'status_reason', 'status reason') ?? undefined,
      }];
    });

    const cur = resolveCurrent(events);
    const status = cur?.status ?? ShipmentStatus.CREATED; // a parcel Trax knows but has no step for is booked
    const delivered = events.filter((e) => e.status === ShipmentStatus.DELIVERED).sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime()).pop();
    return {
      trackingNumber,
      found: true,
      status,
      rawStatus: cur?.rawStatus ?? 'Booked',
      events,
      deliveredAt: status === ShipmentStatus.DELIVERED ? delivered?.occurredAt : undefined,
      raw: body,
    };
  }

  async trackMany(ctx: AccountContext, trackingNumbers: string[]): Promise<TrackResult[]> {
    const out: TrackResult[] = [];
    for (const group of chunk(trackingNumbers, 5)) out.push(...(await Promise.all(group.map((tn) => this.track(ctx, tn)))));
    return out;
  }

  /** Trax texts look like "Shipment - Out for Delivery"; status-mapper.ts maps the few the rules miss by exact text. */
  private map(raw: string): ShipmentStatus {
    return mapStatus(Courier.TRAX, raw).status;
  }

  /** Shipment Status Subscription push: { tracking_number, status, date_time }. Payment pushes are not parcel steps. */
  parseWebhook(p: any) {
    const tn = pick(p, 'tracking_number', 'tracking number', 'trackingNumber');
    const st = pick(p, 'status', 'current_status');
    if (!tn || !st || /^\s*payment\b/i.test(String(st))) return null;
    return {
      trackingNumber: String(tn).trim(),
      rawStatus: String(st),
      occurredAt: parseCourierDate(pick(p, 'date_time', 'datetime', 'date'), pick(p, 'time')),
      note: pick(p, 'status_reason', 'reason') ?? undefined,
    };
  }
}
