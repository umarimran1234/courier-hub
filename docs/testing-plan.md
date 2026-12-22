# Testing plan: M&P, Leopards, Trax, InstaWorld, PostEx

Status on 2026-12-22. Read-only checks (section 4) and one real book, label and cancel on Trax and InstaWorld (section 5) have run against the accounts saved in the dev app. Nothing has run against M&P, PostEx or a working Leopards account.

## 1. Done without credentials

| Check | M&P | Leopards | Trax | InstaWorld | PostEx |
|---|---|---|---|---|---|
| Documentation on file | Complete | Complete | Complete | Complete | Complete (v4.1.9) |
| Offline flow tests with fake replies (`npm test`) | yes | yes | yes | yes (27) | yes (28) |
| Host reachable, bad key refused the way the adapter expects | yes | live yes, **staging gave 504 on 22 Dec** | live and test yes | yes | live and UAT yes |

The 192 offline tests cover booking payloads, tracking and status mapping, cancel, labels, and the readable error for each refusal.
They prove the code matches the documents, not that the couriers behave as the documents say.

## 2. With a real account (per courier)

Use a throw-away test parcel for every step and cancel it afterwards. All calls use the `x-api-key` header of one merchant.

1. **Connect:** `POST /v1/accounts`, then `POST /v1/accounts/:id/verify`. Expect a clean success; a wrong password must say so.
2. **Cities:** `GET /v1/couriers/<courier>/cities`. Expect a list; check that a city the shop ships to is in it.
3. **Book one COD parcel:** `POST /v1/shipments`. Check the tracking number, the airway bill, and that the same `orderRef` is refused a second time.
4. **Track:** `GET /v1/shipments/:id/refresh` and `GET /v1/shipments/track/<courier>/<number>`. Compare the status text with the courier's own screen.
5. **Label:** `GET /v1/shipments/:id/label`. Open the file.
6. **Customer link:** open `trackingLink.url` from the response with the new parcel (this is what makes Leopards, PostEx and TCS links verified).
7. **Cancel:** `POST /v1/shipments/:id/cancel`, then confirm in the courier's portal.
8. **Loadsheet:** `POST /v1/loadsheets` with `{"courier":"..."}` for a booked parcel.
9. **Later, once a parcel is delivered:** `GET /v1/shipments/:id/payment-status`.

### Courier-specific things to watch

- **M&P:** the account number and sub-account (`POST /v1/accounts/discover`). Confirm unconfirmed-booking recovery with `POST /v1/bookings/:id/check`.
- **Leopards:** blocked while the account is dormant. Ask Leopards to reactivate it, or use a different account, and check that their staging server answers again (it timed out on 22 Dec). Then follow `docs/leopards-plan.md` (T1 to T10).
- **Trax:** a consignee email is required. Check the fallback email on the account.
- **InstaWorld:** a v2 key (not the v1 location key). With several pickup locations, save `locationId`. Check how the sync copes with the 60 reads a minute limit.
- **PostEx:** use the UAT host first (mark the account as sandbox). Check that booking is accepted with `bookingWeight`, that the airway bill opens, and that the bulk tracking reply matches what the adapter reads.

## 3. What each courier test must prove

A booking never creates a second parcel on retry, a failed booking says why, statuses match the courier's own wording, the label opens, and cancel only works while the courier allows it.

## 4. Results with the accounts saved in the dev app (22 Dec 2026, read-only)

Run with `npm run courier:check -- <leopards|trax|instaworld>`. It books, cancels and writes nothing.

| | Server | Login | Cities | Account details | Stored parcels tracked |
|---|---|---|---|---|---|
| Trax | LIVE | accepted | 3,876 | 1 pickup address (Lahore, active) | 3 of 3 match the app (1 booked, 2 cancelled) |
| InstaWorld | LIVE | accepted | 1,782 | brand key, scopes read/write/settlements, 1 location, couriers TCS and Leopards | 1 of 1 matches the app (cancelled) |
| Leopards | LIVE | accepted | 811 | none to read | no parcels stored |

- **Leopards has no parcels at all.** The history call accepted a 365-day window and answered "No booked packet(s) found", so there is nothing to import, and booking is the only thing that stays blocked (dormant account).
- **Leopards `getShipperDetails` needs a `request_param`** whose allowed values the document does not list ("Invalid Request Type" for the one tried). Ask Leopards, or find it in their portal.
- **Saved fields are minimal:** Trax and InstaWorld have only `apiKey`; Leopards has only `apiKey` and `apiPassword`. For Trax, add `fallbackEmail`. Leopards booking sends "self" for the shipper fields; that is unproven.
## 5. Results of a real test parcel (22 Dec 2026, live servers)

One obviously-test COD parcel per courier (name "TEST Hub Check", Rs 100, 0.5 kg, Lahore, remarks "TEST PARCEL, DO NOT PICK UP", email `test@example.com`), booked straight through the adapter, labelled, then cancelled. Nothing was written to the database.

| | Trax | InstaWorld |
|---|---|---|
| Book | OK, tracking `22322372287115` | OK, tracking `VR7552222399` |
| Track after booking | "Shipment - Booked" = CREATED | "Booked, awaiting pickup" = CREATED |
| Label | OK, `application/pdf`, 49 KB, a real label (barcode, QR, shipper, consignee, COD Rs 100) | OK, `application/pdf`, 15 KB, a real label (same details) |
| Cancel | OK ("Shipment #… is Cancelled") | OK ("Cancelled") |
| Track after cancel | "Shipment - Cancelled" = CANCELLED | "Cancelled" = CANCELLED |

Both parcels are cancelled. Leopards was not tried (dormant account).

What the labels showed:
- **Trax prints "Rush" as the shipping mode** (service "Regular"). With no `shippingModeId` saved, the adapter sends mode `1`, which Trax appears to treat as Rush. Whether Rush costs more is not known: confirm the mode wanted and save `shippingModeId` on the account.
- **InstaWorld picked Leopards as the delivery partner** because no `courier` is saved and none was passed. The account also offers TCS. Save `courier` on the account, or pass `serviceCode` per booking, to control this.
- Trax shipper details on the label come from the account's pickup address (Craft Works, Lahore), InstaWorld's from the brand location.

- **Not yet done:** a second booking with the same `orderRef` being refused, opening `trackingLink.url`, a loadsheet, `payment-status` after a delivery, and any Leopards booking (needs the account reactivated).


## 5. COD money saved per parcel (23 Dec 2026): M&P and PostEx

Built: the `payment` object on every shipment, a payment check for delivered parcels, `GET /v1/shipments/payments/summary`, `POST /v1/shipments/:id/payment/refresh` and the `payment=PAID|PENDING` list filter. Next in order: Leopards, Trax, InstaWorld, TCS.

Checked: 17 tests with replies copied from the M&P manual (6.2) and the PostEx guide (3.8, 3.14); migration applied to the dev database; the summary query runs against it (no delivered cash parcels are stored yet, so it is empty).

Check with a real account (nothing here has run against live M&P or PostEx):
1. M&P: after a delivered parcel is paid, `payment.state` becomes `PAID`; `reference` matches the PaymentID on M&P's payout report, and `amountPaid` matches the portal.
2. M&P: `courierFees` (sum of `AmountInvoiced`) agrees with the portal's invoice for that parcel. The manual doesn't say whether `AmountPaid` is before or after charges.
3. PostEx: `settle` flips to true for a paid parcel and the receipt number is saved. If the UAT path (`paymentstatus`, no hyphen, in the guide) is the real one, change it in `postex.adapter.ts`.
4. Both: delivered parcels stay `PENDING` with `lastCheckedAt` moving every few hours until paid.
