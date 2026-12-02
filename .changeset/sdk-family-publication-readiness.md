---
'@meitheal/contracts': patch
'@meitheal/sdk': patch
'@meitheal/manifest': patch
'@meitheal/schema': patch
'@meitheal/policy': patch
'@meitheal/workflows': patch
'@meitheal/ui-protocol': patch
'@meitheal/ui': patch
---

Document SDK family publication readiness: MIT LICENSE in packed tarballs, exact intra-family pins via `pnpm pack`, integrity manifests (`SHA256SUMS` / `packs.json`), and runner `ACCEPTED_SDK_RANGE` rejection of incompatible SDK versions with structured `UNSUPPORTED_PROTOCOL` errors.
