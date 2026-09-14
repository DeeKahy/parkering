# parkering

Web replacement for the RustBot Discord parking commands, with student verification.

Students sign in with a magic link sent to their `@student.aau.dk` address, save a
phone number and plate once, and optionally set a weekday time for automatic
registration, the same feature set the bot had, minus Discord.

## Status

Core is in place and tested; HTTP layer and scheduler are next. See the repo issues.

| | |
|---|---|
| Auth | magic link, `@student.aau.dk` only (staff `aau.dk` excluded by design) |
| Storage | SQLite; phone and plate encrypted at rest (AES-256-GCM) |
| Migration | reads RustBot's `parking_data.json` directly, same ciphertext format |

## Why not "sign in with AAU"

AAU is a managed Entra ID tenant (`f5dbba49-ce06-496f-ac3e-0cf14361d934`, covering
both `aau.dk` and `student.aau.dk`), so real OIDC is technically possible. It was
deferred because it needs an app registration that AAU's tenant policy may require
IT to approve. The auth layer is deliberately thin so it can be swapped in later
without touching the parking code.

## A note on what verification does and does not buy

Parking goes through the guest site the QR code on the AAU signs opens
(`guestparking-api.hub.mobilparkering.dk/v1/guestparkingsite/checkout` then
`/confirm`, which returns a parking id that is logged). If that fails, the old kiosk
endpoint (`api.mobile-parking.eu/v10/permit/Tablet/confirm`) is tried when configured.
Neither takes credentials: the guest site's only identity is the site id in the QR
URL, the same for everyone who scans it, and the tablet's is a fixed area key and UId. Checking that a user
is a student is a policy control on *this* app; it does not make the underlying
registration more authorized than the bot's was. Consequently:

- the upstream call only ever happens server-side, behind an established session
- the site id, area key, UId and duration live in env, never in client-visible code

## Configuration

| Variable | Notes |
|---|---|
| `PARKING_SITE_ID` | guest site id; defaults to AAU's (`de27f01d-…`, from the QR URL) |
| `PARKING_AREA_ID`, `PARKING_AREA_KEY`, `PARKING_UID` | tablet fallback; all three or none |
| `PARKING_DURATION_MINUTES` | tablet only, defaults to 600; the guest site sets its own 10h |
| `MAIL_DRIVER` | `console` (dev, logs the link) or `resend` |
| `RESEND_API_KEY`, `MAIL_FROM` | required when `MAIL_DRIVER=resend` |
| `ENCRYPTION_KEY_FILE` | 32 raw bytes; reuse the bot's key to read migrated rows |

## Development

Developed on the dev-sandbox VM, not the production NixOS box.

```bash
npm install
npm test
npm run dev
```
