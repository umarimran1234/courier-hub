import { Courier, ShipmentStatus } from '@prisma/client';

/**
 * Maps a courier's raw status text/code to our normalized ShipmentStatus.
 *
 * PostEx and Leopards do not publish a complete status list, so mapping is rule based
 * (ordered regex rules, first match wins) instead of an exact lookup. Unknown strings
 * return UNKNOWN and are recorded in the UnmappedStatus table so you can extend the rules.
 *
 * Order matters: returns/cancel/failure are checked before "delivered", and
 * "out for delivery" before "delivered".
 */

// Exact code overrides (documented codes only).
const CODE_OVERRIDES: Partial<Record<Courier, Record<string, ShipmentStatus>>> = {
  TCS: {
    OK: ShipmentStatus.DELIVERED, // deliveryinfo.code "OK" = Delivered (TCS guide)
    SC: ShipmentStatus.ON_HOLD, // "Awaiting Receiver Collection"
    RO: ShipmentStatus.RETURNED, // "Return To Origin"
    DBC: ShipmentStatus.IN_TRANSIT, // delay codes: still moving
    DFC: ShipmentStatus.IN_TRANSIT,
    DAE: ShipmentStatus.IN_TRANSIT,
    DFM: ShipmentStatus.IN_TRANSIT,
  },
  // PostEx guide v4.1.9 §3.8.3 history codes. 0013 is "Attempt Made: <reason>": the reason is free text, so it must not
  // decide the status (a reason saying "cancelled" or "return" would otherwise close the parcel). The "Returned" codes
  // are left to the text, which gives the same answer.
  POSTEX: {
    '0001': ShipmentStatus.CREATED,
    '0003': ShipmentStatus.IN_TRANSIT,
    '0004': ShipmentStatus.IN_TRANSIT,
    '0005': ShipmentStatus.DELIVERED,
    '0008': ShipmentStatus.ON_HOLD,
    '0013': ShipmentStatus.DELIVERY_ATTEMPT_FAILED,
  },
  // FedEx Track API derivedStatusCode / eventType codes.
  FEDEX: {
    OC: ShipmentStatus.CREATED,
    IN: ShipmentStatus.CREATED,
    PU: ShipmentStatus.PICKED_UP,
    IT: ShipmentStatus.IN_TRANSIT,
    AR: ShipmentStatus.IN_TRANSIT,
    DP: ShipmentStatus.IN_TRANSIT,
    OD: ShipmentStatus.OUT_FOR_DELIVERY,
    DL: ShipmentStatus.DELIVERED,
    DE: ShipmentStatus.DELIVERY_ATTEMPT_FAILED,
    HL: ShipmentStatus.ON_HOLD,
    SE: ShipmentStatus.ON_HOLD,
    CA: ShipmentStatus.CANCELLED,
    RS: ShipmentStatus.RETURN_IN_PROGRESS,
  },
  // InstaWorld Merchant API v2 "PublicStatusCode": a frozen vocabulary (additive only), so exact codes are used.
  // A code added later falls through to the text rules on its label.
  INSTAWORLD: {
    BOOKING_IN_PROCESS: ShipmentStatus.CREATED,
    BOOKED: ShipmentStatus.CREATED,
    PICKED_UP: ShipmentStatus.PICKED_UP,
    IN_TRANSIT: ShipmentStatus.IN_TRANSIT,
    OUT_FOR_DELIVERY: ShipmentStatus.OUT_FOR_DELIVERY,
    DELIVERY_ATTEMPT_FAILED: ShipmentStatus.DELIVERY_ATTEMPT_FAILED,
    ACTION_REQUIRED: ShipmentStatus.ON_HOLD,
    ON_HOLD: ShipmentStatus.ON_HOLD,
    DELIVERED: ShipmentStatus.DELIVERED,
    RTO_INITIATED: ShipmentStatus.RETURN_IN_PROGRESS,
    RTO_IN_TRANSIT: ShipmentStatus.RETURN_IN_PROGRESS,
    RTO_RECEIVED_AT_HUB: ShipmentStatus.RETURN_IN_PROGRESS, // back at the courier's hub, not yet with the shipper
    RTO_RETURNED_TO_SHIPPER: ShipmentStatus.RETURNED,
    CANCELLED: ShipmentStatus.CANCELLED,
    CLAIM_IN_PROCESS: ShipmentStatus.ON_HOLD, // lost/damaged claim under review: not final yet
    CLAIM_APPROVED: ShipmentStatus.LOST_OR_DAMAGED,
    CLAIM_REJECTED: ShipmentStatus.UNKNOWN, // says nothing about where the parcel is; keeps the earlier status
  },
  // M&P COD API manual: the tracking texts it actually shows. Anything else falls through to the rules.
  MNP: {
    BOOKED: ShipmentStatus.CREATED,
    BOOKING: ShipmentStatus.CREATED, // the M&P manual's tracking page shows "BOOKING"
    DELIVERED: ShipmentStatus.DELIVERED,
    'D-DELIVERED': ShipmentStatus.DELIVERED,
    UNDELIVERED: ShipmentStatus.DELIVERY_ATTEMPT_FAILED,
    'RS-RETURN TO SHIPPER': ShipmentStatus.RETURNED,
    VOID: ShipmentStatus.CANCELLED,
    VOIDED: ShipmentStatus.CANCELLED, // the M&P manual's shipment list says "voided"
    'CN MARKED VOID': ShipmentStatus.CANCELLED,
  },
  // DHL Shipment Tracking (Unified) API statusCode values.
  DHL: {
    'PRE-TRANSIT': ShipmentStatus.CREATED,
    TRANSIT: ShipmentStatus.IN_TRANSIT,
    DELIVERED: ShipmentStatus.DELIVERED,
    FAILURE: ShipmentStatus.DELIVERY_ATTEMPT_FAILED,
  },
};

/**
 * Exact wording overrides, for texts the rules below would get wrong or miss. Keys are the text upper-cased with
 * single spaces and " - " separators.
 */
const TEXT_OVERRIDES: Partial<Record<Courier, Record<string, ShipmentStatus>>> = {
  // Trax (Sonic) tracking texts, from its API document.
  TRAX: {
    'SHIPMENT - ARRIVAL SERVICE CENTER': ShipmentStatus.PICKED_UP, // first scan after pickup, before "Arrived at Origin"
    'REPLACEMENT - EXCHANGED': ShipmentStatus.DELIVERED,
    // Appendix J: the shipper asked to stop the parcel and send it on again. It waits on that, so it needs a look.
    'INTERCEPT - REBOOK': ShipmentStatus.ON_HOLD,
    'SHIPMENT - INTERCEPT - REBOOK': ShipmentStatus.ON_HOLD,
  },
  // PostEx guide v4.1.9, history codes 3.8.3. The first entry (0001) means the parcel is still with the merchant, so it
  // is not in transit yet, and the guide spells "on route" as "Package on Root".
  POSTEX: {
    "AT MERCHANT'S WAREHOUSE": ShipmentStatus.CREATED,
    'AT MERCHANT\u2019S WAREHOUSE': ShipmentStatus.CREATED,
    'AT MERCHANT WAREHOUSE': ShipmentStatus.CREATED,
    'PACKAGE ON ROOT': ShipmentStatus.IN_TRANSIT,
    'PACKAGE ON ROUTE': ShipmentStatus.IN_TRANSIT,
  },
  // Leopards Push API 1.0, "Shipment Journey": every status by name and by short code.
  LEOPARDS: {
    'CONSIGNMENT BOOKED': ShipmentStatus.PICKED_UP, // "Shipment Scanned In LCS Facility"
    RC: ShipmentStatus.PICKED_UP,
    'SHIPMENT PICKED': ShipmentStatus.PICKED_UP,
    SP: ShipmentStatus.PICKED_UP,
    'ASSIGNED TO COURIER': ShipmentStatus.OUT_FOR_DELIVERY,
    // The tracking API's booked_packet_status spells it without the "-ed".
    'ASSIGN TO COURIER': ShipmentStatus.OUT_FOR_DELIVERY,
    AC: ShipmentStatus.OUT_FOR_DELIVERY,
    // The merchant handed the parcel in at a Leopards counter: it is with the courier now.
    'DROP OFF AT EXPRESS CENTER': ShipmentStatus.PICKED_UP,
    DELIVERED: ShipmentStatus.DELIVERED,
    DV: ShipmentStatus.DELIVERED,
    'FIRST ATTEMPT IN FORWARD LEG': ShipmentStatus.DELIVERY_ATTEMPT_FAILED,
    PN1: ShipmentStatus.DELIVERY_ATTEMPT_FAILED,
    'SECOND ATTEMPT IN FORWARD LEG': ShipmentStatus.DELIVERY_ATTEMPT_FAILED,
    PN2: ShipmentStatus.DELIVERY_ATTEMPT_FAILED,
    'ARRIVED AT STATION': ShipmentStatus.IN_TRANSIT,
    AR: ShipmentStatus.IN_TRANSIT,
    DISPATCHED: ShipmentStatus.IN_TRANSIT,
    DP: ShipmentStatus.IN_TRANSIT,
    'READY FOR RETURN': ShipmentStatus.RETURN_IN_PROGRESS,
    NR: ShipmentStatus.RETURN_IN_PROGRESS,
    'BEING RETURN': ShipmentStatus.RETURN_IN_PROGRESS,
    RO: ShipmentStatus.RETURN_IN_PROGRESS,
    'FIRST ATTEMPT IN REVERSE LEG': ShipmentStatus.RETURN_IN_PROGRESS,
    RN1: ShipmentStatus.RETURN_IN_PROGRESS,
    'SECOND ATTEMPT IN REVERSE LEG': ShipmentStatus.RETURN_IN_PROGRESS,
    RN2: ShipmentStatus.RETURN_IN_PROGRESS,
    'RETURNED TO WAREHOUSE': ShipmentStatus.RETURNED,
    RW: ShipmentStatus.RETURNED,
    'RETURNED TO SHIPPER': ShipmentStatus.RETURNED,
    RS: ShipmentStatus.RETURNED,
    // Not a delivery to the customer. Their exact meaning is not documented, so nothing final is claimed.
    'DELIVERED TO WAREHOUSE': ShipmentStatus.RETURN_IN_PROGRESS,
    DW: ShipmentStatus.RETURN_IN_PROGRESS,
    'DELIVERED TO VENDOR': ShipmentStatus.RETURN_IN_PROGRESS,
    DR: ShipmentStatus.RETURN_IN_PROGRESS,
  },
};

const normText = (t: string) => t.toUpperCase().replace(/\s+/g, ' ').replace(/\s*-\s*/g, ' - ').trim();

interface Rule {
  re: RegExp;
  status: ShipmentStatus;
}

const RULES: Rule[] = [
  { re: /cancel/i, status: ShipmentStatus.CANCELLED },
  { re: /\blost\b|damag|missing|misplac|stolen|destroyed/i, status: ShipmentStatus.LOST_OR_DAMAGED },

  // Returns. "returned"/"return to origin"/"delivered to shipper" = finished; any other return wording = in progress.
  {
    re: /\breturned\b|return(ed)? to (origin|shipper|merchant|sender)|\brto\b.*(deliver|complete|received)|delivered to (shipper|merchant|sender)|received (by|at) (shipper|merchant)|shipper received/i,
    status: ShipmentStatus.RETURNED,
  },
  { re: /\breturn|\brto\b|out for return|reverse/i, status: ShipmentStatus.RETURN_IN_PROGRESS },

  // Failed / unsuccessful delivery attempts.
  {
    re: /un-?delivered|not delivered|unable to (be )?deliver|(could|can)(\s*not|n't)( be)? deliver|undelivery|delivery (was )?(not (completed|done|made)|incomplete)|delivery (un)?successful|unsuccessful|attempt(ed)?|refus|no response|not available|not answer|incorrect address|wrong address|address (not|issue)|consignee (not|refus|unavail)|customer (not|refus|unavail)|non[- ]?service area|out of (service|coverage) area|closed|reschedul|re-?attempt|failed/i,
    status: ShipmentStatus.DELIVERY_ATTEMPT_FAILED,
  },

  // Holds / reviews / waiting for the customer.
  { re: /held (by|at|in|for) (customs|clearance)|customs (hold|delay|issue|inspection)|clearance (delay|pending|required|issue)|\bheld\b/i, status: ShipmentStatus.ON_HOLD },
  {
    re: /on hold|\bhold\b|awaiting (receiver|customer|consignee|collection)|self[- ]?collect|ready (for|to) (collect|be collected)|available for (pickup|collection)|under (review|verification)|verification|pending (verification|approval|confirmation)|delivery under review|shipper advice|disputed/i,
    status: ShipmentStatus.ON_HOLD,
  },

  { re: /out for delivery|\bofd\b|with (the )?(courier|rider)|rider assigned|assign(ed)? to (rider|courier)|dispatched for delivery|on (the )?way to (consignee|customer)|out-for-delivery/i, status: ShipmentStatus.OUT_FOR_DELIVERY },

  { re: /\bdelivered\b|shipment delivered|successfully delivered|delivery completed/i, status: ShipmentStatus.DELIVERED },

  // Not yet with the courier.
  {
    re: /unbooked|un-booked|booked|booking|created|order placed|info(rmation)? received|data received|manifest(ed)? (created|generated)|pickup (request|scheduled|pending|not)|awaiting pick|pending pick|shipment (booked|created|registered)|shipper (booking|data)|not yet picked/i,
    status: ShipmentStatus.CREATED,
  },

  { re: /picked( up)?|pick-?up (done|completed|successful)|collected from (shipper|merchant)|received from (shipper|merchant)|shipment (picked|collected)/i, status: ShipmentStatus.PICKED_UP },

  {
    re: /transit|customs|clearance|cleared|arrived|departed|dispatch|en-?route|warehouse|ware house|facility|\bhub\b|received at|reached|forwarded|sorted|sorting|bagged|bagging|loaded|in station|origin|destination|station|route|connected|gateway|network/i,
    status: ShipmentStatus.IN_TRANSIT,
  },
];

/**
 * A final status (delivered, returned, cancelled, lost) can't be taken back, so wording that only talks
 * about one ("will be returned", "could not be delivered", "cancellation requested", "number missing") must
 * not produce it. Each entry says what such wording really means; null means "no change of status", which
 * is reported as unmatched so the history decides and the text shows up in the unmapped list.
 */
const NOT_FINAL: Partial<Record<ShipmentStatus, Array<{ re: RegExp; means: ShipmentStatus | null }>>> = {
  [ShipmentStatus.DELIVERED]: [
    {
      re: /(could|can|did|was|has|have)(\s*not|n't)( been| be)? deliver|\bcannot( be)? deliver|unable to (be )?deliver|\bnot (yet )?(been )?deliver|delivery (was )?(not (completed|done|made)|incomplete|pending)|\bfail(ed)? to deliver/i,
      means: ShipmentStatus.DELIVERY_ATTEMPT_FAILED,
    },
    {
      re: /(will|would|shall|to) be delivered|(expected|estimated|scheduled|due|planned) (to be |for )?deliver|delivery (is )?(expected|estimated|scheduled|planned)|to be delivered/i,
      means: ShipmentStatus.IN_TRANSIT,
    },
  ],
  [ShipmentStatus.RETURNED]: [
    // A warning to the customer, not a return: the parcel is waiting to be collected.
    { re: /(will|would|shall) be returned( to \w+)? if/i, means: ShipmentStatus.ON_HOLD },
    {
      re: /(will|would|shall|to) be returned|\bnot (yet )?(been )?returned|return(ed)?( to (origin|shipper|merchant|sender))?( is| has been)? (requested|request|initiated|pending|approved|scheduled|marked|in (progress|transit|process))|(request(ed)?|pending|initiated|ready|marked) (for |to )(be )?return|out for return|being returned/i,
      means: ShipmentStatus.RETURN_IN_PROGRESS,
    },
  ],
  [ShipmentStatus.CANCELLED]: [
    // The attempt was called off, and the courier will try again.
    { re: /re-?attempt|re-?schedul/i, means: ShipmentStatus.DELIVERY_ATTEMPT_FAILED },
    {
      re: /cancel(lation)? (is )?(requested|request|pending|initiated)|(request(ed)?|pending) (for |to )cancel|(will|would|shall|to) be cancell?ed|\bnot (yet )?(been )?cancell?ed/i,
      means: null,
    },
  ],
  [ShipmentStatus.LOST_OR_DAMAGED]: [
    // Something about the delivery details is missing, not the parcel.
    {
      re: /(address|number|phone|contact|detail|information|info|landmark|document|cnic|name|house|street)s?( is| are)? (missing|incomplete)|missing (address|number|phone|contact|detail|information|info|landmark|document|cnic)/i,
      means: ShipmentStatus.DELIVERY_ATTEMPT_FAILED,
    },
  ],
};

/** Courier wording whose start fixes the status whatever follows it. */
const HEAD_RULES: Partial<Record<Courier, Rule[]>> = {
  // PostEx 0013 "Attempt Made: <reason>", for when the code isn't sent.
  POSTEX: [{ re: /^\s*attempt(ed)? made\b/i, status: ShipmentStatus.DELIVERY_ATTEMPT_FAILED }],
};

/** Courier wording tried only when nothing else matched. */
const FALLBACK_RULES: Partial<Record<Courier, Rule[]>> = {
  // Return reasons shown in M&P's customer portal.
  MNP: [{ re: /incomplete address|non[- ]service area|unable to locate|no such consignee|consignee shifted/i, status: ShipmentStatus.DELIVERY_ATTEMPT_FAILED }],
};

export interface MapResult {
  status: ShipmentStatus;
  matched: boolean;
}

export function mapStatus(courier: Courier, raw: string | undefined | null, code?: string | null): MapResult {
  const text = (raw ?? '').toString().trim();
  const c = (code ?? '').toString().trim().toUpperCase();

  if (c && CODE_OVERRIDES[courier]?.[c]) {
    return { status: CODE_OVERRIDES[courier]![c], matched: true };
  }
  if (!text) return { status: ShipmentStatus.UNKNOWN, matched: false };
  const overrides = TEXT_OVERRIDES[courier];
  // Leopards' list writes some names with a remark, e.g. "Delivered to Vendor (Terminal Status)".
  const exact = overrides?.[normText(text)] ?? overrides?.[normText(text.replace(/\([^)]*\)/g, ' '))];
  if (exact) return { status: exact, matched: true };
  // A courier's wording with a free-text tail, decided by its fixed head before the tail can mislead the rules.
  const head = HEAD_RULES[courier]?.find((rule) => rule.re.test(text));
  if (head) return { status: head.status, matched: true };

  for (const rule of RULES) {
    if (!rule.re.test(text)) continue;
    const instead = NOT_FINAL[rule.status]?.find((entry) => entry.re.test(text));
    if (!instead) return { status: rule.status, matched: true };
    return instead.means ? { status: instead.means, matched: true } : { status: ShipmentStatus.UNKNOWN, matched: false };
  }
  const fallback = FALLBACK_RULES[courier]?.find((rule) => rule.re.test(text));
  if (fallback) return { status: fallback.status, matched: true };
  return { status: ShipmentStatus.UNKNOWN, matched: false };
}

const TERMINAL = new Set<ShipmentStatus>([
  ShipmentStatus.DELIVERED,
  ShipmentStatus.RETURNED,
  ShipmentStatus.CANCELLED,
  ShipmentStatus.LOST_OR_DAMAGED,
]);

/**
 * Decide the "current" event from a history list.
 * A terminal event (delivered / returned / cancelled / lost) wins over non-terminal ones, because courier
 * timestamps are sometimes unparsable or listed newest-first; otherwise the chronologically latest event wins.
 * UNKNOWN events are ignored if any classified event exists.
 */
export function resolveCurrent<T extends { status: ShipmentStatus; occurredAt: Date }>(events: T[]): T | undefined {
  if (!events.length) return undefined;
  const byTime = (a: T, b: T) => a.occurredAt.getTime() - b.occurredAt.getTime();
  const terminal = events.filter((e) => TERMINAL.has(e.status)).sort(byTime);
  if (terminal.length) return terminal[terminal.length - 1];
  const known = events.filter((e) => e.status !== ShipmentStatus.UNKNOWN);
  const pool = known.length ? known : events;
  return [...pool].sort(byTime)[pool.length - 1];
}
