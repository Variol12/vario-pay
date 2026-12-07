# VARIO PAY cloud profile storage

This repository contains the front-end profile sync and the Worker route module.

## Required Cloudflare setup

1. Create an R2 bucket named `vario-pay-profile-photos`.
2. In the existing **VARIO PAY API** Worker, add an R2 binding:
   - Variable name: `PROFILE_PHOTOS`
   - Bucket: `vario-pay-profile-photos`
3. Ensure the Worker already has its existing D1 binding named `DB` and the current `users` and `sessions` tables.
4. Add the module `worker/profile.js` to the existing Worker project. In the existing Worker entry file, import:
   `import { handleProfileRequest } from "./worker/profile.js";`
5. At the beginning of the existing `fetch(request, env, ctx)` handler, before the other API route logic, add:
   `const profileResponse = await handleProfileRequest(request, env); if (profileResponse) return profileResponse;`
6. Deploy the existing Worker.

The route authenticates each request against the existing SHA-256 session token hashes in D1. Each photo is stored under a user-specific R2 key; clients cannot choose another user's key. Only JPEG, PNG, and WebP images up to 1.5 MB are accepted.

## API

- `GET /api/profile` returns the signed-in user's name and profile photo.
- `PUT /api/profile` updates `displayName` and/or `photoDataUrl`.
- `DELETE /api/profile` removes the signed-in user's profile photo.

The website gracefully keeps its local profile if the Worker route or R2 binding has not yet been deployed. Once the Worker route and binding are active, profile names and photos sync across devices.

## Important

Do not replace the existing API Worker with a new Worker script. Merge the route hook into the current Worker so registration, login, logout, and existing API behavior remain intact. Profile storage is not a payment, deposit, withdrawal, or card-issuing integration.
