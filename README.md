# parkering

Web replacement for the RustBot Discord parking commands, with student verification.

Students sign in with a magic link sent to their `@student.aau.dk` address, save a
phone number and plate once, and optionally set a weekday time for automatic
registration — the same feature set the bot had, minus Discord.

## Status

Core is in place and tested; HTTP layer and scheduler are next. See the repo issues.

| | |
|---|---|
| Auth | magic link, `@student.aau.dk` only (staff `aau.dk` excluded by design) |
| Storage | SQLite; phone and plate encrypted at rest (AES-256-GCM) |
| Migration | reads RustBot's `parking_data.json` directly — same ciphertext format |

## Why not "sign in with AAU"

AAU is a managed Entra ID tenant (`f5dbba49-ce06-496f-ac3e-0cf14361d934`, covering
both `aau.dk` and `student.aau.dk`), so real OIDC is technically possible. It was
deferred because it needs an app registration that AAU's tenant policy may require
IT to approve. The auth layer is deliberately thin so it can be swapped in later
without touching the parking code.

## A note on what verification does and does not buy

The upstream endpoint (`api.mobile-parking.eu/v10/permit/Tablet/confirm`) takes no
credentials — the area key and UId are a fixed kiosk identity. Checking that a user
is a student is a policy control on *this* app; it does not make the underlying
registration more authorized than the bot's was. Consequently:

- the upstream call only ever happens server-side, behind an established session
- the area key, UId and duration live in env, never in client-visible code

## Configuration

| Variable | Notes |
|---|---|
| `PARKING_AREA_ID`, `PARKING_AREA_KEY`, `PARKING_UID` | kiosk identity; required |
| `PARKING_DURATION_MINUTES` | defaults to 600, matching the bot |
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
