---
paths:
  - "src/api/**"
  - "openapi.json"
---

# Rule: API design

New and changed routes follow the shared API standard for every Blue Dots DPG: `docs/standards/api-standard.md` (a copy of the one in signals-dpg; change it there first). Existing routes adopt it as they change.

- **CI:** the `API standard` workflow lints `openapi.json` against `.spectral.yaml` and fails on findings your PR adds, then fails on breaking changes (oasdiff) against the base branch. Regenerate `openapi.json` with `pnpm spec:dump` before pushing. An intended break is listed in `.oasdiff-ignore.txt` with its reason.
- **Add only on `/v1`.** Removing or renaming a field, parameter or route, or making an input required, is breaking: add the new shape beside the old one, and mark the old one deprecated.
- **Errors:** every error goes through `sendProblem` (`src/api/problem.ts`), including the central error and not-found handlers in `server.ts`. The body is RFC 9457 problem details (`application/problem+json`: `type`, `title`, `status`, `detail`, `code`, `request_id`, field errors in `errors[]` as JSON Pointers), with `error` (the upper-case code) and `message` kept beside them. Document error statuses with `PROBLEM_RESPONSE`.
- **Health:** `GET /health/live` and `GET /health/ready` answer the standard health body; `/health` and `/ready` stay for existing probes.
- The Beckn request shape (`context`, `message`) stays until the Exchange.
