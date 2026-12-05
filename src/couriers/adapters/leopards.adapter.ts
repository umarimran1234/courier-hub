import { Injectable } from '@nestjs/common';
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
import { CourierError, NotSupportedError } from '../courier.errors';
import { CourierHttp, asJson } from '../http-client';
import { mapStatus, resolveCurrent } from '../status-mapper';
import { TtlCache, chunk, normalizePkPhone, parseCourierDate, pick } from '../util';

/**
 * Leopards (LCS) Merchant API.
 *  prod:    https://merchantapi.leopardscourier.com/api/
 *  staging: https://merchantapistaging.leopardscourier.com/api/
 * Auth: api_key + api_password sent with every request.
 * Every call is POSTed as JSON, as in the "eCom Merchant APIs V2" document, so the password never
 * appears in a URL.
 *
 * The Push (webhook) payload is NOT documented, and nothing here has been checked against a live account.
 * The document spells the tracking history keys two ways (JSON vs XML sample), so both are read.
 */
const PROD = 'https://merchantapi.leopardscourier.com/api/';
const STAGING = 'https://merchantapistaging.leopardscourier.com/api/';

interface LcsCity extends CityInfo {
  id: string;
}

const AUTH_ERROR = /auth|invalid (api|key|password)|credential/i;
/** A refusal that is only about the numbers asked for, e.g. "Invalid tracking number" or "No record found". */
const UNKNOWN_NUMBER =
  /(track(ing)?|\bcn\b|consignment|packet|shipment|record|data|result)[^.]{0,30}(not found|not exist|invalid)|\b(no|invalid)\s+(valid\s+)?(track|\bcn\b|consignment|packet|shipment|record|data|result)/i;

const isOk = (body: any) => {
  const st = pick(body, 'status');
  return st === 1 || st === '1' || st === true;
};

@Injectable()
export class LeopardsAdapter implements CourierAdapter {
  readonly courier = Courier.LEOPARDS;
  readonly requiredCredentials = ['apiKey', 'apiPassword'];
  readonly capabilities: Capabilities = {
    book: { supported: true, verified: true },
    track: { supported: true, verified: true },
    trackBulk: { supported: true, verified: true },
    cancel: { supported: true, verified: false },
    label: { supported: true, verified: true }, // slip_link returned at booking time
    cities: { supported: true, verified: true },
    webhook: { supported: true, verified: false },
    paymentStatus: { supported: false, verified: true },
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
    if (typeof body === 'string') throw new CourierError('LEOPARDS', `${what}: unexpected response (${body.slice(0, 120)})`, { raw: body });
    if (!isOk(body)) {
      const err = pick(body, 'error', 'message');
      throw new CourierError('LEOPARDS', `${what} failed: ${typeof err === 'string' ? err : JSON.stringify(err ?? body)}`, { raw: body });
    }
    return body;
  }

  /** A read (cities, tracking). Anything that isn't Leopards' own JSON answer is an error, never "no data". */
  private async read(ctx: AccountContext, url: string, data: Record<string, unknown>, what: string) {
    const res = await this.http(ctx).request({ method: 'POST', url, data: { ...this.auth(ctx), ...data } });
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
    const key = `${ctx.id}:${ctx.sandbox}`;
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
        const err = pick(body, 'error', 'message');
        const reason = typeof err === 'string' ? err : err ? JSON.stringify(err) : 'no reason given';
        if (AUTH_ERROR.test(reason)) throw new CourierError('LEOPARDS', `Unauthorized: ${reason}`, { raw: body });
        if (!UNKNOWN_NUMBER.test(reason)) throw new CourierError('LEOPARDS', `Tracking failed: ${reason}`, { raw: body });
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

  /** Leopards Push API: payload shape is not public; tolerate common key names. */
  parseWebhook(p: any) {
    const tn = pick(p, 'track_number', 'tracking_number', 'cn_number', 'cn', 'consignment_no', 'consignment_number');
    const st = pick(p, 'status', 'current_status', 'packet_status', 'booked_packet_status', 'status_name');
    if (!tn || !st) return null;
    return {
      trackingNumber: String(tn),
      rawStatus: String(st),
      occurredAt: parseCourierDate(pick(p, 'datetime', 'date_time', 'date', 'activity_date'), pick(p, 'time', 'activity_time')),
      note: pick(p, 'reason', 'remarks', 'note'),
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
