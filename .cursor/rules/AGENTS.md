# VahanKavach — Agent Rules (DPDP / CERT-In / Sovereignty)

Always apply when changing auth, consent, vehicles, challans, Edge Functions, RLS, logging, LLM/ops-agent, or privacy copy.

## Closed in Phase 1 (do not regress)

- Consent **before** any RC/challan attach or serve (including 30-day cache claim).
- Clients: **SELECT-only** on `vehicles` / `challans`; mutations via Edge or `release_owned_vehicle` / service_role.
- `profiles.phone_number` only via `sync_profile_phone_from_auth` (never arbitrary client E.164).
- Staging OTP peek: own Auth phone + secret + `ENVIRONMENT=staging` only.
- Logs/audit/ops: scrub plates/phones; prefer `plateHash`; no chassis last-5 in console.
- LLM: require `OPS_AGENT_LLM_BASE_URL` when key set — never default to foreign hosts.
- Lockout / reject counters: **fail closed** on RPC errors.

## Closed in Phase 2 (do not regress)

- Granular purpose grants + Consent Manager webhook + withdrawal ledger (≥1 year).
- Age assurance: `profiles.age_attested_adult` + `attest_adult_age` + purpose `AGE_18_PLUS_ATTESTATION`.
- CERT-In telemetry: `AUTH_LOGIN` / `AUTH_FAIL` / `RATE_LIMITED`; ICT prune ≥180d; consent/rights events not pruned.
- Invite-only: `app_security_settings` + allowlist + `auth-invite-gate` (not client-only).
- Privacy processors + `docs/BREACH_RESPONSE.md` + `docs/SOVEREIGN_EXIT.md`.

## Closed in Phase 3 audit remediation (do not regress)

- Option C just-in-time consent: Protect = RC/challan only; alerts at Telegram connect; billing at checkout.
- Pre-upstream: `assertGrantedRcLookupConsent` requires GRANTED `AGE_18_PLUS_ATTESTATION` + `VAHAN_RC_LOOKUP` (aliases allowed).
- Checkout requires GRANTED `BILLING`; alert dispatch requires `ALERTS_*`.
- Erasure: `execute_dpdp_user_erasure` anonymizes `orders` / `payments` / `payment_attempts`; deletes operational PII; then Auth delete.
- `audit_logs` append-only via trigger; mutate only with `app.allow_audit_mutate=1` (prune / erasure).
- PII logger: `_shared/logger.ts`; ZeptoMail pinned to `api.zeptomail.in`; Telegram alerts omit names/chassis.
- Gateway: prefer `NEXT_PUBLIC_API_GATEWAY_URL` / `DATA_PLANE_URL`; CSP includes `api.vahankavach.sunrisesoftwares.com`.
- View `dpdp_consent_records` exposes `consent_id` + GRANTED/WITHDRAWN.

## Coding constraints (agents)

- Edge Functions: `supabase/functions/<name>/index.ts`, Deno.serve, Zod, `{ success, data?, error? }`.
- RLS tenant isolation by `auth.uid()`; never grant authenticated INSERT/UPDATE/DELETE on vehicles/challans again.
- Indian reg sanitize: strip separators, uppercase, validate plate regex (incl. BH series where already allowed).
- No full chassis/engine, owner address, or raw provider dumps in DB or client responses.
- Update this file when compliance items ship; keep Phase 1–3 regressions forbidden.
