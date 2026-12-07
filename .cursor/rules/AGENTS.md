# VahanKavach — Agent Rules (DPDP / CERT-In / Sovereignty)

Always apply when changing auth, consent, vehicles, challans, Edge Functions, RLS, logging, LLM/ops-agent, or privacy copy.

## Closed in Phase 1 (do not regress)

- Consent **before** any RC/challan attach or serve (including 30-day cache claim).
- Consent purpose/version: `VAHAN_RC_AND_CHALLAN_MONITORING` / `v1.0_2026` only (`_shared/consent.ts` ↔ `apps/web/lib/consent.ts`).
- Clients: **SELECT-only** on `vehicles` / `challans`; mutations via Edge or `release_owned_vehicle` / service_role.
- `profiles.phone_number` only via `sync_profile_phone_from_auth` (never arbitrary client E.164).
- Erasure: call `erase_user_orphans` then owned-row purge; archive consent; redact audit/ops PII.
- Staging OTP peek: own Auth phone + secret + `ENVIRONMENT=staging` only.
- Logs/audit/ops: scrub plates/phones; prefer `plateHash`; no chassis last-5 in console.
- LLM: require `OPS_AGENT_LLM_BASE_URL` when key set — never default to foreign hosts.
- Lockout / reject counters: **fail closed** on RPC errors.

## Closed in Phase 2 (do not regress)

- Granular purpose grants: `consent_purpose_grants` + PROTECT bundle in `_shared/consent.ts` (RC, challan, WA/TG alerts, billing, ops analytics).
- Withdrawal: `withdraw_consent_purpose` RPC + `consent_withdrawal_events` ledger (≥1 year); Edge `consent-manager-webhook` for CM notify/ack.
- Age assurance: `profiles.age_attested_adult` + `attest_adult_age` RPC; `assertAgeAttestedAdult` before Protect; no under-18 profiling.
- CERT-In telemetry: `AUTH_LOGIN` / `AUTH_FAIL` / `RATE_LIMITED` via `record-security-event` + sync-vehicle; ICT prune ≥180d; consent/rights events **never** pruned with ICT cleanup.
- Invite-only: `app_security_settings.invite_only` + `invite_allowlist` + `is_identity_invited` + Edge `auth-invite-gate` + `handle_new_user` raise (not client-only).
- Privacy processor list + breach runbook (`docs/BREACH_RESPONSE.md`) + sovereign exit (`docs/SOVEREIGN_EXIT.md`).

## Still open / ops follow-up

- Wire Auth Hook “Before User Created” → `auth-invite-gate` + `AUTH_HOOK_SECRET` when enabling invite-only.
- Seed `invite_allowlist` (`supabase/scripts/seed_invite_allowlist.sql`) before flipping `invite_only`.
- Orchestrate third-party processor erase where contracts allow (on delete-account).
- Prefer env abstractions (`AUTH_URL`, `DATA_PLANE_URL`, `FUNCTIONS_URL`) when introducing new clients.

## Coding constraints (agents)

- Edge Functions: `supabase/functions/<name>/index.ts`, Deno.serve, Zod, `{ success, data?, error? }`.
- RLS tenant isolation by `auth.uid()`; never grant authenticated INSERT/UPDATE/DELETE on vehicles/challans again.
- Indian reg sanitize: strip separators, uppercase, validate plate regex (incl. BH series where already allowed).
- No full chassis/engine, owner address, or raw provider dumps in DB or client responses.
- Update this file when compliance items ship; keep Phase 1 + Phase 2 regressions forbidden.
