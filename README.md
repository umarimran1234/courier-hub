# courier-hub

One NestJS backend that talks to **PostEx, Leopards, TCS** (full: tracking, booking, cancel) and **FedEx, DHL, Aramex** (tracking only) so your app only ever calls *this* API:
book a parcel, get its status by tracking number, cancel, fetch the label, and receive status-change webhooks —
with one request format and one set of status values, whichever courier is behind it.

```
Your app / Shopify app ──►  courier-hub (/v1/...)  ──►  PostEx | Leopards | TCS adapters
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
- Accounts, shipments, events, webhooks and cache entries are all scoped to the merchant. Merchant B can never read, use or delete merchant A's data (covered by e2e tests).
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

- **Booking** looks up the ids Trax needs: the destination city id from the city name (exact name only, and the city must take the chosen shipping mode), and the pickup address (the account's `pickupAddressId`, else the default or only one). Regular shipments only, 1 to 10 pieces. COD > 0 is sent as COD, otherwise prepaid.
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

M&P, BlueEx, Swyft, Daewoo, Dex, DigiDokaan, Flaship, Dot Express and the smaller Pakistani couriers
only hand out API docs to merchants/partners. Once you have the doc for one, it is one adapter file (see `src/couriers/adapters/`).

## API

All `/v1/*` routes except admin and inbound webhooks need `x-api-key`.

| Method & path | What it does |
|---|---|
| `GET /v1/couriers` | Supported couriers, required credentials, per-feature `verified` flags |
| `POST /v1/accounts` · `GET` · `POST /:id/verify` · `PATCH /:id` · `DELETE /:id` | Manage courier accounts |
| `POST /v1/shipments` | Book (rejects a second booking of the same `orderRef` unless `allowDuplicate: true`) |
| `GET /v1/shipments` | List, filter by `status`, `courier`, `orderRef`, `trackingNumber`, `from`, `to`; cursor pagination |
| `GET /v1/shipments/:id` | Shipment + full event history |
| `GET /v1/shipments/track/:courier/:trackingNumber` | Live status from the courier (works for parcels not booked here too) |
| `POST /v1/shipments/track-bulk` | Up to 200 tracking numbers, any mix of couriers, one call |
| `POST /v1/shipments/:id/refresh` · `/cancel` | Force re-sync · cancel at the courier |
| `GET /v1/shipments/:id/label` | Label (Leopards: stored slip link; TCS, InstaWorld and Trax: PDF; PostEx: not available via API) |
| `GET /v1/shipments/:id/payment-status` | COD settlement status (PostEx, TCS, InstaWorld, Trax) |
| `GET /v1/couriers/:courier/cities` · `/status-catalog` | City lists; the courier's own status list (PostEx, TCS, InstaWorld) |
| `GET /v1/couriers/:courier/account-info` · `/settlements` · `/settlements/:invoiceNumber/shipments` | InstaWorld: key scopes, locations, couriers, COD invoices. Trax: pickup addresses |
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
- On every change your `webhookUrl` receives `shipment.status_changed`, signed with header `x-courierhub-signature` = HMAC-SHA256(secret, raw body). Delivery retries with exponential backoff.

## READ THIS: what is verified and what is not

These courier APIs are only partly public. The code was built from the official TCS guide and from
open-source PostEx/Leopards clients, and tested against **stubbed** courier responses — it has **not** been run against live
courier accounts. Check each item once with real credentials (`GET /v1/couriers` also exposes these flags).

| | Basis | Confirm with a real account |
|---|---|---|
| **TCS** | Official "API User Guide v1.0" plus unauthenticated checks against the live hosts: GET parameters are read from the query string (not the JSON body the guide shows), and the delivery status list lives under `/ecom/api/` | **Every call with real credentials.** Also: default `servicecode` `O`; first/middle names shorter than 3 characters are padded with dots (`...` when there is no middle name) |
| **PostEx** | Endpoint paths and `token` header confirmed from public wrappers; no public OpenAPI | Response field names for tracking (`dist.transactionStatus`, `transactionStatusHistory[]`) are parsed with several aliases; bulk tracking is a GET with `?TrackingNumbers=a,b` (10 per request, falls back to one-by-one if it fails) and its response shape is unconfirmed; run `GET /v1/couriers/POSTEX/status-catalog` to see the real status list |
| **Leopards** | `getAllCities`, `bookPacket`, `trackBookedPacket` confirmed from an open-source client | **Cancel** (`cancelBookedPackets`, param `cn_numbers`) and the **Push payload** shape are unverified; tracking response keys (`packet_list`, `Tracking Detail`) parsed defensively |

**Status mapping:** neither PostEx nor Leopards publishes a complete status list, so text is matched with ordered rules
(`src/couriers/status-mapper.ts`). Anything unmatched is stored as `UNKNOWN`-never-overwrites and logged in the
`UnmappedStatus` table: open `GET /v1/admin/unmapped-statuses` during your first week and add rules for what shows up.
The broad "in transit" keywords (hub, station, warehouse…) are deliberately last in the list.

**Booking is not retried** (a timeout could otherwise create two parcels). If a booking call times out, look the order up in the courier panel before retrying.

## Add another courier

1. Add the name to `enum Courier` in `prisma/schema.prisma` and run a migration.
2. Create `src/couriers/adapters/<name>.adapter.ts` implementing `CourierAdapter` (copy `postex.adapter.ts`).
3. Register it in `courier.registry.ts` and `couriers.module.ts`. Everything else (API, sync, webhooks) works unchanged.
