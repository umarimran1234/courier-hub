import { Courier, ShipmentStatus } from '@prisma/client';
import type { LabelData } from './label';

export { Courier, ShipmentStatus };

export const TERMINAL_STATUSES: ShipmentStatus[] = [
  ShipmentStatus.DELIVERED,
  ShipmentStatus.RETURNED,
  ShipmentStatus.CANCELLED,
  ShipmentStatus.LOST_OR_DAMAGED,
];

export interface AccountContext {
  id: string;
  courier: Courier;
  sandbox: boolean;
  credentials: Record<string, any>;
}

export interface BookingInput {
  orderRef: string;
  consignee: {
    name: string;
    phone: string;
    phone2?: string;
    email?: string;
    address: string;
    city: string;
    postalCode?: string;
    state?: string;
    /** ISO 3166 two-letter code. */
    country?: string;
  };
  /** Value of the goods, for prepaid parcels where codAmount is 0. */
  declaredValue?: number;
  /** Cash to collect. 0 for prepaid. */
  codAmount: number;
  weightKg: number;
  pieces: number;
  itemsDescription?: string;
  remarks?: string;
  fragile?: boolean;
  orderType?: 'NORMAL' | 'REVERSE' | 'REPLACEMENT';
  /** PostEx: pickup address code. M&P: location id, when the account has more than one. */
  pickupAddressCode?: string;
  /** TCS: service code. Leopards: shipment_type. InstaWorld: courier name. M&P: Overnight or Second Day. */
  serviceCode?: string;
  /** The caller knowingly wants a second parcel for the same orderRef (matters for couriers that de-duplicate retries). */
  allowDuplicate?: boolean;
  /**
   * Every adapter that books calls this immediately before it sends the booking. A failure before it means no
   * parcel was made; a failure after it may not, unless the courier clearly refused.
   */
  onSubmit?: () => void;
}

/** What one parcel of a bulk booking came to. `sent` is false when the request certainly never reached the courier. */
export type BulkBookingOutcome = { ok: true; result: BookingResult } | { ok: false; error: Error; sent: boolean };

export interface BookingResult {
  trackingNumber: string;
  labelUrl?: string;
  /** Stored on the shipment and handed back to `cancel`. */
  meta?: Record<string, string>;
  raw: unknown;
}

/** What was booked, kept for the label. */
export interface ParcelDetails {
  address: string;
  pieces: number;
  weightKg: number;
  serviceCode?: string;
  itemsDescription?: string;
  remarks?: string;
  fragile?: boolean;
}

export interface StoredParcel {
  trackingNumber: string;
  orderRef?: string | null;
  codAmount?: number | null;
  consigneeName?: string | null;
  consigneePhone?: string | null;
  city?: string | null;
  createdAt: Date;
  parcel?: ParcelDetails | null;
  meta?: Record<string, string> | null;
}

export interface CancelOptions {
  /** What `book` returned as `meta`. */
  meta?: Record<string, string>;
  pickupAddressCode?: string;
}

export interface TrackEvent {
  status: ShipmentStatus;
  rawStatus: string;
  occurredAt: Date;
  location?: string;
  note?: string;
}

/**
 * What a courier says about the cash for one parcel. A field the courier didn't send stays undefined,
 * and an undefined field never overwrites what is already saved.
 */
export interface PaymentInfo {
  /** True when the courier says it paid this parcel's cash out. */
  paid?: boolean;
  amountPaid?: number;
  paidAt?: Date;
  /** The courier's payout number (M&P PaymentID, PostEx cash payment receipt). */
  reference?: string;
  /** The courier's own charges for this parcel. */
  fees?: number;
  /** The courier's payment fields as sent, kept so the merchant can see exactly what the courier said. */
  detail?: Record<string, unknown>;
}

export interface TrackResult {
  trackingNumber: string;
  found: boolean;
  status: ShipmentStatus;
  rawStatus: string;
  events: TrackEvent[];
  deliveredAt?: Date;
  receiverName?: string;
  /** Payment fields that came with the tracking reply, where the courier sends them. */
  payment?: PaymentInfo;
  raw: unknown;
}

export interface CityInfo {
  id?: string;
  name: string;
  extra?: Record<string, unknown>;
}

export interface Capabilities {
  /** `verified: false` means the endpoint shape is based on partial docs and must be checked against live responses. */
  book: { supported: boolean; verified: boolean };
  track: { supported: boolean; verified: boolean };
  trackBulk: { supported: boolean; verified: boolean };
  cancel: { supported: boolean; verified: boolean };
  label: { supported: boolean; verified: boolean };
  cities: { supported: boolean; verified: boolean };
  webhook: { supported: boolean; verified: boolean };
  paymentStatus: { supported: boolean; verified: boolean };
  statusCatalog: { supported: boolean; verified: boolean };
}

export interface SettlementQuery {
  status?: string;
  /** YYYY-MM-DD */
  from?: string;
  /** YYYY-MM-DD */
  to?: string;
  limit?: number;
  cursor?: string;
  /** M&P: which pickup location's payouts. */
  locationId?: string;
}

/** A parcel the courier holds for one of our order numbers. */
export interface FoundBooking {
  trackingNumber: string;
  codAmount: number;
  consigneePhone: string;
}

export const ADVICE_ACTIONS = ['HOLD', 'RETURN', 'REATTEMPT'] as const;
export const REATTEMPT_OPTIONS = ['SAME_ADDRESS', 'NEW_ADDRESS', 'COLLECT_AT_OFFICE', 'REASON_IS_FAKE'] as const;

export interface ShipperAdviceQuery {
  closed?: boolean;
  /** YYYY-MM-DD */
  from?: string;
  /** YYYY-MM-DD */
  to?: string;
  trackingNumber?: string;
}

/** A failed delivery the courier wants the merchant's instruction on. */
export interface ShipperAdvice {
  trackingNumber: string;
  orderRef?: string;
  ticketNumber?: string;
  ticketDate?: string;
  bookingDate?: string;
  destination?: string;
  reason?: string;
  note?: string;
  callStatus?: string;
  remarks?: string;
  /** M&P's "KPI" field, passed through as sent. */
  kpi?: string;
}

export interface ShipperAdviceReply {
  action: (typeof ADVICE_ACTIONS)[number];
  /** Required with REATTEMPT. */
  reattempt?: (typeof REATTEMPT_OPTIONS)[number];
  address?: string;
  phone?: string;
  remarks?: string;
}

export interface CourierAdapter {
  readonly courier: Courier;
  readonly capabilities: Capabilities;
  /** Names of credential fields this courier needs (for validation + docs). */
  readonly requiredCredentials: string[];

  verifyCredentials(ctx: AccountContext): Promise<void>;
  /** Required fields the courier can tell us, so the merchant needn't type them. */
  readonly filledFromCourier?: string[];
  /** Fill in what the login alone determines. Throws, listing the choices, where the merchant has to pick. */
  completeCredentials?(ctx: AccountContext): Promise<Record<string, any>>;
  /** What a login can choose from, before anything is saved. */
  discoverAccounts?(ctx: AccountContext): Promise<unknown>;
  book(ctx: AccountContext, input: BookingInput): Promise<BookingResult>;
  /** Books several parcels in one call to the courier, where it has such a call. One outcome per input, in order. */
  bookMany?(ctx: AccountContext, inputs: BookingInput[]): Promise<BulkBookingOutcome[]>;
  track(ctx: AccountContext, trackingNumber: string): Promise<TrackResult>;
  trackMany(ctx: AccountContext, trackingNumbers: string[]): Promise<TrackResult[]>;
  /** True when sending the same order again can't make a second parcel (the courier de-duplicates it). */
  readonly retrySafeBooking?: boolean;
  cancel(ctx: AccountContext, trackingNumber: string, options?: CancelOptions): Promise<{ ok: boolean; message?: string; raw: unknown }>;
  getLabel(ctx: AccountContext, trackingNumber: string): Promise<{ contentType: string; data: Buffer } | { url: string }>;
  getCities(ctx: AccountContext): Promise<CityInfo[]>;
  getPaymentStatus?(ctx: AccountContext, trackingNumber: string): Promise<unknown>;
  /**
   * Payment details for many delivered parcels, to be saved. Parcels the courier doesn't know are left out.
   * Parcels stop being tracked once delivered, so this is how money that arrives later is picked up.
   */
  getPayments?(ctx: AccountContext, trackingNumbers: string[]): Promise<{ trackingNumber: string; payment: PaymentInfo }[]>;
  getProofOfDelivery?(ctx: AccountContext, trackingNumber: string): Promise<unknown>;
  /** For couriers without a label API: what to print on the label we draw. */
  labelData?(ctx: AccountContext, parcel: StoredParcel): Promise<LabelData>;
  /** Used to confirm a booking that timed out. */
  findByOrderRef?(ctx: AccountContext, orderRef: string): Promise<FoundBooking[]>;
  listShipperAdvices?(ctx: AccountContext, q: ShipperAdviceQuery): Promise<ShipperAdvice[]>;
  replyShipperAdvice?(ctx: AccountContext, trackingNumber: string, reply: ShipperAdviceReply): Promise<{ ok: boolean; message: string }>;
  /** The courier's own list of status codes/names (where the API exposes one). */
  getStatusCatalog?(ctx: AccountContext): Promise<unknown>;
  /** Who the credentials belong to and what they may do (InstaWorld: brand, key scopes, pickup locations, couriers). */
  getAccountInfo?(ctx: AccountContext): Promise<unknown>;
  /** COD settlements / invoices (InstaWorld). Cursor paginated; returns the courier's `{ data, meta }`. */
  listSettlements?(ctx: AccountContext, q: SettlementQuery): Promise<unknown>;
  listSettlementShipments?(ctx: AccountContext, invoiceNumber: string, q: SettlementQuery): Promise<unknown>;
  /** Parse a push/webhook payload. Return null if it does not contain a tracking update. */
  parseWebhook?(payload: any): { trackingNumber: string; rawStatus: string; occurredAt?: Date; note?: string; receiverName?: string } | null;
  /** For couriers that expect their own status code and body in answer to a push. */
  webhookReply?(outcome: 'accepted' | 'unauthorized' | 'invalid', errors: string[]): { status: number; body: unknown };
  /** For couriers that make the loadsheet themselves. `createLoadsheet` is never retried. */
  createLoadsheet?(ctx: AccountContext, input: { trackingNumbers: string[]; riderName: string; riderCode: string }): Promise<{ id: string }>;
  downloadLoadsheet?(ctx: AccountContext, id: string): Promise<{ contentType: string; data: Buffer }>;
}
