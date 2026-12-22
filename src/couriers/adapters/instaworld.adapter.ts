import { Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { Courier, ShipmentStatus } from '@prisma/client';
import {
  AccountContext,
  BookingInput,
  BookingResult,
  Capabilities,
  CityInfo,
  CourierAdapter,
  SettlementQuery,
  TrackEvent,
  TrackResult,
} from '../courier.types';
import { CourierError } from '../courier.errors';
import { CourierHttp, asJson } from '../http-client';
import { mapStatus, resolveCurrent } from '../status-mapper';
import { TtlCache, chunk, normalizePkPhone, parseCourierDate, pick } from '../util';

/**
 * InstaWorld Merchant API v2 (official OpenAPI: https://one-be.instaworld.pk/merchant-api/v2/openapi.yaml).
 * Base: https://one-be.instaworld.pk/merchant-api/v2     Auth: `Authorization: Bearer iw_...` (a v2 key from the portal,
 * "API Access"; the v1 per-location key is not accepted).
 *
 * InstaWorld is a multi-courier aggregator: it books the parcel with one of its couriers (auto-selected unless a
 * `courier` is pinned) and exposes one status vocabulary, which is mapped exactly in status-mapper.ts.
 *
 * Booking is idempotent on the `Idempotency-Key` header (kept 24h), so a retry after a timeout can't double-book.
 * Reads come from InstaWorld's database, not live courier calls. Per-shipment reads are limited to 60/minute per key.
 *
 * The host is fixed on purpose: the key is only ever sent to InstaWorld, never to a merchant-supplied URL.
 * Checked live: auth errors and the error envelope. Booking/tracking calls follow the spec but have not been run
 * with a real key yet.
 */
const BASE = 'https://one-be.instaworld.pk/merchant-api/v2';
const C = 'INSTAWORLD';

/** The frozen public status vocabulary (for GET /v1/couriers/instaworld/status-catalog). */
const STATUS_CODES = [
  'BOOKING_IN_PROCESS', 'BOOKED', 'PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERY_ATTEMPT_FAILED', 'ACTION_REQUIRED',
  'ON_HOLD', 'DELIVERED', 'RTO_INITIATED', 'RTO_IN_TRANSIT', 'RTO_RECEIVED_AT_HUB', 'RTO_RETURNED_TO_SHIPPER', 'CANCELLED',
  'CLAIM_IN_PROCESS', 'CLAIM_APPROVED', 'CLAIM_REJECTED', 'UNKNOWN',
];

const iso = (v: unknown) => parseCourierDate(typeof v === 'string' ? v : undefined);

/** A response body that may have arrived as bytes (labels are requested as arraybuffer). */
function decode(data: any): any {
  if (data && typeof data === 'object' && (Buffer.isBuffer(data) || data instanceof ArrayBuffer || ArrayBuffer.isView(data))) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    try {
      return JSON.parse(buf.toString('utf8'));
    } catch {
      return undefined;
    }
  }
  return asJson(data);
}

@Injectable()
export class InstaworldAdapter implements CourierAdapter {
  /** The order number is the Idempotency-Key (except with allowDuplicate, which uses a fresh one). */
  readonly retrySafeBooking = true;
  readonly courier = Courier.INSTAWORLD;
  /** Optional: `locationId` (default pickup location), `courier` (pin one of InstaWorld's couriers), `openParcelFeature`. */
  readonly requiredCredentials = ['apiKey'];
  readonly capabilities: Capabilities = {
    book: { supported: true, verified: false },
    track: { supported: true, verified: false },
    trackBulk: { supported: true, verified: false },
    cancel: { supported: true, verified: false },
    label: { supported: true, verified: false },
    cities: { supported: true, verified: false },
    webhook: { supported: false, verified: true }, // v2 has no push; InstaWorld asks for polling
    paymentStatus: { supported: true, verified: false },
    statusCatalog: { supported: true, verified: true }, // the frozen vocabulary from the spec
  };

  private meCache = new TtlCache<any>(5 * 60 * 1000);

  // ------------------------------------------------------------------ plumbing

  private key(ctx: AccountContext) {
    return String(ctx.credentials.apiKey || '').trim().replace(/^Bearer\s+/i, '');
  }

  private http(ctx: AccountContext) {
    const key = this.key(ctx);
    if (!key) throw new CourierError(C, 'Unauthorized: apiKey is required (create a v2 key in the InstaWorld portal under API Access)', { retriable: false });
    return new CourierHttp(C, BASE, { Authorization: `Bearer ${key}`, Accept: 'application/json' });
  }

  /** One API error -> one CourierError whose message says what InstaWorld said. */
  private apiError(status: number, body: any, what: string, headers?: any): CourierError {
    const err = body?.error && typeof body.error === 'object' ? body.error : {};
    const code: string | undefined = err.code;
    const details = (Array.isArray(err.details) ? err.details : [])
      .slice(0, 5)
      .map((d: any) => (d?.field ? `${d.field}${d.issue ? `: ${d.issue}` : ''}` : JSON.stringify(d)))
      .join('; ');
    const retryAfter = headers?.['retry-after'];
    const opts = {
      httpStatus: status,
      raw: body,
      retriable: status >= 500 || status === 429 || code === 'rate_limited' || (status === 409 && !!retryAfter),
    };
    if (status === 401 || code === 'invalid_api_key') {
      return new CourierError(C, 'Unauthorized: InstaWorld rejected the API key. Use a v2 key from the portal (API Access); the v1 location key does not work', opts);
    }
    const text = `${err.message ?? `HTTP ${status}`}${details ? ` (${details})` : ''}${code ? ` [${code}]` : ''}${err.request_id ? ` request ${err.request_id}` : ''}`;
    if (code === 'account_inactive' || code === 'insufficient_scope') return new CourierError(C, `Unauthorized: ${text}`, opts);
    if (status === 429 || code === 'rate_limited') {
      return new CourierError(C, `${what}: InstaWorld rate limit reached${retryAfter ? `, retry after ${retryAfter}s` : ''} (per-shipment reads: 60/minute)`, opts);
    }
    return new CourierError(C, `${what} failed: ${text}`, opts);
  }

  /** Request, turning the client's generic "HTTP 5xx" into InstaWorld's own error when the body carried one. */
  private async send(ctx: AccountContext, what: string, cfg: Parameters<CourierHttp['request']>[0], opts: Parameters<CourierHttp['request']>[1] = {}) {
    try {
      return await this.http(ctx).request(cfg, opts);
    } catch (e) {
      if (e instanceof CourierError && e.opts.httpStatus && e.opts.raw !== undefined) {
        const body = decode(e.opts.raw);
        if (body?.error) throw this.apiError(e.opts.httpStatus, body, what);
      }
      throw e;
    }
  }

  /** A 2xx JSON answer, or a thrown, readable error. */
  private ok(res: { status: number; data: any; headers?: any }, what: string): any {
    const body = decode(res.data);
    if (res.status < 200 || res.status >= 300) throw this.apiError(res.status, body, what, res.headers);
    if (!body || typeof body !== 'object') throw new CourierError(C, `${what}: InstaWorld sent an unreadable answer (HTTP ${res.status})`, { httpStatus: res.status, retriable: true });
    return body;
  }

  private async me(ctx: AccountContext, fresh = false): Promise<any> {
    const ck = createHash('sha256').update(this.key(ctx)).digest('hex');
    if (!fresh) {
      const c = this.meCache.get(ck);
      if (c) return c;
    }
    const body = this.ok(await this.send(ctx, 'Account lookup', { method: 'GET', url: '/me' }), 'Account lookup');
    this.meCache.set(ck, body.data ?? {});
    return body.data ?? {};
  }

  // ------------------------------------------------------------------ account

  async verifyCredentials(ctx: AccountContext): Promise<void> {
    const me = await this.me(ctx, true);
    const scopes: string[] = me?.credential?.scopes ?? [];
    if (scopes.length && !scopes.includes('shipments:read')) {
      throw new CourierError(C, 'Unauthorized: this InstaWorld key lacks the shipments:read scope', { retriable: false });
    }
    const wanted = ctx.credentials.locationId;
    if (wanted !== undefined && wanted !== '') {
      const ids = (me.locations ?? []).map((l: any) => String(l.id));
      if (ids.length && !ids.includes(String(wanted))) {
        throw new CourierError(C, `locationId ${wanted} is not visible to this key. Available: ${(me.locations ?? []).map((l: any) => `${l.id} (${l.name})`).join(', ')}`, { retriable: false });
      }
    }
  }

  /** Brand, key type and scopes, pickup locations (the ids to use as locationId) and the couriers InstaWorld can book with. */
  async getAccountInfo(ctx: AccountContext) {
    const me = await this.me(ctx, true);
    let couriers: unknown = null;
    try {
      couriers = this.ok(await this.send(ctx, 'Courier list', { method: 'GET', url: '/couriers' }), 'Courier list').data;
    } catch (e) {
      if (e instanceof CourierError && /Unauthorized/.test(e.message)) throw e;
      couriers = { error: (e as Error).message };
    }
    return { ...me, couriers };
  }

  // ------------------------------------------------------------------ booking

  private async resolveLocation(ctx: AccountContext, explicit: unknown): Promise<number | undefined> {
    if (explicit !== undefined && explicit !== null && String(explicit).trim() !== '') {
      if (!/^\d+$/.test(String(explicit).trim())) {
        throw new CourierError(C, `locationId must be the numeric pickup location id (see GET /v1/couriers/instaworld/account-info), got "${explicit}"`, { retriable: false });
      }
      return Number(String(explicit).trim());
    }
    const me = await this.me(ctx);
    if (me?.credential?.type === 'location') return undefined; // the key's own location is the default
    const active = (me?.locations ?? []).filter((l: any) => l.is_active !== false);
    if (active.length === 1) return Number(active[0].id);
    if (!active.length) throw new CourierError(C, 'No active pickup location is visible to this InstaWorld key', { retriable: false });
    throw new CourierError(
      C,
      `This InstaWorld key covers several pickup locations: pass pickupAddressCode or save locationId on the account. Locations: ${active.map((l: any) => `${l.id} = ${l.name}`).join(', ')}`,
      { retriable: false },
    );
  }

  async book(ctx: AccountContext, input: BookingInput): Promise<BookingResult> {
    if (input.orderType && input.orderType !== 'NORMAL') {
      throw new CourierError(C, 'InstaWorld books forward shipments only (no reverse or replacement orders through the API)', { retriable: false });
    }
    if (input.orderRef.length > 200) throw new CourierError(C, 'orderRef is longer than the 200 characters InstaWorld accepts', { retriable: false });

    const location = await this.resolveLocation(ctx, input.pickupAddressCode ?? ctx.credentials.locationId);
    const [first, ...rest] = input.consignee.name.trim().split(/\s+/);
    const pieces = Math.max(1, Math.round(input.pieces || 1));
    const title = input.itemsDescription || `Order ${input.orderRef}`;
    const remarks = [input.remarks, input.fragile ? 'Fragile' : ''].filter(Boolean).join('. ').slice(0, 200);
    const courier = input.serviceCode || ctx.credentials.courier;

    const payload: Record<string, any> = {
      ...(location !== undefined ? { location_id: location } : {}),
      ref_no: input.orderRef,
      payment: { type: input.codAmount > 0 ? 'cod' : 'paid', amount: input.codAmount },
      consignee: {
        first_name: first,
        ...(rest.length ? { last_name: rest.join(' ') } : {}),
        phone: normalizePkPhone(input.consignee.phone),
        ...(input.consignee.email ? { email: input.consignee.email } : {}),
        address: input.consignee.address,
        city: input.consignee.city,
      },
      // One line per piece, so the total weight is right whether the API reads `kg` per unit or per line.
      items: Array.from({ length: pieces }, () => ({ title, quantity: 1, kg: Math.round((input.weightKg / pieces) * 1000) / 1000 })),
      ...(courier ? { courier: String(courier) } : {}),
      open_parcel_feature: [true, "true", "yes", "1"].includes(typeof ctx.credentials.openParcelFeature === "string" ? ctx.credentials.openParcelFeature.trim().toLowerCase() : ctx.credentials.openParcelFeature),
      ...(remarks ? { remarks } : {}),
    };

    // Same key + same body replays the first answer, so retrying after a timeout can't create a second parcel.
    // A caller that really wants another parcel for the same order (allowDuplicate) gets a fresh key.
    const idem = input.allowDuplicate ? `${input.orderRef}:${randomUUID().slice(0, 8)}` : input.orderRef;
    input.onSubmit?.();
    const create = (key: string) =>
      this.send(ctx, 'Create shipment', {
        method: 'POST',
        url: '/shipments',
        data: payload,
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key.slice(0, 255) },
      });
    let res = await create(idem);

    // InstaWorld repeats its FIRST answer for a repeated key, so the body still says BOOKED for a parcel that was
    // cancelled since (the merchant cancelled it and booked the order again). Handing that number back would
    // leave a parcel that will never be picked up, so look at the parcel itself. A live one is a genuine retry
    // (kept: no second parcel); a cancelled one is dead, so the order is booked again under a fresh key. If the
    // status can't be read, keep the replayed parcel rather than risk making a second one.
    if (res.status >= 200 && res.status < 300 && String(res.headers?.['idempotent-replayed']) === 'true') {
      const replayedNumber = pick(decode(res.data)?.data, 'tracking_number');
      if (replayedNumber) {
        const live = await this.track(ctx, String(replayedNumber)).catch(() => null);
        if (live?.found && live.status === ShipmentStatus.CANCELLED) res = await create(`${input.orderRef}:${randomUUID().slice(0, 8)}`);
      }
    }

    if (res.status === 409) {
      const body = decode(res.data);
      if (body?.error?.code === 'idempotency_conflict' && !res.headers?.['retry-after']) {
        throw new CourierError(C, `InstaWorld already has a booking for "${input.orderRef}" with different details (kept 24 hours). Check the InstaWorld portal; pass allowDuplicate to book a new parcel`, { retriable: false, httpStatus: 409, raw: body });
      }
    }
    const body = this.ok(res, 'Create shipment');
    const s = body.data;
    const tn = pick(s, 'tracking_number');
    // The API only answers 201 with a tracking number; anything else must not be treated as "not booked".
    if (!tn) throw new CourierError(C, 'Create shipment answered without a tracking number. Check the InstaWorld portal before booking again', { retriable: true, raw: body });
    if (String(res.headers?.['idempotent-replayed']) === 'true' && s?.status?.code === 'CANCELLED') {
      throw new CourierError(C, `InstaWorld returned the cancelled booking ${tn} for "${input.orderRef}" (same key within 24 hours). Pass allowDuplicate to book a new parcel`, { retriable: false, raw: body });
    }
    return { trackingNumber: String(tn), raw: body };
  }

  async cancel(ctx: AccountContext, trackingNumber: string) {
    // Not retried blindly: a second try after success would only report "not cancellable".
    const res = await this.send(ctx, 'Cancel shipment', { method: 'POST', url: `/shipments/${encodeURIComponent(trackingNumber)}/cancel` }, { retries: 0 });
    const body = this.ok(res, 'Cancel shipment');
    const code = body?.data?.status?.code;
    const cancelled = code === 'CANCELLED';
    return { ok: cancelled, message: cancelled ? 'Cancelled' : `InstaWorld answered but the status is ${code ?? 'unknown'}`, raw: body };
  }

  /** Keeps the default `Accept: application/json`: the live server answers 406-style errors to `Accept: application/pdf`. */
  async getLabel(ctx: AccountContext, trackingNumber: string): Promise<{ contentType: string; data: Buffer }> {
    const res = await this.send(ctx, 'AWB label', { method: 'GET', url: `/shipments/${encodeURIComponent(trackingNumber)}/awb` }, { responseType: 'arraybuffer' });
    const buf = Buffer.isBuffer(res.data) ? res.data : Buffer.from(res.data as ArrayBuffer);
    if (res.status === 200 && buf.subarray(0, 4).toString('latin1') === '%PDF') return { contentType: 'application/pdf', data: buf };
    throw this.apiError(res.status === 200 ? 502 : res.status, decode(res.data), 'AWB label', res.headers);
  }

  async getCities(ctx: AccountContext): Promise<CityInfo[]> {
    const body = this.ok(await this.send(ctx, 'Get cities', { method: 'GET', url: '/cities' }), 'Get cities');
    return (Array.isArray(body.data) ? body.data : []).map((c: any) => ({ name: String(c?.name ?? '') })).filter((c: CityInfo) => c.name);
  }

  // ------------------------------------------------------------------ tracking

  private notFound(trackingNumber: string, raw: unknown): TrackResult {
    return { trackingNumber, found: false, status: ShipmentStatus.UNKNOWN, rawStatus: 'NOT_FOUND', events: [], raw };
  }

  async track(ctx: AccountContext, trackingNumber: string): Promise<TrackResult> {
    const res = await this.send(ctx, 'Tracking', { method: 'GET', url: `/shipments/${encodeURIComponent(trackingNumber)}/events` });
    if (res.status === 404) return this.notFound(trackingNumber, decode(res.data));
    const body = this.ok(res, 'Tracking');

    const events: TrackEvent[] = [];
    (Array.isArray(body.data) ? body.data : []).forEach((e: any, i: number) => {
      const code = String(pick(e, 'status') ?? '');
      const label = String(pick(e, 'status_label') ?? '') || code;
      if (!label) return;
      events.push({
        status: mapStatus(Courier.INSTAWORLD, label, code).status,
        rawStatus: label,
        // The spec orders events by recorded_at (it only grows); occurred_at may be backdated, so it can't order them.
        occurredAt: iso(pick(e, 'recorded_at')) ?? iso(pick(e, 'occurred_at')) ?? new Date(i), // keep API order if undated
        note: pick(e, 'courier_status_raw'),
      });
    });

    const cs = body.meta?.current_status;
    const headline = cs ? mapStatus(Courier.INSTAWORLD, String(cs.label ?? ''), String(cs.code ?? '')) : undefined;
    const cur = resolveCurrent(events);
    // InstaWorld's current status is authoritative; the history is the fallback.
    const status = headline?.matched ? headline.status : cur?.status ?? ShipmentStatus.UNKNOWN;
    const rawStatus = String(cs?.label || cs?.code || cur?.rawStatus || '');
    const delivered = events.filter((e) => e.status === ShipmentStatus.DELIVERED).sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime()).pop();
    return {
      trackingNumber,
      found: true,
      status,
      rawStatus,
      events,
      deliveredAt: status === ShipmentStatus.DELIVERED ? delivered?.occurredAt : undefined,
      raw: body,
    };
  }

  /** One read per parcel (InstaWorld has no multi-number lookup), 4 at a time to stay under 60 per-shipment reads a minute. */
  async trackMany(ctx: AccountContext, trackingNumbers: string[]): Promise<TrackResult[]> {
    const out: TrackResult[] = [];
    for (const group of chunk(trackingNumbers, 4)) out.push(...(await Promise.all(group.map((tn) => this.track(ctx, tn)))));
    return out;
  }

  /** COD and charges for one parcel, from the shipment detail (the settlement block). */
  async getPaymentStatus(ctx: AccountContext, trackingNumber: string) {
    const res = await this.send(ctx, 'Payment status', { method: 'GET', url: `/shipments/${encodeURIComponent(trackingNumber)}` });
    const s = this.ok(res, 'Payment status').data ?? {};
    return { trackingNumber: s.tracking_number ?? trackingNumber, status: s.status, payment: s.payment, settlement: s.settlement };
  }

  async getStatusCatalog() {
    return {
      source: 'InstaWorld Merchant API v2, frozen public status vocabulary',
      statuses: STATUS_CODES.map((code) => ({ code, mapsTo: mapStatus(Courier.INSTAWORLD, '', code).status })),
    };
  }

  // ------------------------------------------------------------------ settlements

  private page(q: SettlementQuery) {
    return {
      ...(q.limit ? { limit: Math.min(200, Math.max(1, Math.trunc(q.limit))) } : {}),
      ...(q.cursor ? { cursor: q.cursor } : {}),
    };
  }

  /** Approved invoices (needs the settlements:read scope on the key). Returns `{ data, meta: { next_cursor } }`. */
  async listSettlements(ctx: AccountContext, q: SettlementQuery) {
    const params = { ...(q.status ? { status: q.status } : {}), ...(q.from ? { created_from: q.from } : {}), ...(q.to ? { created_to: q.to } : {}), ...this.page(q) };
    return this.ok(await this.send(ctx, 'Settlements', { method: 'GET', url: '/settlements', params }), 'Settlements');
  }

  /** The reconciliation feed for one invoice: COD amount and charges per parcel. */
  async listSettlementShipments(ctx: AccountContext, invoiceNumber: string, q: SettlementQuery) {
    const res = await this.send(ctx, 'Settlement shipments', { method: 'GET', url: `/settlements/${encodeURIComponent(invoiceNumber)}/shipments`, params: this.page(q) });
    return this.ok(res, 'Settlement shipments');
  }
}
