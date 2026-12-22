# Leopards implementation plan

Sources: LCS eCom Merchant APIs V2, LCS Push API 1.0.
Status today: phases 1 to 6 are built and tested with fake Leopards replies, except the items marked otherwise. Their test server answers and refuses a wrong key. **Nothing has been run with a real login yet.**

Status words: **Built** (tested with fake replies), **To do**, **Waiting** (needs an answer from Leopards), **Not planned**.

## Phase 1. Fix what is wrong today (before any testing of push)

| # | Change | How we know it works | Status |
|---|---|---|---|
| 1.1 | "Delivered to Warehouse" (DW) and "Delivered to Vendor" (DR) stop showing as Delivered. Until Leopards confirms their meaning, show "return in progress", which can still change | Each of the 16 statuses has a test | Built |
| 1.2 | Understand the short codes (RC, AC, DV, PN1 ...) as well as the names | Same test, by code | Built |
| 1.3 | "Consignment Booked (scanned in LCS facility)" means Leopards has the parcel: show "picked up", not "created" | Test | Built |
| 1.4 | Refuse reverse and replacement orders (today they are booked as normal parcels) | Test: nothing is sent to Leopards | Built |
| 1.5 | Answer pushes as the document says: `202` with `[{"status":1,"errors":[]}]`, `401` for a wrong address, `400` for an unreadable message. Trax stays as it is | Test each reply | Built |
| 1.6 | One bad item in a push no longer fails the others; accept large batches | Test a mixed batch and a large one | Built |
| 1.7 | Save the receiver's name from pushes and tracking (new database column) | Test | Built |

## Phase 2. Connection and first test on Leopards' test server

| # | Change | Status |
|---|---|---|
| 2.1 | Connect with API key and password; `sandbox: true` uses the test server | Built, untested |
| 2.2 | Optional account setting `shipperId` (the document's `shipment_id`, which it does not mark as optional) | Built |
| 2.3 | Confirm that our login check refuses a wrong password | A wrong key is refused. `npm run leopards:check` tests the password |
| 2.4 | Give the app each merchant's push address to pass to Leopards | Built (the account's `webhookToken`) |

## Phase 3. Money

| # | Leopards API | What the merchant gets | Status |
|---|---|---|---|
| 3.1 | getPaymentDetails (up to 50 parcels) | Paid or not, cheque or transfer number and date, on `GET /v1/shipments/:id/payment-status` | Built |
| 3.2 | getShippingCharges (up to 50 parcels) | Delivery, return, fuel and tax charges, on the same reply | Built |
| 3.3 | getInvoices | List of payouts, on `GET /v1/couriers/leopards/settlements` (the document shows no date filter) | Built |

## Phase 4. Loadsheet, made by Leopards

| # | Change | Status |
|---|---|---|
| 4.1 | "Make loadsheet" calls generateLoadSheet. **Rider name and rider code are required** | Built |
| 4.2 | "Print" fetches Leopards' own PDF with downloadLoadSheet | Built |
| 4.3 | If the reply is lost, do not send again; ask the merchant to check the portal | Built |
| 4.4 | No "undo" for Leopards: the document has no way to delete a loadsheet | Limit |

## Phase 5. Failed deliveries

| # | Change | Status |
|---|---|---|
| 5.1 | List them (shipperAdviceList), on the same address M&P uses. The document shows two different formats: confirm on the test server which is real | Built |
| 5.2 | Reply with re-attempt (`RA`) or return (`RT`) and remarks (updateShipperAdvice). Leopards has no "hold" and no new-address field | Built |

## Phase 6. Extras

| # | Change | Status |
|---|---|---|
| 6.1 | Confirm a timed-out booking by order number (getShipmentDetailsByOrderID), with the same strict rule as M&P | Built |
| 6.2 | Bulk labels: return every parcel's slip link in one reply | Built |
| 6.3 | Proof of delivery (getElectronicProofOfDelivery) | Built |
| 6.4 | Price before booking (getTariffDetails). It needs a shipment type number, and the document does not say where to get it | Waiting |
| 6.5 | Import old parcels (getBookedPacketLastStatus, by date range) | To do, later |

**Not planned:** batch booking (we book one by one so every order keeps its double-booking protection), creating shippers and bank lists (done in Leopards' portal), activity log.

## Test run on the test server

Start with `npm run leopards:check`, then `npm run leopards:check -- --book`.

Needs: test API key and password, the database updated, and a public HTTPS address for pushes.

| # | Try | Expected |
|---|---|---|
| T1 | Connect with the right password, then a wrong one | Accepted, then refused |
| T2 | Book a COD parcel and a prepaid one | Tracking number and slip link for each |
| T3 | Open the slip link | Label with the right name, address and amount |
| T4 | Book with a misspelled city | Refused, with suggestions |
| T5 | Track, then cancel one | Status shows; cancel confirmed |
| T6 | Book the same order twice | Second one refused |
| T7 | Ask Leopards to send a push | Status changes. **Save the raw message** to see whether it holds names or codes |
| T8 | Payment check on a delivered parcel | Amount and reference (may not be possible on the test server) |
| T9 | Make and print a loadsheet | Leopards' PDF |
| T10 | Reply to a failed delivery | Accepted by Leopards |

## Questions for Leopards

1. Can we have test server credentials, with test parcels that can be moved to delivered and returned?
2. What do "Delivered to Warehouse" and "Delivered to Vendor" mean? And is "Returned to Warehouse" final for the merchant?
3. Does a push send the status name or the short code? How many parcels per push?
4. How do we register a push address, and can each merchant have their own?
5. Is `shipment_id` required when booking?
6. Which shipper advice list format is current?

## Current state

Built and tested with fake replies. **Blocked on:** Leopards answered a real booking with "You are blocked and cannot make bookings because your account is dormant". T1 to T10 need an active account.
