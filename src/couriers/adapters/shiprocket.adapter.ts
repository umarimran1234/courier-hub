import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { Courier, ShipmentStatus } from '@prisma/client';
import { AccountContext, BookingInput, BookingResult, Capabilities, CityInfo, CourierAdapter, TrackEvent, TrackResult } from '../courier.types';
import { CourierError, NotSupportedError } from '../courier.errors';
import { CourierHttp, asJson } from '../http-client';
import { mapStatus, resolveCurrent } from '../status-mapper';
import { TtlCache, chunk, pick } from '../util';

/**
 * Shiprocket (India) public API, from Shiprocket's official Postman collection (apidocs.shiprocket.in).
 *   Base:   https://apiv2.shiprocket.in/v1/external     (one host; there is no sandbox)
 *   Auth:   POST /auth/login {email, password} -> { token } (JWT, valid ~10 days; cached 23h). Use a dedicated
 *           "API user" (Settings > API > Create an API User), not the main login.
 *   Book:   POST /shipments/create/forward-shipment ("Wrapper API"): creates the order, assigns the AWB, generates
 *           the label and requests pickup in one call -> { status: 1, payload: { awb_code, label_url, shipment_id, ... } }
 *           or { status: 0, payload: { action, error_message } }.
 *   Cancel: POST /orders/cancel/shipment/awbs { awbs: [...] } (before "Out for Pickup"; Shiprocket queues it).
 *   Label:  POST /courier/generate/label { shipment_id: [...] } -> { label_created, label_url }.
 *   Track:  GET /courier/track/awb/{awb} -> tracking_data { track_status, shipment_track[], shipment_track_activities[] }.
 * Timestamps are IST. The host is fixed: the login is only ever sent to Shiprocket. Not yet run against a live account.
 */
const BASE = 'https://apiv2.shiprocket.in/v1/external';
const C = 'SHIPROCKET';

/** "YYYY-MM-DD HH:mm" in India time (UTC+5:30). */
const istStamp = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 16).replace('T', ' ');

@Injectable()
export class ShiprocketAdapter implements CourierAdapter {
  readonly courier = Courier.SHIPROCKET;
  /**
   * Optional: `pickupLocation` (the pickup nickname in Shiprocket; else the primary one), `fallbackEmail`
   * (Shiprocket needs a customer email), `courierId` (pin a courier; else Shiprocket's default), `lengthCm`,
   * `breadthCm`, `heightCm` (default 10 each), `requestPickup` ("false" to skip the pickup request).
   */
  readonly requiredCredentials = ['email', 'password'];
  readonly capabilities: Capabilities = {
    book: { supported: true, verified: false },
    track: { supported: true, verified: false },
    trackBulk: { supported: true, verified: false },
    cancel: { supported: true, verified: false },
    label: { supported: true, verified: false },
    cities: { supported: false, verified: true },
    webhook: { supported: false, verified: true },
    paymentStatus: { supported: false, verified: true },
    statusCatalog: { supported: false, verified: true },
  };

  private tokens = new TtlCache<string>(23 * 60 * 60 * 1000);
  private pickups = new TtlCache<any[]>(10 * 60 * 1000);

  private cacheKey(ctx: AccountContext) {
    return createHash('sha256').update(`${ctx.credentials.email}|${ctx.credentials.password}`).digest('hex');
  }

  private async token(ctx: AccountContext, force = false): Promise<string> {
    const key = this.cacheKey(ctx);
    if (!force) {
      const c = this.tokens.get(key);
      if (c) return c;
    }
    const res = await new CourierHttp(C, BASE).request({ method: 'POST', url: '/auth/login', data: { email: ctx.credentials.email, password: ctx.credentials.password } });
    const body = asJson(res.data);
    const t = pick(body, 'token');
    if (res.status === 401 || res.status === 403) throw new CourierError(C, `Unauthorized: Shiprocket login refused (${pick(body, 'message') ?? res.status})`, { httpStatus: res.status, raw: body });
    if (res.status >= 400 || !t) throw new CourierError(C, `Shiprocket login failed: ${pick(body, 'message') ?? res.status}`, { httpStatus: res.status, raw: body });
    this.tokens.set(key, String(t));
    return String(t);
  }

  /** An authenticated request; a 401 refreshes the token once. */
  private async call(ctx: AccountContext, cfg: Parameters<CourierHttp['request']>[0], opts: Parameters<CourierHttp['request']>[1] = {}) {
    for (let attempt = 0; ; attempt++) {
      const token = await this.token(ctx, attempt > 0);
      const res = await new CourierHttp(C, BASE, { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' }).request(cfg, opts);
      if (res.status === 401 && attempt === 0) continue;
      if (res.status === 401) throw new CourierError(C, 'Unauthorized: Shiprocket token rejected', { httpStatus: 401, raw: asJson(res.data) });
      return { ...res, data: asJson(res.data) };
    }
  }

  /** Shiprocket errors: { message, errors: { field: [..] }, status_code }. */
  private failure(what: string, status: number, body: any): CourierError {
    const errors = body?.errors && typeof body.errors === 'object'
      ? Object.entries(body.errors).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`).slice(0, 5).join('; ')
      : '';
    const msg = pick(body, 'message') ?? pick(body?.payload, 'error_message') ?? `HTTP ${status}`;
    return new CourierError(C, `${what} failed: ${msg}${errors ? ` (${errors})` : ''}`, { httpStatus: status, raw: body, retriable: status >= 500 });
  }

  async verifyCredentials(ctx: AccountContext): Promise<void> {
    await this.token(ctx, true);
  }

  // ------------------------------------------------------------------ booking

  private async pickupLocations(ctx: AccountContext, fresh = false): Promise<any[]> {
    const key = this.cacheKey(ctx);
    const cached = fresh ? undefined : this.pickups.get(key);
    if (cached) return cached;
    const res = await this.call(ctx, { method: 'GET', url: '/settings/company/pickup' });
    if (res.status >= 400) throw this.failure('Pickup locations', res.status, res.data);
    const list: any[] = Array.isArray(res.data?.data?.shipping_address) ? res.data.data.shipping_address : [];
    this.pickups.set(key, list);
    return list;
  }

  /** The pickup locations (their `pickup_location` names are what `pickupLocation` takes). */
  async getAccountInfo(ctx: AccountContext) {
    return { pickupLocations: (await this.pickupLocations(ctx, true)).map((p) => ({ pickupLocation: p.pickup_location, address: p.address, city: p.city, pinCode: p.pin_code, primary: p.is_primary_location === 1 })) };
  }

  private async resolvePickup(ctx: AccountContext, explicit?: string): Promise<string> {
    if (explicit && explicit.trim()) return explicit.trim();
    const list = await this.pickupLocations(ctx);
    const chosen = list.find((p) => p.is_primary_location === 1) ?? (list.length === 1 ? list[0] : undefined);
    if (chosen?.pickup_location) return String(chosen.pickup_location);
    if (!list.length) throw new CourierError(C, 'This Shiprocket account has no pickup location. Add one in Shiprocket first', { retriable: false });
    throw new CourierError(C, `Save pickupLocation on the account. Pickup locations: ${list.map((p) => p.pickup_location).join(', ')}`, { retriable: false });
  }

  async book(ctx: AccountContext, input: BookingInput): Promise<BookingResult> {
    const cr = ctx.credentials;
    if (input.orderType && input.orderType !== 'NORMAL') throw new CourierError(C, 'Only forward Shiprocket shipments can be booked through the hub', { retriable: false });
    const pin = String(input.consignee.postalCode ?? '').replace(/\s+/g, '');
    if (!/^\d{6}$/.test(pin)) throw new CourierError(C, 'Shiprocket needs the 6-digit delivery PIN code (consignee.postalCode)', { retriable: false });
    if (!input.consignee.state?.trim()) throw new CourierError(C, 'Shiprocket needs the delivery state (consignee.state)', { retriable: false });
    if (input.consignee.country && input.consignee.country.toUpperCase() !== 'IN') throw new CourierError(C, 'Shiprocket books domestic (India) shipments through the hub', { retriable: false });
    const email = input.consignee.email || cr.fallbackEmail;
    if (!email) throw new CourierError(C, 'Shiprocket needs a customer email. Add fallbackEmail to the Shiprocket account (used when the order has none)', { retriable: false });
    const phone = String(input.consignee.phone).replace(/[^\d]/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
    if (!/^\d{10}$/.test(phone)) throw new CourierError(C, 'Shiprocket needs a 10-digit Indian mobile number', { retriable: false });

    const pieces = Math.max(1, Math.round(input.pieces || 1));
    const total = input.codAmount > 0 ? input.codAmount : input.declaredValue ?? 0;
    if (!(total > 0)) throw new CourierError(C, 'Shiprocket needs the order value: set declaredValue for a prepaid parcel', { retriable: false });
    const [first, ...rest] = input.consignee.name.trim().split(/\s+/);
    const dim = (v: unknown) => (Number(v) > 0 ? Number(v) : 10);
    const courierId = /^\d+$/.test(String(input.serviceCode ?? '')) ? Number(input.serviceCode) : /^\d+$/.test(String(cr.courierId ?? '')) ? Number(cr.courierId) : undefined;

    const payload: Record<string, any> = {
      order_id: input.orderRef,
      order_date: istStamp(),
      pickup_location: await this.resolvePickup(ctx, cr.pickupLocation),
      billing_customer_name: first,
      billing_last_name: rest.join(' '),
      billing_address: input.consignee.address,
      billing_city: input.consignee.city,
      billing_state: input.consignee.state.trim(),
      billing_country: 'India',
      billing_pincode: pin,
      billing_email: email,
      billing_phone: phone,
      shipping_is_billing: true,
      order_items: [{ name: (input.itemsDescription || `Order ${input.orderRef}`).slice(0, 200), sku: input.orderRef, units: pieces, selling_price: Math.round((total / pieces) * 100) / 100 }],
      payment_method: input.codAmount > 0 ? 'COD' : 'Prepaid',
      sub_total: total,
      length: dim(cr.lengthCm),
      breadth: dim(cr.breadthCm),
      height: dim(cr.heightCm),
      weight: input.weightKg,
      print_label: true,
      request_pickup: String(cr.requestPickup ?? 'true').toLowerCase() !== 'false',
      ...(courierId ? { courier_id: courierId } : {}),
      ...(input.remarks ? { comment: input.remarks.slice(0, 200) } : {}),
    };

    // Never retried: Shiprocket refuses a repeated order_id, and a half-made order must be looked at, not redone.
    await this.token(ctx); // a failed login is not a booking that may have gone through
    input.onSubmit?.();
    const res = await this.call(ctx, { method: 'POST', url: '/shipments/create/forward-shipment', data: payload }, { retries: 0 });
    const body = res.data;
    if (!body || typeof body !== 'object') {
      throw new CourierError(C, `Book: Shiprocket sent an unreadable answer (HTTP ${res.status}). Check the Shiprocket panel before booking again`, { retriable: true, raw: body });
    }
    if (res.status >= 400) throw this.failure('Book', res.status, body);
    const p = body.payload ?? {};
    const awb = pick(p, 'awb_code');
    if (Number(body.status) === 1 && awb) {
      const label = pick(p, 'label_url');
      return { trackingNumber: String(awb), labelUrl: typeof label === 'string' && label.startsWith('https://') ? label : undefined, raw: body };
    }
    // The order may exist in Shiprocket without an AWB (e.g. no courier serviceable): say so, don't let it be re-sent blindly.
    const made = Number(p.order_created) === 1 ? ` Shiprocket created order ${p.order_id ?? ''} but no AWB was assigned; finish or cancel it in the Shiprocket panel.` : '';
    throw new CourierError(C, `Book failed${p.action ? ` while ${String(p.action).toLowerCase()}` : ''}: ${pick(p, 'error_message') ?? pick(body, 'message') ?? 'no reason given'}.${made}`, { retriable: false, raw: body });
  }

  async cancel(ctx: AccountContext, trackingNumber: string) {
    const res = await this.call(ctx, { method: 'POST', url: '/orders/cancel/shipment/awbs', data: { awbs: [trackingNumber] } }, { retries: 0 });
    if (res.status >= 400) throw this.failure('Cancel', res.status, res.data);
    // Shiprocket answers "cancellation is in progress": it is queued on their side.
    return { ok: true, message: String(pick(res.data, 'message') ?? 'Cancellation requested'), raw: res.data };
  }

  async getLabel(ctx: AccountContext, trackingNumber: string): Promise<{ url: string }> {
    const tr = await this.call(ctx, { method: 'GET', url: `/courier/track/awb/${encodeURIComponent(trackingNumber)}` });
    const shipmentId = pick(tr.data?.tracking_data?.shipment_track?.[0], 'shipment_id');
    if (!shipmentId) throw new CourierError(C, `Label: Shiprocket has no shipment for AWB ${trackingNumber}`, { raw: tr.data });
    const res = await this.call(ctx, { method: 'POST', url: '/courier/generate/label', data: { shipment_id: [Number(shipmentId)] } });
    if (res.status >= 400) throw this.failure('Label', res.status, res.data);
    const url = pick(res.data, 'label_url');
    if (Number(pick(res.data, 'label_created')) !== 1 || typeof url !== 'string' || !url.startsWith('https://')) {
      throw new CourierError(C, `Label was not created: ${pick(res.data, 'response', 'message') ?? 'no reason given'}`, { raw: res.data });
    }
    return { url };
  }

  async getCities(): Promise<CityInfo[]> {
    throw new NotSupportedError(C, 'City list (Shiprocket routes by PIN code)');
  }

  // ------------------------------------------------------------------ tracking

  private istDate(s?: string): Date | undefined {
    if (!s) return undefined;
    const d = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${String(s).trim().replace(' ', 'T')}+05:30`);
    return Number.isNaN(d.getTime()) ? undefined : d;
  }

  async track(ctx: AccountContext, trackingNumber: string): Promise<TrackResult> {
    const res = await this.call(ctx, { method: 'GET', url: `/courier/track/awb/${encodeURIComponent(trackingNumber)}` });
    const body = res.data;
    if (res.status >= 400 && res.status !== 404) throw new CourierError(C, `Track request failed: ${pick(body, 'message') ?? res.status}`, { httpStatus: res.status, raw: body });
    const td = body?.tracking_data;
    if (res.status === 404 || !td || Number(td.track_status) === 0) return { trackingNumber, found: false, status: ShipmentStatus.UNKNOWN, rawStatus: String(pick(td, 'error') ?? pick(body, 'message') ?? 'Not found'), events: [], raw: body };
    const events: TrackEvent[] = [];
    for (const a of td.shipment_track_activities ?? []) {
      const rawStatus = String(pick(a, 'sr-status-label', 'activity', 'status') ?? '');
      const at = this.istDate(pick(a, 'date'));
      if (rawStatus && at) events.push({ status: mapStatus(Courier.SHIPROCKET, rawStatus).status, rawStatus, occurredAt: at, location: pick(a, 'location'), note: pick(a, 'activity') });
    }
    const st = td.shipment_track?.[0];
    const headRaw = String(pick(st, 'current_status') ?? '');
    const head = headRaw ? mapStatus(Courier.SHIPROCKET, headRaw) : undefined;
    const cur = resolveCurrent(events);
    const status = head?.matched && head.status !== ShipmentStatus.UNKNOWN ? head.status : cur?.status ?? ShipmentStatus.UNKNOWN;
    const deliveredAt = status === ShipmentStatus.DELIVERED ? this.istDate(pick(st, 'delivered_date')) ?? cur?.occurredAt : undefined;
    return { trackingNumber, found: true, status, rawStatus: head?.matched ? headRaw : cur?.rawStatus ?? headRaw, events, deliveredAt, receiverName: pick(st, 'delivered_to', 'consignee_name'), raw: body };
  }

  async trackMany(ctx: AccountContext, trackingNumbers: string[]): Promise<TrackResult[]> {
    const out: TrackResult[] = [];
    for (const group of chunk(trackingNumbers, 5)) out.push(...(await Promise.all(group.map((tn) => this.track(ctx, tn)))));
    return out;
  }
}
