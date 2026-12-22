# M&P implementation plan

Sources: M&P COD API Manual (version 2025022404), Customer Portal Document, Shopify Extension Integration Document.

Status words: **Done** (built and tested with fake M&P replies), **Next**, **Waiting** (needs an answer or code we don't have).
Nothing here has been run against a real M&P account.

## 1. Every API in the manual

| § | M&P API | What it is for | Status |
|---|---|---|---|
| 1.1 | InsertBookingData | Book one parcel | Done |
| 1.2 | VoidConsignment | Cancel | Done |
| 1.3 | InsertBulkBookingData | Book many in one call | Not planned: we book one by one so each order keeps its double-booking protection. Its documented fields also lack account, sub-account and return location |
| 2.1 | Get_Cities | Pickup cities | Not needed |
| 2.2 | Get_Cities_All | Delivery cities | Done |
| 3.1 | Get_locations | Account's locations | Done |
| 3.2, 3.3, 3.5 | AddLocation, AddLocationWithSubAccount, CreateSubAccount | Merchant setup | Later, if merchants ask (they can do this in M&P's portal) |
| 3.4 | GetSubAccountLocations | Locations of one sub-account | Done |
| 4.1 | QSR_Report | Every parcel of a month | Next (import old parcels) |
| 4.2 | Payment_Report | Money M&P paid out, per location, up to 31 days | Done |
| 4.3 | CN_Detail_Customer_Order_No | Find a parcel by order number | Done |
| 4.5 | GetProofOfDelivery | Who received it, signature image | Done (own endpoint; already inside payment status) |
| 5.1 | GetShipperAdvices | Failed deliveries waiting for the merchant | Done |
| 5.2 | CloseShipperAdvice | Reply: hold, return, re-attempt | Done |
| 5.3 to 5.6 | GetInitData, GetAdvices, SaveAdvice, TicketDetails | A second way to do 5.1 and 5.2, plus call history | Later. TicketDetails asks for no password, so check the parcel is the merchant's before using it |
| 6.1 | CNTracking (public) | Track one parcel | Not used on purpose: it asks for no password, so anyone's parcel could be read |
| 6.2 | Bulk_Consignment_Tracking_New | Tracking and payment fields | Done |
| 7.1, 7.2 | GetSubAccounts, GetAccounts | Account setup | Done |

## 2. Details found in the documents

| Finding | Action | Status |
|---|---|---|
| A location belongs to a sub-account; we chose them separately | Choose the location from the sub-account's list | Done |
| Five return reasons were not recognised | Map them to "delivery attempt failed" | Done |
| A timed-out booking can be looked up by order number | Confirm it automatically when exactly one matching new parcel exists | Done |
| "Zero COD Allowed" is a per-user permission | Ask M&P to enable it, or prepaid orders may be refused | Waiting (M&P) |
| "Duplicate Reference No Allowed" is a per-user permission | Ask M&P how it is set for API users | Waiting (M&P) |
| No cancel after a loadsheet is made (portal rule) | M&P's reason is already shown to the merchant | Done |

## 3. What their Shopify app and portal have, and we don't

| Feature | In the API? | Plan | Status |
|---|---|---|---|
| Book many orders at once | Yes | `POST /v1/shipments/bulk`, works for every booking courier | Done |
| Order marked fulfilled, tracking number on the order, tags | Shopify, not M&P | Build in the Shopify app | Waiting (Shopify code is not in this project) |
| City correction dropdown | Yes (cities list exists) | Build in the Shopify app | Waiting (Shopify code) |
| Address labels (bulk) | **No** | We draw our own 4x6 label with the tracking barcode | **Done**. M&P must still accept it, and confirm that leaving out their QR code is fine. A4 and A5 layouts not built |
| Loadsheets (make, find, print) | **No** | Our own A4 handover sheet, saved so it can be reprinted or undone. M&P's system is not told about it | **Done**. M&P riders must still accept it |
| Connect with username and password only | Yes | Look up accounts, sub-accounts and locations; fill in what has only one choice | **Done** |
| Reverse pickup, complaint tickets | **No** | Ask M&P | Waiting (M&P) |
| Price or rate before booking | **No** | Ask M&P | Waiting (M&P) |
| Dashboard: delivered %, return reasons, money pending | Built from our own data | Payment records are saved now; `GET /v1/shipments/payments/summary` has the money numbers | Money: Done. Delivered % and return reasons: Next |

## 4. Order of work

1. **Done:** sub-account locations, return reasons, automatic booking check, bulk booking, failed-delivery replies, payout report, proof of delivery.
2. **Done:** payment results saved per parcel, a background check for money paid after delivery, and the summary endpoint (23 Dec). **Next:** import old parcels from the monthly report.
3. **With the Shopify app:** fulfilment, tracking number, tags, city dropdown, "check the portal" screen.
4. **After M&P answers:** adjust labels and loadsheets to what they accept.
5. **Then:** Leopards.

## 5. Questions for M&P

1. Do you accept our own address label without your QR code? What is stored in the QR code?
2. Do your riders accept our own loadsheet, or must it be made in your portal? Is there an API for loadsheets, reverse pickup or prices?
3. Can we have a test account, with Zero COD enabled?
4. Does CN_Detail_Customer_Order_No show a parcel immediately after booking?
5. Does InsertBulkBookingData really need no account or sub-account?

## 6. Open problems that affect every courier

- The same order can be booked once with each of two couriers. This may be wanted, so it needs a decision.

Fixed: lost status updates (retried for about 23 hours), date filter, private addresses, data deletion, API key replacement.
