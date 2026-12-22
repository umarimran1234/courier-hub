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
  TrackEvent,
  TrackResult,
} from '../courier.types';
import { CourierError } from '../courier.errors';
import { CourierHttp, asJson } from '../http-client';
import { mapStatus, resolveCurrent } from '../status-mapper';
import { TtlCache, chunk, normalizePkPhone, parseCourierDate, pick } from '../util';

/**
 * TCS E-COM API (per "TCS API User Guide v1.0").
 *  sandbox:    https://devconnect.tcscourier.com
 *  production: https://ociconnect.tcscourier.com
 *
 * Auth has two layers:
 *  1. GET /auth/api/auth?clientid&clientsecret -> result.accessToken. Sent as `Authorization: Bearer` on EVERY other call.
 *  2. GET /ecom/api/authentication/token?username&password -> accesstoken. E-COM calls also carry `accesstoken`
 *     (query string on GET, JSON body on POST). The tracking API needs only the bearer.
 *
 * The guide shows JSON bodies on GET calls, but the live gateway ignores them and reads the query string
 * (checked on /auth/api/auth and /ecom/api/print/label), so every GET sends query parameters.
 * Nothing here has been run with real TCS credentials yet.
 */
const SANDBOX = 'https://devconnect.tcscourier.com';
const PROD = 'https://ociconnect.tcscourier.com';
const MAX_COD = 250_000;

@Injectable()
export class TcsAdapter implements CourierAdapter {
  readonly courier = Courier.TCS;
  readonly requiredCredentials = ['clientId', 'clientSecret', 'username', 'password', 'accountNo', 'costCenterCode', 'shipperName', 'shipperAddress', 'shipperCity', 'shipperMobile'];
  readonly capabilities: Capabilities = {
    book: { supported: true, verified: false },
    track: { supported: true, verified: false },
    trackBulk: { supported: true, verified: false },
    cancel: { supported: true, verified: false },
    label: { supported: true, verified: false },
    cities: { supported: true, verified: false },
    webhook: { supported: false, verified: true },
    paymentStatus: { supported: true, verified: false },
    statusCatalog: { supported: true, verified: false },
  };

  private tokens = new TtlCache<string>(20 * 60 * 1000);
  private bearers = new TtlCache<string>(20 * 60 * 1000);

  private host(ctx: AccountContext): string {
    return ctx.credentials.baseUrl || (ctx.sandbox ? SANDBOX : PROD);
  }
  private http(ctx: AccountContext) {
    return new CourierHttp('TCS', this.host(ctx), { 'Content-Type': 'application/json', Accept: 'application/json, application/pdf' });
  }

  /** Tokens are cached per credential set, not per account id (credential checks run under a shared temporary id). */
  private cacheKey(ctx: AccountContext, ...secrets: unknown[]): string {
    return createHash('sha256').update(JSON.stringify([this.host(ctx), ...secrets])).digest('hex');
  }

  /** Gateway bearer token, required by every other endpoint. */
  private async bearerToken(ctx: AccountContext, force = false): Promise<string> {
    const { clientId, clientSecret } = ctx.credentials;
    if (!clientId || !clientSecret) {
      throw new CourierError('TCS', 'Unauthorized: clientId and clientSecret (issued by TCS) are required', { httpStatus: 401 });
    }
    const key = this.cacheKey(ctx, clientId, clientSecret);
    if (!force) {
      const c = this.bearers.get(key);
      if (c) return c;
    }
    const res = await this.http(ctx).request({ method: 'GET', url: '/auth/api/auth', params: { clientid: String(clientId), clientsecret: String(clientSecret) } });
    const body = asJson(res.data);
    const token = pick(body?.result, 'accessToken');
    if (!token) throw new CourierError('TCS', 'Unauthorized: TCS rejected clientId/clientSecret', { httpStatus: res.status, raw: body });
    this.bearers.set(key, String(token));
    return String(token);
  }

  /** E-COM access token (username/password). Refreshes the bearer once if the gateway rejects it. */
  private async accessToken(ctx: AccountContext, force = false): Promise<string> {
    const { username, password, clientId, clientSecret } = ctx.credentials;
    const key = this.cacheKey(ctx, clientId, clientSecret, username, password);
    if (!force) {
      const c = this.tokens.get(key);
      if (c) return c;
    }
    let attempt = 0;
    for (;;) {
      const bearer = await this.bearerToken(ctx, attempt > 0);
      const res = await this.http(ctx).request({
        method: 'GET',
        url: '/ecom/api/authentication/token',
        params: { username, password },
        headers: { Authorization: `Bearer ${bearer}` },
      });
      const body = asJson(res.data);
      const token = pick(body, 'accesstoken');
      if (token) {
        this.tokens.set(key, String(token));
        return String(token);
      }
      if (attempt++ === 0 && res.status === 401) continue;
      throw new CourierError('TCS', `Unauthorized: ${pick(body, 'message') ?? 'could not obtain access token (check username/password)'}`, { httpStatus: res.status, raw: body });
    }
  }

  /**
   * Authenticated call: bearer header always, plus `accesstoken` for E-COM endpoints.
   * Re-authenticates once when a token is rejected.
   */
  private async call(
    ctx: AccountContext,
    method: 'GET' | 'POST',
    url: string,
    input: Record<string, any>,
    opts: { ecom?: boolean; retries?: number; responseType?: 'json' | 'arraybuffer' } = {},
  ) {
    let attempt = 0;
    for (;;) {
      const force = attempt > 0;
      const bearer = await this.bearerToken(ctx, force);
      const payload = opts.ecom ? { ...input, accesstoken: await this.accessToken(ctx, force) } : input;
      const res = await this.http(ctx).request(
        { method, url, headers: { Authorization: `Bearer ${bearer}` }, ...(method === 'GET' ? { params: payload } : { data: payload }) },
        { retries: opts.retries, responseType: opts.responseType },
      );
      const body = decodeBody(res.data);
      const unauthorized = res.status === 401 || res.status === 403 || String(pick(body, 'code')) === '401' || String(pick(body, 'status')) === '401';
      if (!unauthorized) return { res, body };
      if (attempt++ > 0) throw new CourierError('TCS', `Unauthorized: ${pick(body, 'message') ?? 'token rejected'}`, { httpStatus: 401, raw: body });
    }
  }

  /** GET through `call` where any HTTP error or non-JSON answer is an error. */
  private async read(ctx: AccountContext, url: string, params: Record<string, any>, what: string, ecom = true): Promise<any> {
    const { res, body } = await this.call(ctx, 'GET', url, params, { ecom });
    if (res.status >= 400 || !body || typeof body !== 'object') {
      throw new CourierError('TCS', `${what} failed: ${pick(body, 'message', 'title') ?? `HTTP ${res.status}`}`, { httpStatus: res.status, raw: body });
    }
    return body;
  }

  async verifyCredentials(ctx: AccountContext): Promise<void> {
    await this.bearerToken(ctx, true);
    await this.accessToken(ctx, true);
  }

  async book(ctx: AccountContext, input: BookingInput): Promise<BookingResult> {
    const c = ctx.credentials;
    if (input.codAmount > MAX_COD) throw new CourierError('TCS', `COD amount ${input.codAmount} exceeds the TCS maximum of ${MAX_COD}`, { retriable: false });
    const parts = input.consignee.name.trim().split(/\s+/);
    // TCS rejects first/middle names shorter than 3 characters, and middlename is mandatory.
    const first = (parts[0] || 'Customer').padEnd(3, '.');
    const last = parts.length > 1 ? parts[parts.length - 1] : undefined;
    const middle = parts.slice(1, -1).join(' ').padEnd(3, '.');
    const weight = Math.max(0.5, input.weightKg);

    const payload = {
      consignmentno: '',
      shipperinfo: {
        tcsaccount: String(c.accountNo),
        shippername: c.shipperName,
        address1: c.shipperAddress,
        countrycode: 'PK',
        countryname: 'Pakistan',
        cityname: c.shipperCity,
        mobile: normalizePkPhone(String(c.shipperMobile)),
      },
      consigneeinfo: {
        firstname: first,
        middlename: middle,
        lastname: last,
        address1: input.consignee.address,
        countrycode: 'PK',
        countryname: 'Pakistan',
        cityname: input.consignee.city,
        email: input.consignee.email || undefined,
        mobile: normalizePkPhone(input.consignee.phone),
      },
      shipmentinfo: {
        costcentercode: c.costCenterCode,
        referenceno: input.orderRef,
        contentdesc: (input.itemsDescription || `Order ${input.orderRef}`).slice(0, 50),
        servicecode: input.serviceCode || c.serviceCode || 'O',
        shipmentdate: formatTcsDate(new Date()),
        currency: 'PKR',
        codamount: Math.round(input.codAmount),
        declaredvalue: Math.round(input.codAmount),
        weightinkg: weight,
        pieces: input.pieces,
        remarks: input.remarks?.slice(0, 500) || undefined,
        fragile: !!input.fragile,
        skus: [
          {
            description: (input.itemsDescription || `Order ${input.orderRef}`).slice(0, 200).padEnd(3, '-'),
            quantity: Math.max(1, input.pieces),
            weight,
            uom: 'KG',
            unitprice: Math.max(1, Math.round(input.codAmount)),
          },
        ],
      },
    };

    // Log in first, so a failed login is not taken for a booking that may have gone through.
    await this.bearerToken(ctx);
    await this.accessToken(ctx);
    input.onSubmit?.();
    const { res, body } = await this.call(ctx, 'POST', '/ecom/api/booking/create', payload, { ecom: true, retries: 0 });
    const cn = pick(body, 'consignmentNo', 'consignmentno');
    const okResp = String(pick(body, 'response') ?? '').toUpperCase() === 'SUCCESS' || String(pick(body, 'code')) === '200';
    if (!cn || !okResp) {
      const errs = Array.isArray(body?.error) ? body.error.map((e: any) => pick(e, 'errorname', 'message')).join('; ') : '';
      // An accepted-looking or unreadable answer doesn't say the parcel wasn't booked.
      const unclear = res.status < 400 && (okResp || !!cn || !body || typeof body !== 'object');
      throw new CourierError('TCS', `Create booking failed: ${errs || pick(body, 'message') || `HTTP ${res.status}`}`, { raw: body, httpStatus: res.status, retriable: unclear });
    }
    return { trackingNumber: String(cn), raw: body };
  }

  async track(ctx: AccountContext, trackingNumber: string): Promise<TrackResult> {
    const body = await this.read(ctx, '/tracking/api/Tracking/GetDynamicTrackDetail', { consignee: trackingNumber }, 'Track', false);
    return this.parseTracking(trackingNumber, body);
  }

  /** One consignment per request, a few in parallel, so rows can never be attributed to the wrong parcel. */
  async trackMany(ctx: AccountContext, trackingNumbers: string[]): Promise<TrackResult[]> {
    const out: TrackResult[] = [];
    if (trackingNumbers.length) await this.bearerToken(ctx);
    for (const group of chunk(trackingNumbers, 5)) out.push(...(await Promise.all(group.map((tn) => this.track(ctx, tn)))));
    return out;
  }

  async cancel(ctx: AccountContext, trackingNumber: string) {
    const { res, body } = await this.call(ctx, 'POST', '/ecom/api/booking/cancel', { consignmentNumber: trackingNumber }, { ecom: true, retries: 0 });
    const msg = String(pick(body, 'message') ?? '');
    const ok = res.status < 300 && /success/i.test(msg) && !/fail|unsuccess/i.test(msg);
    if (!ok) throw new CourierError('TCS', `Cancel failed: ${msg || `HTTP ${res.status}`}`, { raw: body, httpStatus: res.status });
    return { ok: true, message: msg, raw: body };
  }

  async getLabel(ctx: AccountContext, trackingNumber: string): Promise<{ contentType: string; data: Buffer } | { url: string }> {
    const { res, body } = await this.call(ctx, 'GET', '/ecom/api/print/label', { consignmentno: trackingNumber, shipperdetail: 'true' }, { ecom: true, responseType: 'arraybuffer' });
    if (res.status < 300 && /pdf|octet/i.test(String(res.headers?.['content-type'] ?? ''))) {
      return { contentType: 'application/pdf', data: Buffer.from(res.data as any) };
    }
    const url = res.status < 300 ? String(pick(body, 'url') ?? '') : '';
    if (/^https:\/\//i.test(url)) return { url };
    const reason = pick(body, 'message') ?? (typeof body === 'string' ? body.slice(0, 300) : `HTTP ${res.status}`);
    throw new CourierError('TCS', `Label not available: ${reason}`, { httpStatus: res.status });
  }

  async getCities(ctx: AccountContext): Promise<CityInfo[]> {
    const body = await this.read(ctx, '/ecom/api/setup/citylistbycountry', { countrycode: 'PK' }, 'Get cities');
    const list: any[] = Array.isArray(body.data) ? body.data : [];
    return list.map((c) => ({ id: String(pick(c, 'citycode') ?? ''), name: String(pick(c, 'cityname') ?? '') })).filter((c) => c.name);
  }

  async getPaymentStatus(ctx: AccountContext, trackingNumber: string) {
    return this.read(ctx, '/ecom/api/Payment/status', { customerno: String(ctx.credentials.accountNo), consignmentno: trackingNumber }, 'Payment status');
  }

  async getStatusCatalog(ctx: AccountContext) {
    // The guide prints this path without "/api"; the live gateway only knows it with "/api".
    return this.read(ctx, '/ecom/api/setup/deliverystatuslist', {}, 'Delivery status list');
  }

  // ---------------------------------------------------------------- parsing

  private parseTracking(trackingNumber: string, body: any): TrackResult {
    const norm = (v: any) => String(v ?? '').replace(/\s/g, '');
    const mine = (row: any) => !pick(row, 'consignmentno') || norm(pick(row, 'consignmentno')) === norm(trackingNumber);

    const shipment = (Array.isArray(body?.shipmentinfo) ? body.shipmentinfo : []).filter(mine);
    const checkpoints = (Array.isArray(body?.checkpoints) ? body.checkpoints : []).filter(mine);
    const delivery = (Array.isArray(body?.deliveryinfo) ? body.deliveryinfo : []).filter(mine);

    const summary = String(body?.shipmentsummary ?? '');
    if ((!shipment.length && !checkpoints.length && !delivery.length) || /no data|invalid cn/i.test(summary)) {
      return { trackingNumber, found: false, status: ShipmentStatus.UNKNOWN, rawStatus: 'NOT_FOUND', events: [], raw: body };
    }

    const events: TrackEvent[] = [];
    checkpoints.forEach((c: any, i: number) => {
      const rawStatus = String(pick(c, 'status') ?? '');
      events.push({
        status: mapStatus(Courier.TCS, rawStatus).status,
        rawStatus,
        occurredAt: parseCourierDate(pick(c, 'datetime')) ?? new Date(i),
        note: pick(c, 'recievedby') ? `Received by ${pick(c, 'recievedby')}` : undefined,
      });
    });
    delivery.forEach((d: any, i: number) => {
      const rawStatus = String(pick(d, 'status') ?? '');
      const code = pick(d, 'code');
      events.push({
        status: mapStatus(Courier.TCS, rawStatus, code).status,
        rawStatus: rawStatus + (code ? ` [${code}]` : ''),
        occurredAt: parseCourierDate(pick(d, 'datetime')) ?? new Date(1000 + i),
        location: pick(d, 'station'),
        note: pick(d, 'recievedby') ? `Received by ${pick(d, 'recievedby')}` : undefined,
      });
    });

    const cur = resolveCurrent(events);
    const delivered = events.filter((e) => e.status === ShipmentStatus.DELIVERED).sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime()).pop();
    const signed = delivery.filter((d: any) => pick(d, 'recievedby'));
    const receiver = pick(signed.find((d: any) => pick(d, 'code') === 'OK') ?? signed[0], 'recievedby');
    return {
      trackingNumber,
      found: true,
      status: cur?.status ?? ShipmentStatus.UNKNOWN,
      rawStatus: cur?.rawStatus ?? '',
      events,
      deliveredAt: cur?.status === ShipmentStatus.DELIVERED ? delivered?.occurredAt : undefined,
      receiverName: receiver,
      raw: body,
    };
  }
}

function decodeBody(data: any): any {
  return Buffer.isBuffer(data) || data instanceof ArrayBuffer ? asJson(Buffer.from(data as any).toString('utf8')) : asJson(data);
}

function formatTcsDate(d: Date): string {
  // Guide sample format: DD/MM/YYYY HH:MM:SS (PKT)
  const pkt = new Date(d.getTime() + 5 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(pkt.getUTCDate())}/${p(pkt.getUTCMonth() + 1)}/${pkt.getUTCFullYear()} ${p(pkt.getUTCHours())}:${p(pkt.getUTCMinutes())}:${p(pkt.getUTCSeconds())}`;
}
