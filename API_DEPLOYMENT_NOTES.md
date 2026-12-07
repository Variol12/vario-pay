# VARIO PAY API deployment notes

## Current safety status

- This repository contains a proposed D1-backed API implementation in worker.js.
- **It has not been deployed to Cloudflare.** The currently deployed Worker was inspected separately and does not match this repository implementation.
- Do not paste/deploy this file over the live Worker until the existing user password-hash format has been confirmed and a backup/export plan exists. Existing test accounts may use a different hash format.
- This prototype does not move money, issue Visa cards, or connect MonCash, NatCash, USDT, or TRON.
- No R2 bucket, paid plan, billing change, or paid Cloudflare product is required by this API file.

## Required Cloudflare binding

The Worker expects one D1 binding:

| Binding name | Resource |
| --- | --- |
| DB | vario-pay-db |

No KV or R2 binding is used by worker.js.

## Database schema expected

The implementation expects these columns:

- users(id, full_name, email, password_hash, created_at)
- sessions(id, user_id, token_hash, expires_at, created_at)

The password_hash field stores base64(salt):base64(PBKDF2 hash) for accounts created by this version. Before deployment, inspect existing rows and confirm how current passwords were stored. Do not reset or overwrite user passwords blindly.

## API routes

- GET /api/health
- POST /api/register
- POST /api/login
- GET /api/me
- POST /api/logout

Profile photo cloud routes are intentionally not enabled because they require R2, which is not part of the free-only plan. The front end retains its local-device profile photo fallback.

## Important limitations before public launch

- CORS currently allows the vario-pay.pages.dev Pages hostname and its preview subdomains. If the actual production site uses a different custom hostname, confirm it and add only that exact HTTPS hostname before deployment.
- No durable distributed rate limiter is included. Do not expose public sign-up/login broadly until brute-force protection is added and tested.
- Sessions are bearer tokens stored by the current front end in sessionStorage. A production wallet should move to a hardened session design, use a strict Content Security Policy, and complete an independent security review.
- This code is a prototype account API only, not a production financial-services backend.

## Safe deployment checklist

1. Confirm the actual Pages production hostname.
2. Back up/export the current D1 database before any migration or Worker replacement.
3. Inspect one existing user's password_hash format without exposing the hash publicly.
4. Test registration, duplicate-email rejection, login, invalid-password rejection, /api/me, logout, and expired-session rejection in a separate test environment.
5. Confirm that the frontend and Worker CORS origins match.
6. Deploy only after the above checks pass, then verify the production endpoints.