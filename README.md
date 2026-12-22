# courier-hub

One NestJS backend that talks to **PostEx, Leopards, TCS, M&P** (full: tracking, booking, cancel) and **FedEx, DHL, Aramex** (tracking only) so your app only ever calls *this* API:
book a parcel, get its status by tracking number, cancel, fetch the label, and receive status-change webhooks —
with one request format and one set of status values, whichever courier is behind it.

```
Your app / Shopify app ──►  courier-hub (/v1/...)  ──►  PostEx | Leopards | TCS | M&P adapters
                              Postgres (shipments, events)   BullMQ + Redis (sync, webhooks)
```

## Quick start

```bash
cp .env.example .env            # set ADMIN_KEY and ENCRYPTION_KEY (openssl rand -hex 32)
docker compose up --build       # api on :3000, migrations run automatically
```

Local dev: `npm i && npx prisma migrate dev && npm run start:dev` (needs Postgres + Redis, see `.env.example`).

```bash
# 1. create a tenant (one per store/merchant) -> returns apiKey ONCE
curl -X POST :3000/v1/admin/tenants -H 'x-admin-key: $ADMIN_KEY' -H 'content-type: application/json' \
     -d '{"name":"My Store","webhookUrl":"https://myapp.com/hooks/courier"}'

# 2. connect a courier account (credentials are verified live, then stored AES-256-GCM encrypted)
curl -X POST :3000/v1/accounts -H 'x-api-key: chk_...' -H 'content-type: application/json' \
     -d '{"courier":"POSTEX","credentials":{"token":"<postex api token>","pickupAddressCode":"001"}}'

# 3. book (same payload for every courier)
curl -X POST :3000/v1/shipments -H 'x-api-key: chk_...' -H 'content-type: application/json' -d '{
  "courier":"POSTEX","orderRef":"#1001","codAmount":2500,"weightKg":1,"pieces":1,
  "consignee":{"name":"Ali Khan","phone":"03001234567","address":"House 1, Street 2","city":"Lahore"}}'

# 4. status by courier + tracking number
curl :3000/v1/shipments/track/postex/CX-1234 -H 'x-api-key: chk_...'
```

## Merchant model (each merchant is isolated)

One **tenant = one merchant**. Your app creates a tenant per merchant (`POST /v1/admin/tenants`, `x-admin-key`) and stores the
returned `apiKey` against that merchant. The merchant then connects **their own** courier account (client id/secret, token,
username/password: see the table below) through your app, which calls `POST /v1/accounts` with that merchant's key.

- Credentials are AES-256-GCM encrypted at rest, verified live against the courier on connect, and never returned by the API.
- Accounts, shipments, events, webhooks and cache entries are all scoped to the merchant. Merchant B can never read, use or delete merchant A's data.
- Tracking uses only the calling merchant's own account. If they haven't connected that courier you get `404 No active <COURIER> account connected`.

```bash
# merchant connects their courier (your app calls this with the merchant's key)
curl -X POST :3000/v1/accounts -H 'x-api-key: chk_MERCHANT' -H 'content-type: application/json' \
     -d '{"courier":"TCS","credentials":{"clientId":"...","clientSecret":"...","username":"...","password":"...",
          "accountNo":"...","costCenterCode":"...","shipperName":"...","shipperAddress":"...","shipperCity":"Lahore","shipperMobile":"03001234567"}}'

# status of any tracking number via that merchant's account (nothing stored)
curl :3000/v1/track/tcs/779412326902  -H 'x-api-key: chk_MERCHANT'
curl :3000/v1/track                   -H 'x-api-key: chk_MERCHANT'     # which couriers this merchant connected
curl -X POST :3000/v1/track/bulk -H 'x-api-key: chk_MERCHANT' -H 'content-type: application/json' \
     -d '{"items":[{"courier":"leopards","trackingNumber":"LE1234567890"},{"courier":"tcs","trackingNumber":"779412326902"}]}'
```

`/v1/track/*` results are cached per merchant+account (`TRACK_CACHE_SECONDS`, final states for 1h). For stored shipments with
background sync and webhooks use `/v1/shipments` (below).

## Credentials per courier (what each merchant provides)

| Courier | `credentials` fields |
|---|---|
| POSTEX | `token`, optional `pickupAddressCode`, `storeAddressCode` |
| LEOPARDS | `apiKey`, `apiPassword`, optional `originCityId`, `shipperName/Email/Phone/Address` (default `self` = account profile), `shipmentType`, `fallbackEmail`; `"sandbox": true` uses the staging host |
| TCS | `clientId`, `clientSecret` (bearer token, needed for every call), `username`, `password`, `accountNo`, `costCenterCode`, `shipperName`, `shipperAddress`, `shipperCity`, `shipperMobile`; optional `serviceCode` (default `O`); `"sandbox": true` uses `devconnect.tcscourier.com` |

#### Leopards

The merchant creates the API key and password in the Leopards portal (API Management). Optional on the account: `shipperId` (Leopards' number for the shipper). `"sandbox": true` uses the test server.

- **Try a login:** put `LEOPARDS_API_KEY` and `LEOPARDS_API_PASSWORD` in `.env`, then `npm run leopards:check`. It only reads, unless you add `-- --book`.
- **Push updates:** give Leopards `POST https://<host>/v1/webhooks/leopards/<webhookToken>` (the token is on the account). Replies follow their Push API 1.0: `202`, `401`, `400`.
- **Statuses:** all 16 are mapped by name and short code. "Delivered to Warehouse" and "Delivered to Vendor" are **not** treated as delivered to the customer; they show as `RETURN_IN_PROGRESS` until Leopards explains them.
- **Loadsheet:** made and printed by Leopards (`riderName` and `riderCode` are required) and can't be deleted. If the reply is lost you get `409 LOADSHEET_UNCONFIRMED`: check the portal, then `POST /v1/loadsheets/:id/resolve` with `{"loadsheetNumber":"..."}` or `{"notCreated":true}`.
- **Failed deliveries:** `REATTEMPT` or `RETURN` with `remarks`. There is no hold and no new-address field.
- **Money:** payment status includes the charges; `/settlements` lists payouts. These calls carry the login in the URL because Leopards accepts nothing else.
- Plan and test run: [docs/leopards-plan.md](docs/leopards-plan.md).

### M&P (Pakistan: book, track, cancel, cities, COD payment)

| Courier | `credentials` fields | Where the merchant gets them |
|---|---|---|
| MNP | `username`, `password` (`accountNo`, sub-account and location are filled in when the login has only one; see [connecting M&P](#connecting-mp)); optional `locationId` (pickup location; required when the login has more than one), `subAccountId` (required when there is more than one), `returnLocation` (defaults to the pickup location), `insertType` (default `19`, the value in M&P's manual), `service` (`Overnight` default, or `Second Day`) | Issued by M&P with the COD API account. `GET /v1/couriers/mnp/account-info` lists account numbers, locations and sub-accounts |

Built from M&P's COD API manual, version 2025022404. There is no sandbox host. The password is only sent to `mnpcourier.com`.

- **Booking** looks up the delivery city (`Get_Cities_All`) and sends M&P's own spelling. The phone must be `03XXXXXXXXX`. Pieces max 99, COD max 99999, order reference max 50 characters. `serviceCode` overrides the account service (`Overnight` or `Second Day`). The consignee email is sent even when the order has none, because M&P rejects a missing field. `pickupAddressCode` overrides `locationId` for that one parcel. Cancel voids from the location the parcel was booked from; `POST /v1/shipments/:id/cancel` also accepts `pickupAddressCode` to override it.
- **Cancel** is Void Consignment.
- **Tracking** uses the authenticated bulk API (100 numbers per call, the manual allows 200), so a merchant only sees consignments on their own account.
- **Payment status** is the consignment's payment and invoice fields, plus proof of delivery when M&P has one.
- **Labels are drawn by us** (M&P's manual has no label request, and no webhooks): 4x6 inch HTML pages with a Code 39 barcode, to print from the browser. Test one with the M&P rider before relying on it. `shipperName`, `shipperPhone` and `shipperAddress` on the account override what M&P lists. Parcels booked before this, or outside this platform, have no label here.
- The statuses the manual shows (`Booked`, `DELIVERED`, `D-DELIVERED`, `UNDELIVERED`, `RS-Return to Shipper`) are mapped; any other text uses the shared rules and is logged if it does not match.
- Not run against a live account yet (`verified=false`).

#### Connecting M&P

```bash
# 1. what can this login use? (nothing is stored)
curl -X POST :3000/v1/accounts/discover -H 'x-api-key: chk_...' -H 'content-type: application/json' \
     -d '{"courier":"MNP","credentials":{"username":"...","password":"..."}}'
# 2. connect with the choices. With one account, sub-account and location, username and password are enough.
curl -X POST :3000/v1/accounts -H 'x-api-key: chk_...' -H 'content-type: application/json' \
     -d '{"courier":"MNP","credentials":{"username":"...","password":"...","accountNo":"...","subAccountId":"...","locationId":"..."}}'
```

These are the **API** username and password M&P issues (their Shopify app asks for the same ones).

### InstaWorld (Pakistan, multi-courier aggregator: book, track, cancel, label, settlements)

| Courier | `credentials` fields | Where the merchant gets them |
|---|---|---|
| INSTAWORLD | `apiKey` (starts with `iw_`); optional `locationId` (default pickup location), `courier` (pin one of InstaWorld's couriers; leave out for automatic selection), `openParcelFeature` (`true` = consignee may open the parcel) | InstaWorld portal > **API Access** (a v2 key; the old per-location key does not work). The key is shown once |

InstaWorld books the parcel with one of its own couriers and reports one status list, which is mapped exactly.
Built from InstaWorld's official OpenAPI file (`https://one-be.instaworld.pk/merchant-api/v2/openapi.yaml`); the host is fixed, so the key is only ever sent to InstaWorld.

- **Booking** sends the pickup location from `pickupAddressCode` (or the account's `locationId`; a key with one location needs neither), `serviceCode` = courier name (optional), COD > 0 as `cod`, otherwise `paid`.
  Reverse and replacement orders are refused (the API books forward shipments only). The order number is sent as the `Idempotency-Key`, so a retry after a timeout cannot book twice; `allowDuplicate: true` uses a fresh key.
- **Tracking** is one read per parcel, with a limit of 60 per minute per key (InstaWorld's rule). Large background syncs can hit it and fail with a "rate limit" error until the next run.
- **Cancel** works only while the parcel is still `BOOKED`; **label** is InstaWorld's AWB PDF; **payment status** is the parcel's settlement block.
- `GET /v1/couriers/instaworld/account-info` shows the brand, key scopes, pickup location ids and the couriers InstaWorld can use.
- `GET /v1/couriers/instaworld/settlements` (filters `status`, `from`, `to`, `limit`, `cursor`) and `/settlements/:invoiceNumber/shipments` give the COD reconciliation (the key needs the `settlements:read` scope).
- No push webhooks exist in v2. Status stays fresh through the hub's polling.
- Checked against the live server: the error format and key rejection. Booking, tracking and the other calls follow the spec but have **not** been run with a real key (`capabilities.*.verified=false`).

### Trax / Sonic (Pakistan: book, track, cancel, airway bill, payments, push updates)

| Courier | `credentials` fields | Where the merchant gets them |
|---|---|---|
| TRAX | `apiKey`; optional `pickupAddressId`, `fallbackEmail` (Trax requires a consignee email: needed to book when the order has none), `shippingModeId` (1 Rush default, 2 Saver Plus, 3 Swift, 4 Same Day), `productTypeId` (24 Other default), `chargesModeId` (4 Reimbursement default, 3 Invoicing), `deliveryTypeId` (1 doorstep, 2 hub to hub), `informationDisplay`, `openShipment`; `"sandbox": true` uses `app.sonic.pk` | Sonic portal > Profile > **API Key** |

Built from Trax's "API Documentation-SONIC" v2.0. Trax answers HTTP 200 with `status: 0` on success and `status: 1` plus a `message` on refusal.

- **Booking** looks up the ids Trax needs: the destination city id from the city name (exact name only, and the city must take the chosen shipping mode), and the pickup address (the account's `pickupAddressId`, else the default or only one). Regular shipments only, 1 to 10 pieces. COD > 0 is sent as COD, otherwise prepaid. A prepaid parcel also needs `declaredValue` (Trax `parcel_value`); Trax refuses COD 0 without it.
- **Tracking** uses general tracking (`type=1`), so weight and payment entries don't appear as parcel steps. **Label** is the airway bill PDF. **Payment status** combines the parcel's payments and charges.
- **Push updates**: in the Sonic portal, Settings > Shipment Status Subscription, enter `POST https://<host>/v1/webhooks/trax/<webhookToken>` (the token is on the account).
- `GET /v1/couriers/trax/account-info` lists the pickup addresses with their ids.
- Checked against the live server: hosts, auth header and error format. Booking and tracking follow the document but have **not** been run with a real key (`verified=false`).

### International couriers (tracking only)

| Courier | `credentials` fields | Where the merchant gets them |
|---|---|---|
| FEDEX | `clientId`, `clientSecret` (optional `childKey`, `childSecret` for Compatible/Parent-Child accounts); `"sandbox": true` uses `apis-sandbox.fedex.com` | developer.fedex.com project (Track API); production keys need an account number linked to the project |
| DHL | `apiKey` (optional `service`, `requesterCountryCode`) | free Consumer Key from developer.dhl.com (Shipment Tracking, Unified API). No DHL Express account needed for tracking |
| ARAMEX | `userName`, `password`, `accountNumber`, `accountPin`, `accountEntity`, `accountCountryCode`; optional `baseUrl`; `"sandbox": true` uses `ws.dev.aramex.net` | Aramex account (ask your Aramex representative) |

FedEx, DHL and Aramex are **tracking-only**: booking, cancel and labels answer `501 not supported` (those APIs need customs and payment data).
Their request/response shapes follow the public docs but are **not yet verified against live accounts**
(`capabilities.track.verified=false` in `GET /v1/couriers`).

### Regional couriers (tracking only, public docs)

| Courier | `credentials` fields | Where the merchant gets them |
|---|---|---|
| ECOURIER (Bangladesh) | `apiKey`, `apiSecret`, `userId`; `"sandbox": true` uses `staging.ecourier.com.bd` | eCourier merchant panel / account manager (Reseller API) |
| REDX (Bangladesh) | `accessToken` | RedX merchant panel, Developer API |
| PATHAO (Bangladesh) | `clientId`, `clientSecret`, `username`, `password`; `"sandbox": true` for the sandbox host | Pathao merchant panel > Developers API (username/password = panel login) |
| BOSTA (Egypt/KSA) | `apiKey` | Bosta dashboard > Settings > API Integration |
| SHIPROCKET (India) | `email`, `password`; optional `pickupLocation`, `fallbackEmail`, `courierId`, `lengthCm`/`breadthCm`/`heightCm`, `requestPickup` | Shiprocket > Settings > API > Create an API User (use that user, not the main login) |
| TRANZO (Pakistan) | `apiToken`, `baseUrl` | Tranzo gives both with the integration docs |

Same rules as above: tracking-only, shapes taken from public docs/SDKs, **not yet verified against live accounts**.

**Shiprocket can also book, cancel and print labels** (from Shiprocket's official Postman collection): one call to the
"forward-shipment" wrapper creates the order, assigns the AWB, makes the label and requests pickup. It needs
`consignee.postalCode` (6-digit PIN), `consignee.state`, a 10-digit Indian mobile, a customer email (or `fallbackEmail`),
and for prepaid parcels `declaredValue`. Cancel is queued by Shiprocket ("in progress") and only works before pickup.
`GET /v1/couriers/shiprocket/account-info` lists the pickup location names.

### Not integrated yet (no public API docs)

BlueEx, Swyft, Daewoo, Dex, DigiDokaan, Flaship, Dot Express and the smaller Pakistani couriers
only hand out API docs to merchants/partners. Once you have the doc for one, it is one adapter file (see `src/couriers/adapters/`).

## API

All `/v1/*` routes except admin and inbound webhooks need `x-api-key`.

| Method & path | What it does |
|---|---|
| `GET /v1/couriers` | Supported couriers, required credentials, per-feature `verified` flags |
| `POST /v1/accounts` · `GET` · `POST /:id/verify` · `PATCH /:id` · `DELETE /:id` | Manage courier accounts ([details](#changing-or-deleting-a-courier-account)) |
| `POST /v1/shipments/labels` | M&P labels for up to 50 parcels (`{"ids": [...]}`) as one printable page: `html`, `printed`, `skipped`. Leopards labels come back in `links` |
| `POST /v1/shipments/bulk` | Book up to 25 orders (`{"items": [...]}`); the reply lists each result. Safe to send again: booked orders are refused |
| `POST /v1/bookings/:id/check` | M&P, Leopards: search for an unconfirmed booking by order number again |
| `GET /v1/shipments/:id/proof-of-delivery` | M&P, Leopards: who received the parcel |
| `GET /v1/couriers/<mnp or leopards>/shipper-advices` · `POST .../:trackingNumber` | [Failed deliveries](#mp-failed-deliveries-and-payouts): list them, reply hold / return / re-attempt |
| `GET /v1/couriers/mnp/settlements?from&to&locationId` | M&P payouts for one location, up to 31 days |
| `POST /v1/accounts/discover` | M&P: accounts, sub-accounts and locations for a username and password |
| `POST /v1/loadsheets` · `GET` · `GET /:id` · `DELETE /:id` | Our loadsheets: `{"courier":"MNP"}` takes every parcel waiting for pickup (or pass `shipmentIds`; optional `riderName`, `riderCode`). `GET /:id` is the printable A4 page. M&P's system is not told about them |
| `GET /v1/bookings/unconfirmed` · `POST /v1/bookings/:id/resolve` | [Bookings that could not be confirmed](#when-a-booking-cant-be-confirmed) |
| `POST /v1/shipments` | Book (rejects a second booking of the same `orderRef` unless `allowDuplicate: true`) |
| `GET /v1/shipments` | List, filter by `status`, `courier`, `orderRef`, `trackingNumber`, `payment` (`PAID` or `PENDING`), `from`, `to`; cursor pagination |
| `GET /v1/shipments/:id` | Shipment + full event history |
| `GET /v1/shipments/track/:courier/:trackingNumber` | Live status from the courier (works for parcels not booked here too) |

**Customer tracking link.** Every shipment and tracking result carries `trackingLink`: `{ url, includesNumber, verified }`, or `null` when we don't know that courier's public page.
Use it instead of building a link yourself, and when it is `null` show the tracking number alone. `includesNumber: false` (Trax) means the page opens empty, so show the number beside the link for the customer to paste.
Known today: M&P (verified), Trax (official page only, verified), Leopards, PostEx and TCS (merchant-supplied formats, `verified: false` until opened with a parcel we shipped). The couriers' API documents don't list these addresses; they come from each courier's public website.
| `POST /v1/shipments/track-bulk` | Up to 200 tracking numbers, any mix of couriers, one call |
| `POST /v1/shipments/:id/refresh` · `/cancel` | Force re-sync · cancel at the courier |
| `GET /v1/shipments/:id/label` | Label (Leopards: stored slip link; TCS, InstaWorld and Trax: PDF; M&P: our own HTML label; PostEx: PDF airway bill) |
| `GET /v1/shipments/:id/payment-status` | COD settlement status (PostEx, TCS, InstaWorld, Trax, M&P, Leopards) |
| `GET /v1/shipments/payments/summary?courier&from&to` | COD money per courier from saved data: delivered, paid out, still pending (with the oldest waiting parcel), the courier's charges, and the latest payouts. `from`/`to` is the delivery date |
| `POST /v1/shipments/:id/payment/refresh` | Ask the courier about this delivered parcel's money now, save it and return it (M&P, PostEx) |
| `GET /v1/couriers/:courier/cities` · `/status-catalog` | City lists; the courier's own status list (PostEx, TCS, InstaWorld) |
| `GET /v1/couriers/:courier/account-info` · `/settlements` · `/settlements/:invoiceNumber/shipments` | InstaWorld: key scopes, locations, couriers, COD invoices. Trax: pickup addresses. M&P: accounts, locations, sub-accounts |
| `PATCH /v1/tenant/webhook` | Set your webhook URL; returns the HMAC secret |
| `POST /v1/webhooks/leopards/:accountWebhookToken` · `/trax/:accountWebhookToken` | Give this URL to Leopards or Trax for push updates |
| `POST /v1/admin/tenants` · `GET /v1/admin/unmapped-statuses` | Operator endpoints (`x-admin-key`) |

### Unified statuses

`CREATED → PICKED_UP → IN_TRANSIT → OUT_FOR_DELIVERY → DELIVERED`, plus `DELIVERY_ATTEMPT_FAILED`, `ON_HOLD`,
`RETURN_IN_PROGRESS`, `RETURNED`, `CANCELLED`, `LOST_OR_DAMAGED`, `UNKNOWN`.
The courier's original text is always kept in `rawStatus`. `DELIVERED / RETURNED / CANCELLED / LOST_OR_DAMAGED` are final.

### How status stays fresh

- Webhook push where the courier offers it (Leopards).
- Background sync: every `SYNC_INTERVAL_MINUTES`, open shipments are batch-tracked per account (BullMQ, retries, circuit breaker).
- On demand: `track` / `refresh`.
- On every change your `webhookUrl` receives `shipment.status_changed`, signed with header `x-courierhub-signature` = HMAC-SHA256(secret, raw body). Delivery is retried for about 23 hours. Every try of one update has the same `id`, so ignore an `id` you have seen, and ignore an update whose `at` is older than the last one you applied (a retried one can arrive late).

### COD money (M&P and PostEx)

Every shipment carries a `payment` object, or `null` until the courier has said something about money:
`state` (`PENDING` = delivered and not paid out yet as far as we know, `PAID`, or `null` for prepaid and returned parcels), `paid`, `amountPaid`, `paidAt`, `reference` (M&P PaymentID, PostEx cash payment receipt), `courierFees`, `lastCheckedAt` and `courierDetail` (the courier's own fields as sent).

- **Where it comes from.** M&P sends payment fields with every tracking reply (`PaymentID`, `AmountPaid`, `PaymentDate`, invoice lines). PostEx has a separate payment-status call per parcel (`settle`, `settlementDate`, receipts) and gives no amount, so `amountPaid` stays `null` for PostEx and the summary counts those as `parcelsWithoutAmount`.
- **After delivery.** Parcels stop being tracked once delivered, but couriers pay later. A second background job (`PAYMENT_SYNC_INTERVAL_MINUTES`, default 180) asks about delivered cash parcels that are not paid yet, up to 150 days after booking, no more often than `PAYMENT_RECHECK_MINUTES` (default 180) per parcel.
- **Never goes backwards.** A parcel marked `PAID` stays paid, and a reply that omits a field never erases a saved one.
- **`courierFees`** is what the courier invoiced for the parcel: M&P's invoice lines, PostEx's reversal fee and tax. It is not a full rate card, and other couriers' charges are not saved yet.
- Not verified against live accounts yet. Check the first real payouts against the courier's own statement.

## READ THIS: what is verified and what is not

These courier APIs are only partly public. The code was built from the official TCS guide and from
open-source PostEx/Leopards clients, and tested against **stubbed** courier responses — it has **not** been run against live
courier accounts. Check each item once with real credentials (`GET /v1/couriers` also exposes these flags).

| | Basis | Confirm with a real account |
|---|---|---|
| **TCS** | Official "API User Guide v1.0" plus unauthenticated checks against the live hosts: GET parameters are read from the query string (not the JSON body the guide shows), and the delivery status list lives under `/ecom/api/` | **Every call with real credentials.** Also: default `servicecode` `O`; first/middle names shorter than 3 characters are padded with dots (`...` when there is no middle name) |
| **PostEx** | PostEx's "Merchant API Integration Guide" v4.1.9 (`docs/`); the token header and error replies were checked against the live and UAT hosts | Response field names for tracking (`dist.transactionStatus`, `transactionStatusHistory[]`) are parsed with several aliases; bulk tracking is a GET with `?TrackingNumbers=a,b` (10 per request, falls back to one-by-one if it fails) and its response shape is unconfirmed; run `GET /v1/couriers/POSTEX/status-catalog` to see the real status list |
| **Leopards** | "eCom Merchant APIs V2" and "Push API 1.0". The test server answers and refuses a wrong key | **Every call with a real login**, whether pushes hold names or codes, and which of the two documented shipper advice formats is real |
| **M&P** | COD API manual version 2025022404. `insertType` defaults to `19`. Tracking times in that manual are month/day/year | **Every call with real credentials.** Also confirm the service list (`Overnight`, `Second Day`) and the insert type M&P issued for the account |

**Status mapping:** neither PostEx nor Leopards publishes a complete status list, so text is matched with ordered rules
(`src/couriers/status-mapper.ts`). Anything unmatched is stored as `UNKNOWN`-never-overwrites and logged in the
`UnmappedStatus` table: open `GET /v1/admin/unmapped-statuses` during your first week and add rules for what shows up.
The broad "in transit" keywords (hub, station, warehouse…) are deliberately last in the list.

### M&P failed deliveries and payouts

```bash
curl ':3000/v1/couriers/mnp/shipper-advices?status=open' -H 'x-api-key: chk_...'
curl -X POST :3000/v1/couriers/mnp/shipper-advices/<trackingNumber> -H 'x-api-key: chk_...' -H 'content-type: application/json' \
     -d '{"action":"REATTEMPT","reattempt":"NEW_ADDRESS","address":"...","phone":"03001234567"}'
```

`action` is `HOLD`, `RETURN` or `REATTEMPT`; `reattempt` (needed with `REATTEMPT`) is `SAME_ADDRESS`, `NEW_ADDRESS`, `COLLECT_AT_OFFICE` or `REASON_IS_FAKE`.
The payout report has one line per payment, without consignment numbers; match `paymentId` with a parcel's payment status.
The plan and what is still missing for M&P: [docs/mnp-plan.md](docs/mnp-plan.md).

### When a booking can't be confirmed

Booking is never retried. If the courier times out or answers unreadably, the parcel may or may not exist, so the API replies
`409` with `code: "BOOKING_UNCONFIRMED"`, `retriable: false` and a `bookingId`. That order can't be booked again
(not even with `allowDuplicate`) until someone checks the courier portal and calls `POST /v1/bookings/:id/resolve` with one of:

- `{"trackingNumber": "..."}`: the parcel is there. The courier is asked about the number, then the shipment is saved.
- `{"notBooked": true}`: there is no parcel. The order can be booked again.

`GET /v1/bookings/unconfirmed` lists what is waiting, including bookings interrupted by a crash (after 10 minutes).
**Your app should show these to the merchant.** A clear refusal from the courier needs none of this: fix the order and book again.
InstaWorld is the exception: it de-duplicates by order number, so a timed-out booking there can simply be sent again.
For M&P and Leopards the parcel is searched by order number first, and saved without any action when exactly one new parcel matches the order number, COD and phone.
A booking confirmed this way has no stored booking response, so a Leopards slip link is not available for it.

### Changing or deleting a courier account

- `PATCH /v1/accounts/:id` with `{"credentials": {...}}` changes only the fields sent. They are checked with the courier before they are saved.
  `accountNo` / `accountNumber` can't be changed (connect a second account instead), and changing `baseUrl` needs every credential again.
- `DELETE /v1/accounts/:id` is refused while parcels are in progress or a booking is unconfirmed. An account with shipments is marked deleted and
  its credentials erased; the shipments stay. Tracking and payment checks on them use the courier account connected afterwards.

### Privacy, keys and addresses

- `POST /v1/tenant/redact-customer` with `{"orderRefs": ["#1001"]}` erases the customer's name, phone, address and receiver (for Shopify's `customers/redact`). Parcels still on their way are listed in `stillInProgress`; ask again once they are finished.
- `DELETE /v1/admin/tenants/:id` with `{"confirmName": "<exact name>"}` erases a merchant and everything stored for them (for `shop/redact`). **There is no undo.**
- `POST /v1/admin/tenants/:id/rotate-key` replaces a lost or leaked API key.
- In production, webhook and `baseUrl` addresses that lead to a private network are refused. If your own app runs on a private address, set `ALLOW_PRIVATE_URLS=true`.

## Tests

```bash
npm test                  # courier logic with stubbed HTTP
TEST_DATABASE_URL=postgresql://... TEST_REDIS_URL=redis://... npm run test:e2e
```

The end-to-end tests add data, so point them at a throwaway database with the migrations applied (`prisma migrate deploy`), never the real one.

## Add another courier

1. Add the name to `enum Courier` in `prisma/schema.prisma` and run a migration.
2. Create `src/couriers/adapters/<name>.adapter.ts` implementing `CourierAdapter` (copy `postex.adapter.ts`).
3. Register it in `courier.registry.ts` and `couriers.module.ts`. Everything else (API, sync, webhooks) works unchanged.
