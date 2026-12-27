import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { Courier, ShipmentStatus } from '@prisma/client';
import {
  AccountContext,
  BookingInput,
  BookingResult,
  CancelOptions,
  Capabilities,
  BulkBookingOutcome,
  CityInfo,
  CourierAdapter,
  FoundBooking,
  PaymentInfo,
  SettlementQuery,
  StoredParcel,
  ShipperAdvice,
  ShipperAdviceQuery,
  ShipperAdviceReply,
  TrackEvent,
  TrackResult,
} from '../courier.types';
import { CourierError, NotSupportedError } from '../courier.errors';
import { CourierHttp, asJson } from '../http-client';
import { LabelData } from '../label';
import { mapStatus, resolveCurrent } from '../status-mapper';
import { TtlCache, chunk, normalizePkPhone, parseCourierDate, pick } from '../util';

/**
 * M&P (Mulphilog) COD API manual, document version 2025022404.
 *   Book, void, cities, locations, payments: https://mnpcourier.com/mycodapi/api
 *   Auth on that host: username, password and AccountNo (query string on GET, JSON body on POST).
 *   The public CN tracker on tracking.mulphilog.com.pk is not used: it does not check the account,
 *   so one merchant could read another shipper's consignee. Tracking goes through the authenticated
 *   bulk API instead, the same way Leopards only returns that merchant's own packets.
 *
 * There is no sandbox host in the manual. The host is fixed so the password is only sent to M&P.
 * Shapes follow the manual and have not been run against a live account (`verified: false`).
 */
const BOOKING = 'https://mnpcourier.com';
const C = 'MNP';
/** The only insert type in the manual ("for M&P usage"). Override with credentials.insertType. */
const DEFAULT_INSERT_TYPE = 19;
const MAX_COD = 99_999;
const MAX_PIECES = 99;
const MAX_WEIGHT_KG = 9999;
const BULK_TRACK = 100; // manual maximum is 200 consignments per call
const MAX_REPORT_DAYS = 31;
const MAX_SUB_ACCOUNTS_LISTED = 20;
const NO_RECORDS_RE = /no record|no data|not found/i;
const ADVICE_CODE = { HOLD: 1, RETURN: 2, REATTEMPT: 3 } as const;
const REATTEMPT_CODE = { SAME_ADDRESS: 1, NEW_ADDRESS: 2, COLLECT_AT_OFFICE: 3, REASON_IS_FAKE: 4 } as const;

const AUTH_RE = /invalid (user(name)?|password|credential|account)|unauthori[sz]ed|wrong password|login failed|authentication/i;
const NOT_FOUND_RE = /invalid|not found|no record|does not exist|not valid/i;

interface MnpLocation {
  id: string;
  name: string;
  address?: string;
}

interface MnpSubAccount {
  id: string;
  name: string;
  address?: string;
}

interface MnpAccount {
  accountNo: string;
  cod: boolean;
}

const truthy = (flag: unknown) => flag === true || /^(true|1|yes|success)$/i.test(String(flag ?? ''));
const falsy = (flag: unknown) => flag === false || /^(false|0|no)$/i.test(String(flag ?? ''));

@Injectable()
export class MnpAdapter implements CourierAdapter {
  readonly courier = Courier.MNP;
  /**
   * Optional: `locationId` (pickup location; required on the account when M&P lists more than one),
   * `subAccountId` (required when there is more than one), `returnLocation` (defaults to the pickup location),
   * `insertType` (default 19), `service` (`Overnight` default, or `Second Day`).
   * A booking can override the pickup location with `pickupAddressCode`, and the service with `serviceCode`.
   * Cancel voids from the location the parcel was booked from.
   */
  readonly requiredCredentials = ['username', 'password', 'accountNo'];
  readonly filledFromCourier = ['accountNo'];
  readonly capabilities: Capabilities = {
    book: { supported: true, verified: false },
    track: { supported: true, verified: false },
    trackBulk: { supported: true, verified: false },
    cancel: { supported: true, verified: false },
    label: { supported: true, verified: false }, // drawn by us (labelData): the manual has no label endpoint
    cities: { supported: true, verified: false },
    webhook: { supported: false, verified: true },
    paymentStatus: { supported: true, verified: false },
    statusCatalog: { supported: false, verified: true }, // no status-list endpoint; the manual only shows a handful of texts
  };

  private cityCache = new TtlCache<CityInfo[]>(6 * 60 * 60 * 1000);
  private locationCache = new TtlCache<MnpLocation[]>(10 * 60 * 1000);
  private subCache = new TtlCache<MnpSubAccount[]>(10 * 60 * 1000);

  // ------------------------------------------------------------------ plumbing

  private login(ctx: AccountContext) {
    const username = String(ctx.credentials.username || '').trim();
    const password = String(ctx.credentials.password ?? '');
    if (!username || !password) throw new CourierError(C, 'Unauthorized: M&P needs the API username and password', { retriable: false });
    return { username, password };
  }

  private auth(ctx: AccountContext) {
    const { username, password } = this.login(ctx);
    const AccountNo = String(ctx.credentials.accountNo || '').trim();
    if (!AccountNo) {
      throw new CourierError(C, 'Unauthorized: M&P needs the account number', { retriable: false });
    }
    return { username, password, AccountNo };
  }

  private cacheKey(ctx: AccountContext) {
    const a = this.auth(ctx);
    return createHash('sha256').update(`${a.username}|${a.password}|${a.AccountNo}`).digest('hex');
  }

  private http(ctx: AccountContext) {
    this.login(ctx);
    return new CourierHttp(C, BOOKING, { 'Content-Type': 'application/json', Accept: 'application/json' });
  }

  private messageOf(body: any): string {
    const msg = pick(body, 'message', 'msg');
    return typeof msg === 'string' ? msg.trim() : '';
  }

  /** A JSON answer M&P actually produced. HTML, an empty body, or a refused flag is an error. */
  private accepted(res: { status: number; data: any }, what: string): { row: any; body: any } {
    const body = asJson(res.data);
    const row = Array.isArray(body) ? body[0] : body;
    if (res.status === 401 || res.status === 403) {
      throw new CourierError(C, 'Unauthorized: M&P refused this username or password', { httpStatus: res.status, raw: body });
    }
    if (res.status >= 400 || !row || typeof row !== 'object') {
      throw new CourierError(C, `${what}: M&P sent an unreadable answer (HTTP ${res.status})`, {
        httpStatus: res.status,
        retriable: res.status >= 500 || res.status === 0,
        raw: body,
      });
    }
    const flag = row.isSucces ?? row.isSuccess ?? row.sts ?? row.status;
    const msg = this.messageOf(row);
    if (falsy(flag) || AUTH_RE.test(msg)) {
      const unauthorized = AUTH_RE.test(msg);
      throw new CourierError(C, `${unauthorized ? 'Unauthorized: ' : `${what} failed: `}${msg || 'M&P refused the request'}`, {
        httpStatus: res.status,
        retriable: false,
        raw: body,
      });
    }
    return { row, body };
  }

  private async get(ctx: AccountContext, url: string, params: Record<string, unknown>, what: string) {
    const res = await this.http(ctx).request({ method: 'GET', url, params });
    return this.accepted(res, what);
  }

  private async post(ctx: AccountContext, url: string, data: Record<string, unknown>, what: string, retries: number) {
    const res = await this.http(ctx).request({ method: 'POST', url, data }, { retries });
    return this.accepted(res, what);
  }

  private sameId(a: string, b: string) {
    if (a === b) return true;
    return /^\d+$/.test(a) && /^\d+$/.test(b) && Number(a) === Number(b);
  }

  private optionalNumber(ctx: AccountContext, key: string): number | undefined {
    const raw = ctx.credentials[key];
    if (raw === undefined || raw === null || String(raw).trim() === '') return undefined;
    const value = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isFinite(value)) throw new CourierError(C, `M&P ${key} must be a number`, { retriable: false });
    return value;
  }

  private locationChoices(rows: MnpLocation[]) {
    return rows.map((l) => `${l.id}${l.name ? ` (${l.name})` : ''}`).join(', ');
  }

  // ------------------------------------------------------------------ account lookup

  private async locations(ctx: AccountContext, force = false): Promise<MnpLocation[]> {
    const key = this.cacheKey(ctx);
    if (!force) {
      const hit = this.locationCache.get(key);
      if (hit) return hit;
    }
    const { row } = await this.get(ctx, '/mycodapi/api/Locations/Get_locations', this.auth(ctx), 'Account check');
    const list: any[] = Array.isArray(row.locationList) ? row.locationList : [];
    const locations = this.toLocations(list);
    this.locationCache.set(key, locations);
    return locations;
  }

  private toLocations(list: any[]): MnpLocation[] {
    return list.flatMap((item): MnpLocation[] => {
      const id = pick(item, 'locationID', 'locationId');
      if (id == null) return [];
      return [{ id: String(id), name: String(pick(item, 'locationName') ?? ''), address: pick(item, 'locationAddress') }];
    });
  }

  private async subAccounts(ctx: AccountContext, force = false): Promise<MnpSubAccount[]> {
    const key = this.cacheKey(ctx);
    if (!force) {
      const hit = this.subCache.get(key);
      if (hit) return hit;
    }
    const { row } = await this.get(ctx, '/mycodapi/api/UserManagement/GetSubAccounts', this.auth(ctx), 'Sub-accounts');
    const list: any[] = Array.isArray(row.locationList) ? row.locationList : [];
    const subs = list.flatMap((item): MnpSubAccount[] => {
      const id = pick(item, 'subAccountId', 'SubAccountId');
      if (id == null) return [];
      return [{ id: String(id), name: String(pick(item, 'shipperName') ?? ''), address: pick(item, 'shipperAddress') }];
    });
    this.subCache.set(key, subs);
    return subs;
  }

  /** Locations of one sub-account. Empty when M&P can't say, so the account's own list is used instead. */
  private async subLocations(ctx: AccountContext, subAccountId: number, force = false): Promise<MnpLocation[]> {
    const key = `${this.cacheKey(ctx)}:${subAccountId}`;
    if (!force) {
      const hit = this.locationCache.get(key);
      if (hit) return hit;
    }
    const a = this.auth(ctx);
    let list: any[];
    try {
      const { row } = await this.get(ctx, '/mycodapi/api/Locations/GetSubAccountLocations', { username: a.username, password: a.password, SubAccountId: subAccountId }, 'Sub-account locations');
      list = Array.isArray(row.locationList) ? row.locationList : [];
    } catch (e) {
      if (e instanceof CourierError && /Unauthorized/.test(e.message)) throw e;
      return [];
    }
    const locations = this.toLocations(list);
    this.locationCache.set(key, locations);
    return locations;
  }

  private async pickupLocations(ctx: AccountContext, subAccountId?: number): Promise<MnpLocation[]> {
    const own = subAccountId === undefined ? [] : await this.subLocations(ctx, subAccountId);
    return own.length ? own : this.locations(ctx);
  }

  /** Every location this login can see: the account's and each sub-account's. */
  private async allLocations(ctx: AccountContext): Promise<MnpLocation[]> {
    const all = new Map((await this.locations(ctx)).map((l) => [l.id, l]));
    for (const sub of (await this.subAccounts(ctx)).slice(0, MAX_SUB_ACCOUNTS_LISTED)) {
      for (const l of await this.subLocations(ctx, Number(sub.id))) all.set(l.id, l);
    }
    return [...all.values()];
  }

  private async accountsOf(ctx: AccountContext): Promise<MnpAccount[]> {
    const { row } = await this.get(ctx, '/mycodapi/api/UserManagement/GetAccounts', this.login(ctx), 'Accounts');
    const list: any[] = Array.isArray(row.locationList) ? row.locationList : [];
    return list.flatMap((item): MnpAccount[] => {
      const accountNo = pick(item, 'AccountNo', 'accountNo');
      if (!accountNo) return [];
      const cod = pick(item, 'IsCod', 'isCod');
      return [{ accountNo: String(accountNo), cod: cod === true || /^(true|1|yes)$/i.test(String(cod ?? '')) }];
    });
  }

  // ------------------------------------------------------------------ connecting

  /** M&P's own app asks for username and password only: the rest comes from M&P. */
  async completeCredentials(ctx: AccountContext): Promise<Record<string, any>> {
    const credentials: Record<string, any> = { ...ctx.credentials };
    const blank = (key: string) => String(credentials[key] ?? '').trim() === '';
    const choose = (message: string) => new CourierError(C, message, { retriable: false });
    const ignoreUnlessLogin = (e: unknown) => {
      if (e instanceof CourierError && /Unauthorized/.test(e.message)) throw e;
      return [];
    };

    if (blank('accountNo')) {
      const accounts = await this.accountsOf(ctx);
      const cod = accounts.filter((a) => a.cod);
      const only = cod.length === 1 ? cod[0] : accounts.length === 1 ? accounts[0] : undefined;
      if (!only) {
        throw choose(
          accounts.length
            ? `This M&P login has several accounts. Send accountNo, one of: ${accounts.map((a) => `${a.accountNo}${a.cod ? ' (COD)' : ''}`).join(', ')}`
            : 'M&P returned no account for this login',
        );
      }
      credentials.accountNo = only.accountNo;
    }

    const complete = { ...ctx, credentials };
    const subs: MnpSubAccount[] = await this.subAccounts(complete, true).catch(ignoreUnlessLogin);
    if (blank('subAccountId')) {
      // Booking always needs one, so a login with several must say which.
      if (subs.length > 1) throw choose(`This M&P account has several sub-accounts. Send subAccountId, one of: ${subs.map((s) => `${s.id}${s.name ? ` (${s.name})` : ''}`).join(', ')}`);
      if (subs.length === 1) credentials.subAccountId = subs[0].id;
    }
    if (blank('locationId') && !blank('subAccountId')) {
      const locations: MnpLocation[] = await this.pickupLocations(complete, Number(credentials.subAccountId)).catch(ignoreUnlessLogin);
      if (locations.length === 1) credentials.locationId = locations[0].id;
    }
    return credentials;
  }

  /** Every account on the login, with its sub-accounts and their pickup locations, for the merchant to choose from. */
  async discoverAccounts(ctx: AccountContext) {
    const accounts = await this.accountsOf(ctx);
    return {
      accounts: await Promise.all(
        accounts.slice(0, 10).map(async (account) => {
          const scoped = { ...ctx, credentials: { ...ctx.credentials, accountNo: account.accountNo } };
          try {
            const subs = (await this.subAccounts(scoped, true)).slice(0, MAX_SUB_ACCOUNTS_LISTED);
            return {
              ...account,
              locations: await this.locations(scoped, true),
              subAccounts: await Promise.all(subs.map(async (s) => ({ ...s, locations: await this.subLocations(scoped, Number(s.id), true) }))),
            };
          } catch (e) {
            return { ...account, error: (e as Error).message };
          }
        }),
      ),
    };
  }

  async verifyCredentials(ctx: AccountContext): Promise<void> {
    const auth = this.auth(ctx);
    // A wrong account number is rejected when M&P lists the login's accounts. If that call is down, the location
    // call below still proves the username and password.
    let accounts: MnpAccount[] = [];
    try {
      accounts = await this.accountsOf(ctx);
    } catch (e) {
      if (e instanceof CourierError && /Unauthorized/.test(e.message)) throw e;
    }
    const known = accounts.some((a) => a.accountNo.toUpperCase() === auth.AccountNo.toUpperCase());
    if (accounts.length && !known) {
      throw new CourierError(
        C,
        `Unauthorized: account number ${auth.AccountNo} is not on this M&P login. Available: ${accounts.map((a) => `${a.accountNo}${a.cod ? ' (COD)' : ''}`).join(', ')}`,
        { retriable: false },
      );
    }
    const locations = await this.locations(ctx, true);
    const sub = this.optionalNumber(ctx, 'subAccountId');
    const loc = String(ctx.credentials.locationId ?? '').trim();
    // The same sub-account booking would use: the saved one, or the only one.
    const pickups = await this.pickupLocations(ctx, sub ?? (loc ? await this.resolveSubAccount(ctx).catch(() => undefined) : undefined));
    if (loc && pickups.length && !pickups.some((l) => this.sameId(l.id, loc))) {
      throw new CourierError(C, `locationId ${loc} is not a pickup location of this M&P ${sub === undefined ? 'account' : 'sub-account'}. Available: ${this.locationChoices(pickups)}`, { retriable: false });
    }
    if (sub !== undefined) {
      const subs = await this.subAccounts(ctx, true);
      if (subs.length && !subs.some((s) => this.sameId(s.id, String(sub)))) {
        throw new CourierError(C, `subAccountId ${sub} is not on this M&P account. Available: ${subs.map((s) => `${s.id}${s.name ? ` (${s.name})` : ''}`).join(', ')}`, { retriable: false });
      }
    }
    const ret = this.optionalNumber(ctx, 'returnLocation');
    const anywhere = [...locations, ...pickups];
    if (ret !== undefined && anywhere.length && !anywhere.some((l) => this.sameId(l.id, String(ret)))) {
      throw new CourierError(C, `returnLocation ${ret} is not a location on this M&P account. Available: ${this.locationChoices(anywhere)}`, { retriable: false });
    }
  }

  /** Account numbers, pickup locations and sub-accounts. The ids are what booking saves as locationId and subAccountId. */
  async getAccountInfo(ctx: AccountContext) {
    const accounts = await this.accountsOf(ctx);
    const locations = await this.locations(ctx, true);
    let subAccounts: (MnpSubAccount & { locations?: MnpLocation[] })[] | { error: string };
    try {
      const subs = await this.subAccounts(ctx, true);
      subAccounts = await Promise.all(
        subs.map(async (s, i) => (i < MAX_SUB_ACCOUNTS_LISTED ? { ...s, locations: await this.subLocations(ctx, Number(s.id), true) } : s)),
      );
    } catch (e) {
      if (e instanceof CourierError && /Unauthorized/.test(e.message)) throw e;
      subAccounts = { error: (e as Error).message };
    }
    return {
      accounts,
      locations,
      subAccounts,
      bookingDefaults: {
        accountNo: this.auth(ctx).AccountNo,
        insertType: this.optionalNumber(ctx, 'insertType') ?? DEFAULT_INSERT_TYPE,
        service: this.serviceName(String(ctx.credentials.service ?? '')),
        locationId: String(ctx.credentials.locationId ?? '').trim() || null,
        returnLocation: this.optionalNumber(ctx, 'returnLocation') ?? null,
        subAccountId: this.optionalNumber(ctx, 'subAccountId') ?? null,
      },
    };
  }

  // ------------------------------------------------------------------ booking

  async getCities(ctx: AccountContext, force = false): Promise<CityInfo[]> {
    const key = this.cacheKey(ctx);
    if (!force) {
      const hit = this.cityCache.get(key);
      if (hit) return hit;
    }
    // Get_Cities_All is the delivery list. Booking must send one of these names.
    const { row } = await this.get(ctx, '/mycodapi/api/Branches/Get_Cities_All', this.auth(ctx), 'City list');
    const names = pick(row, 'City', 'city');
    const cities = [...new Set((Array.isArray(names) ? names : []).map((name) => String(name).trim()).filter(Boolean))].map((name) => ({ name }));
    this.cityCache.set(key, cities);
    return cities;
  }

  /** Exact name only, then the spelling M&P published. "Lahore" must not book as "Awan Town Lahore". */
  private async resolveCity(ctx: AccountContext, name: string): Promise<string> {
    const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');
    const wanted = plain(name);
    const cities = await this.getCities(ctx);
    if (!cities.length) throw new CourierError(C, 'M&P returned no delivery cities. Check the API username, password and account number.', { retriable: false });
    const hit = cities.find((city) => !!wanted && plain(city.name) === wanted);
    if (!hit) {
      const sample = cities.filter((city) => plain(city.name).startsWith(wanted.slice(0, 2))).slice(0, 5).map((city) => city.name);
      throw new CourierError(C, `Unknown destination city "${name}"${sample.length ? `. Did you mean: ${sample.join(', ')}?` : ''}`, { retriable: false });
    }
    return hit.name;
  }

  private async resolveLocation(ctx: AccountContext, explicit?: string, subAccountId?: number): Promise<string> {
    const wanted = String(explicit ?? ctx.credentials.locationId ?? '').trim();
    const locations = await this.pickupLocations(ctx, subAccountId);
    if (wanted) {
      if (locations.length && !locations.some((l) => this.sameId(l.id, wanted))) {
        throw new CourierError(C, `locationId ${wanted} is not on this M&P account. Available: ${this.locationChoices(locations)}`, { retriable: false });
      }
      const hit = locations.find((l) => this.sameId(l.id, wanted));
      return hit?.id ?? wanted;
    }
    if (locations.length === 1) return locations[0].id;
    if (!locations.length) {
      throw new CourierError(C, 'M&P returned no pickup location. Set locationId to the id M&P issued (GET /v1/couriers/mnp/account-info).', { retriable: false });
    }
    throw new CourierError(C, `This M&P account has several pickup locations. Set locationId or pass pickupAddressCode. Locations: ${this.locationChoices(locations)}`, { retriable: false });
  }

  private async resolveSubAccount(ctx: AccountContext): Promise<number> {
    const explicit = this.optionalNumber(ctx, 'subAccountId');
    const subs = await this.subAccounts(ctx);
    if (explicit !== undefined) {
      if (subs.length && !subs.some((s) => this.sameId(s.id, String(explicit)))) {
        throw new CourierError(C, `subAccountId ${explicit} is not on this M&P account. Available: ${subs.map((s) => `${s.id}${s.name ? ` (${s.name})` : ''}`).join(', ')}`, { retriable: false });
      }
      return explicit;
    }
    if (subs.length === 1) {
      const id = Number(subs[0].id);
      if (!Number.isFinite(id)) throw new CourierError(C, `M&P sub-account id "${subs[0].id}" is not a number. Set subAccountId to the id M&P issued.`, { retriable: false });
      return id;
    }
    if (!subs.length) throw new CourierError(C, 'M&P returned no sub-account. Set subAccountId to the id M&P issued.', { retriable: false });
    throw new CourierError(C, `This M&P account has several sub-accounts. Set subAccountId. Available: ${subs.map((s) => `${s.id}${s.name ? ` (${s.name})` : ''}`).join(', ')}`, { retriable: false });
  }

  /** Manual examples: "Overnight" / "O", and "Second Day" / "S". Anything else is sent as given. */
  private serviceName(raw: string): string {
    const s = raw.trim();
    if (!s || /^o(vernight)?$/i.test(s)) return 'Overnight';
    if (/^s$/i.test(s) || /second/i.test(s)) return 'Second Day';
    return s;
  }

  /** What M&P refuses outright, found before anything is sent. Returns the cleaned values. */
  private check(input: BookingInput) {
    if (input.orderType && input.orderType !== 'NORMAL') {
      throw new CourierError(C, 'M&P books forward shipments only (no reverse or replacement orders in this API)', { retriable: false });
    }
    if (input.orderRef.length > 50) throw new CourierError(C, 'orderRef is longer than the 50 characters M&P accepts', { retriable: false });
    if (input.consignee.name.trim().length > 50) throw new CourierError(C, 'Consignee name is longer than the 50 characters M&P accepts', { retriable: false });
    if (input.consignee.address.trim().length > 255) throw new CourierError(C, 'Consignee address is longer than the 255 characters M&P accepts', { retriable: false });
    const email = input.consignee.email?.trim() || '';
    if (email.length > 50) throw new CourierError(C, 'Consignee email is longer than the 50 characters M&P accepts', { retriable: false });
    const pieces = Math.round(input.pieces || 1);
    if (pieces < 1 || pieces > MAX_PIECES) throw new CourierError(C, `M&P accepts 1 to ${MAX_PIECES} pieces`, { retriable: false });
    if (input.codAmount > MAX_COD) throw new CourierError(C, `COD amount ${input.codAmount} exceeds the M&P maximum of ${MAX_COD}`, { retriable: false });
    const weight = input.weightKg > 0 ? input.weightKg : 0.5;
    if (weight > MAX_WEIGHT_KG) throw new CourierError(C, `Weight ${weight}kg exceeds the M&P maximum of ${MAX_WEIGHT_KG}kg`, { retriable: false });
    const phone = normalizePkPhone(input.consignee.phone);
    if (!/^03\d{9}$/.test(phone)) {
      throw new CourierError(C, `M&P needs the consignee mobile as 03XXXXXXXXX (got "${input.consignee.phone}")`, { retriable: false });
    }
    return { email, pieces, weight, phone };
  }

  /** The per-parcel fields; a single booking and each row of a bulk booking carry the same ones. */
  private parcelFields(ctx: AccountContext, input: BookingInput, checked: { email: string; pieces: number; weight: number; phone: string }, city: string) {
    return {
      consigneeName: input.consignee.name.trim(),
      consigneeAddress: input.consignee.address.trim(),
      consigneeMobNo: checked.phone,
      consigneeEmail: checked.email, // the manual says the field must be present even when empty
      destinationCityName: city,
      pieces: checked.pieces,
      weight: Math.round(checked.weight * 1000) / 1000,
      codAmount: Math.max(0, Math.round(input.codAmount)),
      custRefNo: input.orderRef,
      productDetails: (input.itemsDescription || 'Goods').slice(0, 50),
      fragile: input.fragile ? 'YES' : 'NO',
      service: this.serviceName(String(input.serviceCode || ctx.credentials.service || '')),
      remarks: (input.remarks || '').slice(0, 400),
      insuranceValue: input.declaredValue ? String(Math.round(input.declaredValue)) : '0',
    };
  }

  async book(ctx: AccountContext, input: BookingInput): Promise<BookingResult> {
    const checked = this.check(input);
    const auth = this.auth(ctx);
    const city = await this.resolveCity(ctx, input.consignee.city);
    const subAccountId = await this.resolveSubAccount(ctx);
    const locationID = await this.resolveLocation(ctx, input.pickupAddressCode, subAccountId);
    const payload = {
      ...auth,
      ...this.parcelFields(ctx, input, checked, city),
      locationID,
      InsertType: this.optionalNumber(ctx, 'insertType') ?? DEFAULT_INSERT_TYPE,
      ReturnLocation: this.optionalNumber(ctx, 'returnLocation') ?? Number(locationID),
      subAccountId,
    };
    if (!Number.isFinite(payload.ReturnLocation)) {
      throw new CourierError(C, 'Set returnLocation to the numeric return location M&P issued. The pickup location id is not numeric, so it cannot be used as the default.', { retriable: false });
    }

    // Never retried: a second try could book the same parcel twice.
    input.onSubmit?.();
    const res = await this.http(ctx).request({ method: 'POST', url: '/mycodapi/api/Booking/InsertBookingData', data: payload }, { retries: 0 });
    const body = asJson(res.data);
    const row = Array.isArray(body) ? body[0] : body;
    if (!row || typeof row !== 'object') {
      throw new CourierError(C, `Booking: M&P sent an unreadable answer (HTTP ${res.status}). Check the M&P portal before booking again.`, { retriable: true, httpStatus: res.status, raw: body });
    }
    const flag = row.isSuccess ?? row.isSucces;
    const msg = this.messageOf(row);
    const trackingNumber = String(pick(row, 'orderReferenceId') ?? '').trim();
    // A consignment number with a refusal flag is not a booking. A refusal message with no number is final.
    if (trackingNumber && !falsy(flag)) {
      const shipper = (await this.subAccounts(ctx)).find((s) => this.sameId(s.id, String(subAccountId)));
      const meta = { pickupLocationId: locationID, ...(shipper?.name ? { shipperName: shipper.name } : {}), ...(shipper?.address ? { shipperAddress: String(shipper.address) } : {}) };
      return { trackingNumber, meta, raw: body };
    }
    const unclear = res.status < 400 && !falsy(flag) && !msg;
    throw new CourierError(C, `Booking failed: ${msg || (trackingNumber ? 'M&P refused the booking' : `HTTP ${res.status}`)}${unclear ? '. Check the M&P portal before booking again.' : ''}`, {
      httpStatus: res.status,
      retriable: unclear || res.status >= 500,
      raw: body,
    });
  }

  /**
   * Books several parcels with one InsertBulkBookingData call per pickup location (manual section 1.3). Each parcel gets its own
   * outcome, matched by the order reference (custRefNo) M&P echoes back as orderRefNum. The manual lists no AccountNo,
   * ReturnLocation or subAccountId for this endpoint; they are sent anyway, as in a single booking, so an account that needs
   * them keeps them (an extra field that M&P doesn't read is ignored).
   */
  async bookMany(ctx: AccountContext, inputs: BookingInput[]): Promise<BulkBookingOutcome[]> {
    const outcomes: BulkBookingOutcome[] = new Array(inputs.length);
    const refused = (error: unknown): BulkBookingOutcome => ({ ok: false, error: error instanceof Error ? error : new Error(String(error)), sent: false });
    type Ready = { index: number; input: BookingInput; fields: Record<string, unknown> };
    const byLocation = new Map<string, Ready[]>();
    let auth: ReturnType<MnpAdapter['auth']>;
    let subAccountId: number;
    try {
      auth = this.auth(ctx);
      subAccountId = await this.resolveSubAccount(ctx);
    } catch (e) {
      return inputs.map(() => refused(e));
    }
    const seen = new Set<string>();
    for (let index = 0; index < inputs.length; index += 1) {
      const input = inputs[index];
      try {
        const checked = this.check(input);
        if (seen.has(input.orderRef)) throw new CourierError(C, `Order ${input.orderRef} is in this request twice`, { retriable: false });
        seen.add(input.orderRef);
        const city = await this.resolveCity(ctx, input.consignee.city);
        const locationID = await this.resolveLocation(ctx, input.pickupAddressCode, subAccountId);
        const list = byLocation.get(locationID) ?? [];
        list.push({ index, input, fields: this.parcelFields(ctx, input, checked, city) });
        byLocation.set(locationID, list);
      } catch (e) {
        outcomes[index] = refused(e);
      }
    }

    for (const [locationID, group] of byLocation) {
      const returnLocation = this.optionalNumber(ctx, 'returnLocation') ?? Number(locationID);
      if (!Number.isFinite(returnLocation)) {
        const e = new CourierError(C, 'Set returnLocation to the numeric return location M&P issued. The pickup location id is not numeric, so it cannot be used as the default.', { retriable: false });
        for (const item of group) outcomes[item.index] = refused(e);
        continue;
      }
      const payload = {
        ...auth,
        locationID,
        InsertType: this.optionalNumber(ctx, 'insertType') ?? DEFAULT_INSERT_TYPE,
        ReturnLocation: returnLocation,
        subAccountId,
        BulkConsignmentList: group.map((item, position) => ({ id: position + 1, ...item.fields })),
      };
      let res: Awaited<ReturnType<CourierHttp['request']>>;
      try {
        // Never retried: a second try could book the same parcels twice.
        res = await this.http(ctx).request({ method: 'POST', url: '/mycodapi/api/Booking/InsertBulkBookingData', data: payload }, { retries: 0 });
      } catch (e) {
        // Whether M&P got it is the error's to say (notSent: it never left); anything else may have booked them.
        const notSent = e instanceof CourierError && !!e.opts.notSent;
        for (const item of group) outcomes[item.index] = { ok: false, error: e instanceof Error ? e : new Error(String(e)), sent: !notSent };
        continue;
      }
      const body = asJson(res.data);
      const row = Array.isArray(body) ? body[0] : body;
      const list: any[] = row && typeof row === 'object' && Array.isArray((row as any).orderReferenceIdList) ? (row as any).orderReferenceIdList : [];
      const flag = row && typeof row === 'object' ? (row as any).isSuccess ?? (row as any).isSucces : undefined;
      const topMessage = row && typeof row === 'object' ? this.messageOf(row) : '';
      const shipper = (await this.subAccounts(ctx).catch(() => [])).find((sub) => this.sameId(sub.id, String(subAccountId)));
      const meta = { pickupLocationId: locationID, ...(shipper?.name ? { shipperName: shipper.name } : {}), ...(shipper?.address ? { shipperAddress: String(shipper.address) } : {}) };
      for (const item of group) {
        const entry = list.find((candidate) => String(pick(candidate, 'orderRefNum') ?? '').trim() === item.input.orderRef);
        const said = String(pick(entry, 'message') ?? '').trim();
        // The consignment number comes back in `message`; a refusal comes back there too, as words.
        if (entry && truthy(entry.success) && /^[A-Za-z0-9-]{6,}$/.test(said) && /\d/.test(said)) {
          outcomes[item.index] = { ok: true, result: { trackingNumber: said, meta, raw: body } };
        } else if (entry) {
          outcomes[item.index] = { ok: false, sent: true, error: new CourierError(C, `Booking failed: ${said || 'M&P refused the booking'}`, { httpStatus: res.status, retriable: false, raw: body }) };
        } else if (list.length === 0 && row && typeof row === 'object' && falsy(flag) && topMessage && res.status < 500) {
          // The whole request was refused, with a reason and no per-parcel list: nothing was booked.
          outcomes[item.index] = { ok: false, sent: true, error: new CourierError(C, `Booking failed: ${topMessage}`, { httpStatus: res.status, retriable: false, raw: body }) };
        } else {
          // M&P answered, but not about this parcel: it may or may not have been booked. Checked at M&P by order number.
          outcomes[item.index] = { ok: false, sent: true, error: new CourierError(C, `Booking: M&P did not say what became of ${item.input.orderRef} (HTTP ${res.status}). Check the M&P portal before booking again.`, { httpStatus: res.status, retriable: true, raw: body }) };
        }
      }
    }
    return outcomes;
  }

  /** Voids from the location the parcel was booked from; a location given with the request wins. */
  async cancel(ctx: AccountContext, trackingNumber: string, options: CancelOptions = {}) {
    const auth = this.auth(ctx);
    // A location we booked from, or the caller names, goes to M&P as it is: M&P decides whether it is right.
    const locationID = options.pickupAddressCode || options.meta?.pickupLocationId || (await this.defaultLocation(ctx));
    const { row, body } = await this.post(
      ctx,
      '/mycodapi/api/Booking/VoidConsignment',
      { Username: auth.username, password: auth.password, locationID, consignmentNumberList: [trackingNumber] },
      'Cancel',
      0,
    );
    const list: any[] = Array.isArray(row.orderReferenceIdList) ? row.orderReferenceIdList : [];
    const item = list.find((entry) => this.sameCn(pick(entry, 'consignmentNumber'), trackingNumber)) ?? (list.length === 1 ? list[0] : undefined);
    const topOk = truthy(row.isSuccess ?? row.isSucces);
    const ok = item ? truthy(item.success) || (item.success === undefined && topOk) : topOk;
    const message = String(pick(item, 'message') ?? this.messageOf(row) ?? '');
    if (!ok || /fail|not void|cannot|can not/i.test(message)) {
      throw new CourierError(C, `Cancel failed: ${message || 'M&P did not void this consignment'}`, { raw: body });
    }
    return { ok: true, message: message || 'CN marked void', raw: body };
  }

  private async defaultLocation(ctx: AccountContext): Promise<string> {
    let subAccountId: number | undefined;
    try {
      subAccountId = await this.resolveSubAccount(ctx);
    } catch (e) {
      if (e instanceof CourierError && /Unauthorized/.test(e.message)) throw e;
    }
    return this.resolveLocation(ctx, undefined, subAccountId);
  }

  async getLabel(): Promise<{ contentType: string; data: Buffer } | { url: string }> {
    throw new NotSupportedError(C, 'Labels');
  }

  // ------------------------------------------------------------------ tracking

  async track(ctx: AccountContext, trackingNumber: string): Promise<TrackResult> {
    const [row] = await this.trackMany(ctx, [trackingNumber]);
    return row;
  }

  /** Authenticated bulk tracking, 100 per call (the manual allows 200). One result per requested number, in order. */
  async trackMany(ctx: AccountContext, trackingNumbers: string[]): Promise<TrackResult[]> {
    const auth = this.auth(ctx);
    const out: TrackResult[] = [];
    for (const group of chunk(trackingNumbers, BULK_TRACK)) {
      const res = await this.http(ctx).request({
        method: 'POST',
        url: '/mycodapi/api/Tracking/Bulk_Consignment_Tracking_New',
        data: { Username: auth.username, Password: auth.password, AccountNo: auth.AccountNo, Consignments: group },
      });
      const body = asJson(res.data);
      const row = Array.isArray(body) ? body[0] : body;
      if (res.status >= 400 || !row || typeof row !== 'object') {
        throw new CourierError(C, `Tracking failed: M&P sent an unreadable answer (HTTP ${res.status})`, { httpStatus: res.status, retriable: res.status >= 500, raw: body });
      }
      const msg = this.messageOf(row);
      if (AUTH_RE.test(msg)) throw new CourierError(C, `Unauthorized: ${msg}`, { raw: body });
      const flag = row.isSuccess ?? row.isSucces;
      const details: any[] = Array.isArray(row.tracking_Details) ? row.tracking_Details : [];
      if (falsy(flag) && !details.length) {
        if (NOT_FOUND_RE.test(msg) && group.length > 1) {
          // One bad number can fail the whole call: split until only the bad one is left out.
          const half = Math.ceil(group.length / 2);
          out.push(...(await this.trackMany(ctx, group.slice(0, half))), ...(await this.trackMany(ctx, group.slice(half))));
          continue;
        }
        if (NOT_FOUND_RE.test(msg)) {
          out.push(...group.map((tn) => this.missing(tn, body)));
          continue;
        }
        throw new CourierError(C, `Tracking failed: ${msg || `HTTP ${res.status}`}`, { httpStatus: res.status, retriable: res.status >= 500, raw: body });
      }
      for (const tn of group) {
        const detail = details.find((item) => this.sameCn(pick(item, 'ConsignmentNumber'), tn));
        out.push(detail ? this.parseDetail(tn, detail, body) : this.missing(tn, body));
      }
    }
    return out;
  }

  /** Payment fields for parcels already delivered, read from the same authenticated tracking call. */
  async getPayments(ctx: AccountContext, trackingNumbers: string[]): Promise<{ trackingNumber: string; payment: PaymentInfo }[]> {
    const rows = await this.trackMany(ctx, trackingNumbers);
    return rows.flatMap((r) => (r.found && r.payment ? [{ trackingNumber: r.trackingNumber, payment: r.payment }] : []));
  }

  /**
   * What the tracking reply says about the money (manual 6.2): PaymentID, PaymentDate, AmountPaid, InstrumentNumber and the
   * invoice lines. A parcel with a PaymentID or an AmountPaid above zero counts as paid out.
   */
  private paymentOf(detail: any): PaymentInfo {
    const number = (v: unknown) => {
      const n = Number(String(v ?? '').replace(/,/g, '').trim());
      return String(v ?? '').trim() !== '' && Number.isFinite(n) ? n : undefined;
    };
    const text = (v: unknown) => {
      const t = String(v ?? '').trim();
      return t && t !== '0' ? t : undefined;
    };
    const paymentId = text(pick(detail, 'PaymentID'));
    const amountPaid = number(pick(detail, 'AmountPaid'));
    const invoices = (Array.isArray(detail?.CNTrackingInvDetail) ? detail.CNTrackingInvDetail : []).map((i: any) => ({
      invoiceNumber: text(pick(i, 'InvoiceNumber')),
      invoiceDate: text(pick(i, 'InvoiceDate')),
      amount: number(pick(i, 'AmountInvoiced')),
      type: text(pick(i, 'InvoiceType')),
    }));
    const invoiced = invoices.filter((i: any) => i.amount !== undefined);
    const paid = !!paymentId || (amountPaid ?? 0) > 0;
    return {
      paid: paid ? true : undefined,
      amountPaid: paid ? amountPaid : undefined,
      paidAt: paid ? this.when(pick(detail, 'PaymentDate')) : undefined,
      reference: paymentId,
      fees: invoiced.length ? Math.round(invoiced.reduce((sum: number, i: any) => sum + i.amount, 0) * 100) / 100 : undefined,
      detail: {
        paymentId,
        paymentDate: text(pick(detail, 'PaymentDate')),
        amountPaid,
        instrumentNumber: text(pick(detail, 'InstrumentNumber')),
        adjustedPaymentId: text(pick(detail, 'AdjustedPaymentID')),
        adjustedPaymentDate: text(pick(detail, 'AdjustedPaymentDate')),
        invoices: invoices.length ? invoices : undefined,
      },
    };
  }

  /** COD payment fields on the consignment, plus proof of delivery when M&P has one. */
  async getPaymentStatus(ctx: AccountContext, trackingNumber: string) {
    const auth = this.auth(ctx);
    const [tracked] = await this.trackMany(ctx, [trackingNumber]);
    if (!tracked?.found) throw new CourierError(C, `No M&P consignment ${trackingNumber} on this account`, { retriable: false, raw: tracked?.raw });
    const detail = this.detailFrom(tracked.raw, trackingNumber);
    let proof: unknown = null;
    try {
      proof = await this.proof(ctx, trackingNumber);
    } catch (e) {
      if (e instanceof CourierError && /Unauthorized/.test(e.message)) throw e;
    }
    return {
      trackingNumber,
      codAmount: pick(detail, 'CODAmount'),
      paymentId: pick(detail, 'PaymentID'),
      amountPaid: pick(detail, 'AmountPaid'),
      paymentDate: pick(detail, 'PaymentDate'),
      instrumentNumber: pick(detail, 'InstrumentNumber'),
      adjustedPaymentId: pick(detail, 'AdjustedPaymentID'),
      adjustedPaymentDate: pick(detail, 'AdjustedPaymentDate'),
      invoices: Array.isArray(detail?.CNTrackingInvDetail) ? detail.CNTrackingInvDetail : [],
      proofOfDelivery: proof,
    };
  }

  // ------------------------------------------------------------------ label

  /**
   * M&P's API has no label, so this is what ours shows. Shipper and return address come from the booking or M&P's
   * lists; `shipperName`, `shipperPhone` and `shipperAddress` on the account override them.
   */
  async labelData(ctx: AccountContext, s: StoredParcel): Promise<LabelData> {
    if (!s.parcel?.address) {
      throw new CourierError(C, 'This parcel was saved without its address, so no label can be made here. Print it from the M&P portal.', { retriable: false });
    }
    const own = (key: string) => String(ctx.credentials[key] ?? '').trim() || undefined;
    let shipperName = own('shipperName') ?? s.meta?.shipperName;
    let shipperAddress = own('shipperAddress') ?? s.meta?.shipperAddress;
    let returnAddress: string | undefined;
    // A label must still print when M&P's lists can't be read.
    try {
      const subAccountId = await this.resolveSubAccount(ctx);
      if (!shipperName || !shipperAddress) {
        const sub = (await this.subAccounts(ctx)).find((a) => this.sameId(a.id, String(subAccountId)));
        shipperName ??= sub?.name || undefined;
        shipperAddress ??= sub?.address || undefined;
      }
      const returnTo = String(this.optionalNumber(ctx, 'returnLocation') ?? s.meta?.pickupLocationId ?? '');
      returnAddress = (await this.pickupLocations(ctx, subAccountId)).find((l) => !!returnTo && this.sameId(l.id, returnTo))?.address;
    } catch {
      // keep what the booking already gave
    }
    return {
      courier: 'M&P',
      trackingNumber: s.trackingNumber,
      service: this.serviceName(String(s.parcel.serviceCode || ctx.credentials.service || '')),
      orderRef: s.orderRef ?? undefined,
      date: s.createdAt,
      consignee: { name: s.consigneeName ?? '', phone: normalizePkPhone(s.consigneePhone ?? ''), address: s.parcel.address, city: s.city ?? '' },
      codAmount: s.codAmount ?? 0,
      pieces: s.parcel.pieces,
      weightKg: s.parcel.weightKg,
      items: s.parcel.itemsDescription,
      remarks: s.parcel.remarks,
      fragile: s.parcel.fragile,
      shipper: { name: shipperName, phone: own('shipperPhone'), address: shipperAddress },
      returnAddress,
    };
  }

  // ------------------------------------------------------------------ proof of delivery

  /** This M&P call takes no account number, so callers must first know the parcel is this merchant's. */
  private async proof(ctx: AccountContext, trackingNumber: string): Promise<unknown> {
    const a = this.auth(ctx);
    const { row } = await this.get(ctx, '/mycodapi/api/Reports/GetProofOfDelivery', { username: a.username, password: a.password, consignmentNumber: trackingNumber }, 'Proof of delivery');
    return row.proofOfDeliveryList ?? null;
  }

  private async mustBeOnAccount(ctx: AccountContext, trackingNumber: string) {
    const tracked = await this.track(ctx, trackingNumber);
    if (!tracked.found) throw new CourierError(C, `No M&P consignment ${trackingNumber} on this account`, { retriable: false, raw: tracked.raw });
  }

  async getProofOfDelivery(ctx: AccountContext, trackingNumber: string) {
    await this.mustBeOnAccount(ctx, trackingNumber);
    return this.proof(ctx, trackingNumber);
  }

  // ------------------------------------------------------------------ find by order number

  async findByOrderRef(ctx: AccountContext, orderRef: string): Promise<FoundBooking[]> {
    const a = this.auth(ctx);
    const rows = await this.report(
      () => this.post(ctx, '/mycodapi/api/Reports/CN_Detail_Customer_Order_No', { UserName: a.username, Password: a.password, CustomerOrderRef: orderRef, AccountNumber: a.AccountNo }, 'Order lookup', 0),
    );
    return rows
      .filter((d) => String(pick(d, 'CustomerOrderNo') ?? '').trim() === orderRef.trim())
      .flatMap((d) => {
        const trackingNumber = String(pick(d, 'consignmentNumber') ?? '').trim();
        return trackingNumber ? [{ trackingNumber, codAmount: Number(pick(d, 'CODAmount') ?? 0), consigneePhone: String(pick(d, 'consigneePhoneNo') ?? '') }] : [];
      });
  }

  /** The `Details` rows of an M&P report. "No records" is an empty list, not an error. */
  private async report(call: () => Promise<{ row: any }>): Promise<any[]> {
    try {
      const { row } = await call();
      return Array.isArray(row.Details) ? row.Details : [];
    } catch (e) {
      if (e instanceof CourierError && !/Unauthorized/.test(e.message) && NO_RECORDS_RE.test(e.message)) return [];
      throw e;
    }
  }

  // ------------------------------------------------------------------ failed deliveries (shipper advice)

  async listShipperAdvices(ctx: AccountContext, q: ShipperAdviceQuery): Promise<ShipperAdvice[]> {
    this.checkRange(q.from, q.to, false);
    const a = this.auth(ctx);
    const rows = await this.report(() =>
      this.get(
        ctx,
        '/mycodapi/api/ShipperAdvice/GetShipperAdvices',
        { username: a.username, password: a.password, Accountno: a.AccountNo, reportcheckbox: q.closed ? '1' : '0', cn: q.trackingNumber, StartDate: q.from, EndDate: q.to },
        'Shipper advice list',
      ),
    );
    const text = (d: any, key: string) => {
      const value = String(pick(d, key) ?? '').trim();
      return value || undefined;
    };
    return rows.flatMap((d): ShipperAdvice[] => {
      const trackingNumber = text(d, 'CONSIGNMENTNUMBER');
      if (!trackingNumber) return [];
      return [{
        trackingNumber,
        orderRef: text(d, 'OrderRefNo'),
        ticketNumber: text(d, 'TICKETNO'),
        ticketDate: text(d, 'TICKETDATE'),
        bookingDate: text(d, 'BOOKINGDATE'),
        destination: text(d, 'DESTINATIONBRANCH'),
        reason: text(d, 'PENDINGREASON'),
        note: text(d, 'STANDARDNOTE'),
        callStatus: text(d, 'CALLSTATUS'),
        remarks: text(d, 'ADDITIONALREMARKS'),
        kpi: text(d, 'KPI'),
      }];
    });
  }

  async replyShipperAdvice(ctx: AccountContext, trackingNumber: string, reply: ShipperAdviceReply) {
    const refuse = (message: string) => new CourierError(C, message, { retriable: false });
    if (reply.action === 'REATTEMPT' && !reply.reattempt) throw refuse('Say how to re-attempt: reattempt is required with REATTEMPT');
    if (reply.reattempt === 'NEW_ADDRESS' && !reply.address?.trim()) throw refuse('A new address is required with NEW_ADDRESS');
    if ((reply.address?.length ?? 0) > 255) throw refuse('M&P accepts an address of up to 255 characters');
    if ((reply.remarks?.length ?? 0) > 400) throw refuse('M&P accepts remarks of up to 400 characters');
    const phone = reply.phone ? normalizePkPhone(reply.phone) : undefined;
    if (phone && !/^03\d{9}$/.test(phone)) throw refuse(`M&P needs the mobile as 03XXXXXXXXX (got "${reply.phone}")`);

    await this.mustBeOnAccount(ctx, trackingNumber);
    const a = this.auth(ctx);
    // A GET that changes something: sent once, never retried.
    const res = await this.http(ctx).request(
      {
        method: 'GET',
        url: '/mycodapi/api/ShipperAdvice/CloseShipperAdvice',
        params: {
          username: a.username,
          password: a.password,
          accountno: a.AccountNo,
          consignment: trackingNumber,
          adviceoption: ADVICE_CODE[reply.action],
          reattempt: reply.action === 'REATTEMPT' ? REATTEMPT_CODE[reply.reattempt!] : undefined,
          remarks: reply.remarks,
          consigneeaddress: reply.address,
          consigneeno: phone,
        },
      },
      { retries: 0 },
    );
    const { row, body } = this.accepted(res, 'Shipper advice');
    if (!truthy(row.isSuccess ?? row.isSucces)) throw new CourierError(C, `Shipper advice was not confirmed: ${this.messageOf(row) || 'M&P did not say it was saved'}`, { retriable: false, raw: body });
    return { ok: true, message: this.messageOf(row) || 'Success' };
  }

  // ------------------------------------------------------------------ payouts

  private checkRange(from: string | undefined, to: string | undefined, required: boolean) {
    const refuse = (message: string) => new CourierError(C, message, { retriable: false });
    if (!from && !to && !required) return;
    if (!from || !to) throw refuse('Both from and to are needed (YYYY-MM-DD)');
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
    if (!Number.isFinite(days) || days < 0) throw refuse('from must be a date on or before to');
    if (days > MAX_REPORT_DAYS) throw refuse(`M&P reports cover at most ${MAX_REPORT_DAYS} days at a time`);
  }

  /** Money M&P has paid out for one pickup location. The merchant's bank account number is not passed on. */
  async listSettlements(ctx: AccountContext, q: SettlementQuery) {
    this.checkRange(q.from, q.to, true);
    const a = this.auth(ctx);
    const locations = await this.allLocations(ctx);
    const wanted = String(q.locationId || ctx.credentials.locationId || (locations.length === 1 ? locations[0].id : '')).trim();
    const location = locations.find((l) => this.sameId(l.id, wanted));
    if (!location) {
      throw new CourierError(C, `Pass locationId, one of: ${this.locationChoices(locations) || 'none (M&P returned no location)'}`, { retriable: false });
    }
    let row: any = {};
    try {
      ({ row } = await this.post(
        ctx,
        '/mycodapi/api/Reports/Payment_Report',
        { UserName: a.username, Password: a.password, dateFrom: `${q.from}T00:00:00.000Z`, dateTo: `${q.to}T23:59:59.000Z`, locationID: location.id },
        'Payment report',
        2,
      ));
    } catch (e) {
      if (!(e instanceof CourierError) || /Unauthorized/.test(e.message) || !NO_RECORDS_RE.test(e.message)) throw e;
    }
    const amount = (d: any, key: string) => Number(pick(d, key) ?? 0) || 0;
    const data = (Array.isArray(row.Details) ? row.Details : []).map((d: any) => ({
      paymentId: String(pick(d, 'PaymentID') ?? ''),
      paidOn: pick(d, 'PaidOn'),
      codAmount: amount(d, 'RRAmount'),
      invoiceAmount: amount(d, 'InvoiceAmount'),
      netPayable: amount(d, 'NetPayable'),
      mode: pick(d, 'InstrumentMode'),
      reference: pick(d, 'InstrumentNumber'),
    }));
    const total = (key: 'codAmount' | 'invoiceAmount' | 'netPayable') => Math.round(data.reduce((sum: number, d: any) => sum + d[key], 0) * 100) / 100;
    return {
      data,
      meta: {
        locationId: location.id,
        from: q.from,
        to: q.to,
        count: data.length,
        totalCod: total('codAmount'),
        totalInvoiceAmount: total('invoiceAmount'),
        totalNetPayable: total('netPayable'),
      },
    };
  }

  // ------------------------------------------------------------------ parsing

  private sameCn(value: unknown, trackingNumber: string) {
    const a = String(value ?? '').replace(/\s/g, '');
    const b = trackingNumber.replace(/\s/g, '');
    return !!a && a.toUpperCase() === b.toUpperCase();
  }

  private detailFrom(raw: unknown, trackingNumber: string): any {
    const row = Array.isArray(raw) ? raw[0] : raw;
    const details: any[] = row && typeof row === 'object' && Array.isArray((row as any).tracking_Details) ? (row as any).tracking_Details : [];
    return details.find((item) => this.sameCn(pick(item, 'ConsignmentNumber'), trackingNumber));
  }

  private missing(trackingNumber: string, raw: unknown): TrackResult {
    return { trackingNumber, found: false, status: ShipmentStatus.UNKNOWN, rawStatus: 'NOT_FOUND', events: [], raw };
  }

  /**
   * M&P tracking times are month/day/year ("06/12/2025 11:43:24" is 12 Jun 2025 in the same sample).
   * Timestamps without a zone are Pakistan time.
   */
  private when(value: unknown): Date | undefined {
    if (typeof value !== 'string' || !value.trim()) return undefined;
    const s = value.trim();
    const mdy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
    if (mdy) {
      const month = Number(mdy[1]);
      const day = Number(mdy[2]);
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        return new Date(Date.UTC(Number(mdy[3]), month - 1, day, Number(mdy[4] ?? 0) - 5, Number(mdy[5] ?? 0), Number(mdy[6] ?? 0)));
      }
    }
    const named = s.match(/^(\d{1,2})\s+([A-Za-z]+)\.?\s+(\d{4})$/);
    const month = named ? ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(named[2].slice(0, 3).toLowerCase()) : -1;
    if (named && month >= 0) return new Date(Date.UTC(Number(named[3]), month, Number(named[1]), -5, 0, 0));
    return parseCourierDate(s);
  }

  private parseDetail(trackingNumber: string, detail: any, raw: unknown): TrackResult {
    const history: any[] = Array.isArray(detail.CNTrackingDetail) ? detail.CNTrackingDetail : [];
    const events: TrackEvent[] = history.flatMap((entry, index) => {
      const statusText = String(pick(entry, 'TrackingStatus') ?? '').trim();
      const narration = String(pick(entry, 'TrackingNarration') ?? '').trim();
      const rawStatus = statusText || narration;
      if (!rawStatus) return [];
      const code = statusText ? statusText.toUpperCase().replace(/\s+/g, ' ').trim() : undefined;
      return [{
        status: mapStatus(Courier.MNP, rawStatus, code).status,
        rawStatus,
        occurredAt: this.when(pick(entry, 'TransactionTime')) ?? new Date(index),
        location: pick(entry, 'Location'),
        note: narration && narration !== rawStatus ? narration : undefined,
      }];
    });
    const current = resolveCurrent(events);
    const delivered = events.filter((event) => event.status === ShipmentStatus.DELIVERED).sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime()).pop();
    const status = current?.status ?? ShipmentStatus.UNKNOWN;
    return {
      trackingNumber,
      found: true,
      status,
      rawStatus: current?.rawStatus || String(pick(detail, 'ServiceType') ?? ''),
      events,
      deliveredAt: status === ShipmentStatus.DELIVERED ? delivered?.occurredAt : undefined,
      payment: this.paymentOf(detail),
      raw,
    };
  }
}
