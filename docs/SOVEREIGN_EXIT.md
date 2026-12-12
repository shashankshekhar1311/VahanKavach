# Sovereign / India exit readiness

## Current coupling

- Supabase Auth, PostgREST, RLS, Edge Functions, Vault, pg_cron
- Cloudflare Pages + Turnstile
- Providers: Surepass / Setu / Deepvue, Razorpay, Telegram, Meta WA, Fast2SMS
- Optional ops LLM via `OPS_AGENT_LLM_BASE_URL` (required; no foreign default)

Storage / Realtime / pgvector are **not** used by the app path.

## Target

Self-hosted Postgres (+ optional pgvector later) and S3-compatible object storage in India (e.g. ap-south-1, E2E, Yotta), with Auth (GoTrue or custom JWT) and Edge workers on Indian VMs.

## Effort (estimate)

- Self-host Supabase stack in India: ~3–5 engineer-weeks
- Full BaaS exit: ~10–14 engineer-weeks (±30%)

## Abstractions already

- Vehicle provider factory (`VEHICLE_PROVIDER=surepass|deepvue|apisathi|mock|setu`)
- Env-driven Supabase URL / anon key / function secrets
- Client gateway: `NEXT_PUBLIC_API_GATEWAY_URL` / `NEXT_PUBLIC_DATA_PLANE_URL` (prefer over raw `*.supabase.co`)
- Consent / erasure RPCs in SQL (`execute_dpdp_user_erasure`, portable with Postgres)
- ZeptoMail India pin (`api.zeptomail.in`) for transactional email egress

## Do not deepen lock-in

- Avoid new Realtime subscriptions or Supabase Storage buckets unless required
- Prefer Edge + RPC over client table writes (already SELECT-only for vehicles/challans)
