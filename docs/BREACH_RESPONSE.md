# Breach & incident response (DPDP / CERT-In)

## Goals

- Detect and contain personal-data incidents quickly.
- Notify CERT-In within **6 hours** of awareness (Directions).
- Notify affected Data Principals / Board within **72 hours** where DPDP requires.

## Severity

| Level | Examples | Action |
|-------|----------|--------|
| Sev-1 | Confirmed exfiltration of phones/plates/OTP; service_role leak | Page founders; start clock |
| Sev-2 | Suspected auth abuse, mass claim failures, invite bypass | Investigate ≤1h |
| Sev-3 | Single-user support anomaly | Ticket + audit review |

## Detection signals (in product)

- `audit_logs`: `AUTH_FAIL`, `RATE_LIMITED`, `AUTH_LOGIN`, `ACCOUNT_DELETE`, `CONSENT_WITHDRAW`
- `ops_events` / ops digest: provider error spikes, balance alerts
- Staging OTP peek must never run in production (`ENVIRONMENT≠staging`)

## First hour

1. Preserve evidence: export relevant `audit_logs` / Edge logs; do **not** prune.
2. Rotate compromised secrets (service_role, provider tokens, webhook secrets).
3. Disable risky hooks (`peek-staging-otp`, LLM key) if involved.
4. Open incident channel; assign scribe + lead.

## Notifications

- **CERT-In**: use current CERT-In incident reporting portal/email; include timeline, systems, data categories, containment.
- **DPDP**: assess likelihood of harm; notify Data Protection Board and affected principals with facts, risks, and mitigation.
- Keep a copy of all notices under `consent_withdrawal_events` / offline counsel folder.

## Post-incident

- Root cause + fix PR within 5 business days.
- Update `.cursor/rules/AGENTS.md` if a new non-regression rule is needed.
- Tabletop this runbook at least annually.
