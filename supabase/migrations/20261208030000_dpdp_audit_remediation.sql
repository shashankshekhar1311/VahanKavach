-- DPDP / CERT-In audit remediation (Part A/B gaps):
-- - Financial anonymization (orders/payments/payment_attempts survive erasure)
-- - execute_dpdp_user_erasure transactional purge
-- - audit_logs immutability (guarded bypass for prune + erasure)
-- - Purpose codes: AGE_18_PLUS_ATTESTATION, VAHAN_RC_LOOKUP, ALERTS_EMAIL
-- - attest_adult_age also grants AGE_18_PLUS_ATTESTATION purpose

-- ---------------------------------------------------------------------------
-- 1) Financial FKs: SET NULL so tax ledgers survive auth/profile delete
-- ---------------------------------------------------------------------------

ALTER TABLE public.orders
  ALTER COLUMN user_id DROP NOT NULL;

ALTER TABLE public.orders
  DROP CONSTRAINT IF EXISTS orders_user_id_fkey;

ALTER TABLE public.orders
  ADD CONSTRAINT orders_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES auth.users (id) ON DELETE SET NULL;

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS erased_at timestamptz;

ALTER TABLE public.payments
  ALTER COLUMN user_id DROP NOT NULL;

ALTER TABLE public.payments
  DROP CONSTRAINT IF EXISTS payments_user_id_fkey;

ALTER TABLE public.payments
  ADD CONSTRAINT payments_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES auth.users (id) ON DELETE SET NULL;

ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS erased_at timestamptz;

ALTER TABLE public.payment_attempts
  ALTER COLUMN user_id DROP NOT NULL;

ALTER TABLE public.payment_attempts
  DROP CONSTRAINT IF EXISTS payment_attempts_user_id_fkey;

ALTER TABLE public.payment_attempts
  ADD CONSTRAINT payment_attempts_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES public.profiles (id) ON DELETE SET NULL;

ALTER TABLE public.payment_attempts
  ADD COLUMN IF NOT EXISTS erased_at timestamptz;

COMMENT ON COLUMN public.orders.erased_at IS
  'Set when principal erased; row retained for tax/chargeback (DPDP §8(7) carve-out).';
COMMENT ON COLUMN public.payments.erased_at IS
  'Set when principal erased; row retained for tax/chargeback.';
COMMENT ON COLUMN public.payment_attempts.erased_at IS
  'Set when principal erased; PII scrubbed, gateway ids retained.';

-- ---------------------------------------------------------------------------
-- 2) Expand consent purpose codes
-- ---------------------------------------------------------------------------

ALTER TABLE public.consent_purpose_grants
  DROP CONSTRAINT IF EXISTS consent_purpose_grants_purpose_check;

ALTER TABLE public.consent_purpose_grants
  ADD CONSTRAINT consent_purpose_grants_purpose_check CHECK (
    purpose IN (
      'AGE_18_PLUS_ATTESTATION',
      'VAHAN_RC_LOOKUP',
      'RC_FULL_LOOKUP',
      'CHALLAN_MONITORING',
      'ALERTS_TELEGRAM',
      'ALERTS_WHATSAPP',
      'ALERTS_EMAIL',
      'BILLING',
      'OPS_ANALYTICS',
      'VAHAN_RC_AND_CHALLAN_MONITORING'
    )
  );

-- status convenience view for Consent Manager interoperability (RLS via invoker)
CREATE OR REPLACE VIEW public.dpdp_consent_records
WITH (security_invoker = true)
AS
SELECT
  g.id AS consent_id,
  g.user_id,
  g.purpose AS purpose_code,
  g.consent_text_version AS notice_version,
  CASE
    WHEN g.withdrawn_at IS NULL THEN 'GRANTED'
    ELSE 'WITHDRAWN'
  END AS status,
  g.granted_at,
  g.withdrawn_at,
  g.source
FROM public.consent_purpose_grants g;

COMMENT ON VIEW public.dpdp_consent_records IS
  'DPDP interoperable projection of purpose grants (consent_id + GRANTED/WITHDRAWN).';

REVOKE ALL ON TABLE public.dpdp_consent_records FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.dpdp_consent_records TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3) Age attest also writes AGE_18_PLUS_ATTESTATION purpose grant
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.attest_adult_age()
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  uid uuid := auth.uid();
BEGIN
  IF uid IS NULL THEN
    RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501';
  END IF;

  PERFORM set_config('app.allow_age_attest', '1', true);

  UPDATE public.profiles
  SET
    age_attested_adult = true,
    age_attested_at = coalesce(age_attested_at, now()),
    updated_at = now()
  WHERE id = uid;

  INSERT INTO public.consent_purpose_grants (
    user_id, purpose, consent_text_version, source
  )
  SELECT uid, 'AGE_18_PLUS_ATTESTATION', 'v1.0_2026', 'AGE_ATTEST_RPC'
  WHERE NOT EXISTS (
    SELECT 1 FROM public.consent_purpose_grants g
    WHERE g.user_id = uid
      AND g.purpose = 'AGE_18_PLUS_ATTESTATION'
      AND g.withdrawn_at IS NULL
  );

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.attest_adult_age() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.attest_adult_age() TO authenticated;

-- Backfill age purpose for already-attested profiles
INSERT INTO public.consent_purpose_grants (
  user_id, purpose, consent_text_version, source
)
SELECT p.id, 'AGE_18_PLUS_ATTESTATION', 'v1.0_2026', 'BACKFILL'
FROM public.profiles p
WHERE p.age_attested_adult = true
  AND NOT EXISTS (
    SELECT 1 FROM public.consent_purpose_grants g
    WHERE g.user_id = p.id
      AND g.purpose = 'AGE_18_PLUS_ATTESTATION'
      AND g.withdrawn_at IS NULL
  );

-- Self-service withdraw: allow alert + billing + email
CREATE OR REPLACE FUNCTION public.withdraw_my_consent_purpose(p_purpose text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  uid uuid := auth.uid();
BEGIN
  IF uid IS NULL THEN
    RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501';
  END IF;
  IF p_purpose NOT IN (
    'ALERTS_TELEGRAM', 'ALERTS_WHATSAPP', 'ALERTS_EMAIL',
    'BILLING', 'OPS_ANALYTICS'
  ) THEN
    RAISE EXCEPTION 'purpose not self-service' USING ERRCODE = '22023';
  END IF;
  RETURN public.withdraw_consent_purpose(uid, p_purpose, 'USER_UI', NULL);
END;
$$;

REVOKE ALL ON FUNCTION public.withdraw_my_consent_purpose(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.withdraw_my_consent_purpose(text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 4) audit_logs immutability (bypass via app.allow_audit_mutate = 1)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.enforce_audit_logs_immutable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF current_setting('app.allow_audit_mutate', true) = '1' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'audit_logs are append-only (CERT-In / DPDP)'
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS audit_logs_immutable ON public.audit_logs;
CREATE TRIGGER audit_logs_immutable
  BEFORE UPDATE OR DELETE ON public.audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_audit_logs_immutable();

CREATE OR REPLACE FUNCTION public.prune_audit_logs_beyond_retention()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  deleted_count integer;
BEGIN
  PERFORM set_config('app.allow_audit_mutate', '1', true);

  DELETE FROM public.audit_logs
  WHERE created_at < (now() - interval '180 days')
    AND event_type NOT IN (
      'CONSENT_GRANT',
      'CONSENT_WITHDRAW',
      'ERASURE_REQUEST',
      'ACCOUNT_DELETE',
      'AGE_ATTEST'
    );

  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5) execute_dpdp_user_erasure — transactional app-data purge + anonymize
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.execute_dpdp_user_erasure(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  regs text[];
  orphan_vehicles integer := 0;
  staging_otps integer := 0;
  archived_consents integer := 0;
  withdrawn_grants integer := 0;
  anon_orders integer := 0;
  anon_payments integer := 0;
  anon_attempts integer := 0;
  redacted_audits integer := 0;
  redacted_ops integer := 0;
  auth_phone text;
  purpose_row record;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id required';
  END IF;

  PERFORM set_config('app.allow_audit_mutate', '1', true);

  SELECT array_agg(DISTINCT r) INTO regs
  FROM (
    SELECT v.reg_number AS r FROM public.vehicles v WHERE v.user_id = p_user_id
    UNION
    SELECT l.reg_number FROM public.vehicle_lookups l WHERE l.user_id = p_user_id
    UNION
    SELECT a.reg_number FROM public.vehicle_claim_attempts a WHERE a.user_id = p_user_id
  ) s;
  regs := coalesce(regs, ARRAY[]::text[]);

  -- Archive consent evidence
  INSERT INTO public.consent_audit_archive (
    id, user_id, vehicle_id, purpose, consent_text_version,
    ip_address, user_agent, granted_at, withdrawn_at, archive_reason
  )
  SELECT
    c.id, c.user_id, c.vehicle_id, c.purpose, c.consent_text_version,
    c.ip_address, c.user_agent, c.granted_at,
    coalesce(c.withdrawn_at, now()),
    'ACCOUNT_ERASURE'
  FROM public.consent_audit_logs c
  WHERE c.user_id = p_user_id
  ON CONFLICT (id) DO NOTHING;
  GET DIAGNOSTICS archived_consents = ROW_COUNT;

  UPDATE public.consent_audit_logs
  SET withdrawn_at = coalesce(withdrawn_at, now())
  WHERE user_id = p_user_id AND withdrawn_at IS NULL;

  FOR purpose_row IN
    SELECT DISTINCT g.purpose
    FROM public.consent_purpose_grants g
    WHERE g.user_id = p_user_id AND g.withdrawn_at IS NULL
  LOOP
    withdrawn_grants := withdrawn_grants + public.withdraw_consent_purpose(
      p_user_id, purpose_row.purpose, 'ACCOUNT_ERASURE', NULL
    );
  END LOOP;

  -- Anonymize financial / tax ledgers (retain amounts + gateway ids)
  UPDATE public.orders
  SET
    user_id = NULL,
    erased_at = coalesce(erased_at, now()),
    razorpay_signature = NULL
  WHERE user_id = p_user_id;
  GET DIAGNOSTICS anon_orders = ROW_COUNT;

  UPDATE public.payments
  SET
    user_id = NULL,
    erased_at = coalesce(erased_at, now()),
    provider_signature = NULL,
    metadata = jsonb_build_object('erased', true, 'at', now())
  WHERE user_id = p_user_id;
  GET DIAGNOSTICS anon_payments = ROW_COUNT;

  UPDATE public.payment_attempts
  SET
    user_id = NULL,
    erased_at = coalesce(erased_at, now()),
    portal_url = NULL,
    metadata = jsonb_build_object('erased', true, 'at', now())
  WHERE user_id = p_user_id;
  GET DIAGNOSTICS anon_attempts = ROW_COUNT;

  -- Operational deletes
  DELETE FROM public.consent_audit_logs WHERE user_id = p_user_id;
  DELETE FROM public.vehicle_claim_attempts WHERE user_id = p_user_id;
  DELETE FROM public.vehicle_lookups WHERE user_id = p_user_id;
  DELETE FROM public.vehicle_entitlements WHERE user_id = p_user_id;
  DELETE FROM public.subscriptions WHERE user_id = p_user_id;
  DELETE FROM public.user_entitlements WHERE user_id = p_user_id;
  DELETE FROM public.vehicle_manual_dates WHERE user_id = p_user_id;
  DELETE FROM public.vehicles WHERE user_id = p_user_id;

  IF cardinality(regs) > 0 THEN
    DELETE FROM public.vehicles v
    WHERE v.user_id IS NULL AND v.reg_number = ANY (regs);
    GET DIAGNOSTICS orphan_vehicles = ROW_COUNT;

    DELETE FROM public.rc_negative_lookups n
    WHERE n.reg_number = ANY (regs);
  END IF;

  SELECT u.phone INTO auth_phone FROM auth.users u WHERE u.id = p_user_id;
  IF auth_phone IS NOT NULL THEN
    DELETE FROM public.staging_otp_inbox s
    WHERE s.phone = regexp_replace(auth_phone, '\D', '', 'g')
       OR s.phone = right(regexp_replace(auth_phone, '\D', '', 'g'), 10);
    GET DIAGNOSTICS staging_otps = ROW_COUNT;
  END IF;

  UPDATE public.audit_logs a
  SET
    request_payload = jsonb_build_object(
      'erased', true, 'at', now(), 'reason', 'ACCOUNT_ERASURE'
    ),
    ip_address = NULL,
    user_agent = NULL
  WHERE a.user_id = p_user_id;
  GET DIAGNOSTICS redacted_audits = ROW_COUNT;

  UPDATE public.ops_events e
  SET metadata = jsonb_build_object(
    'erased', true, 'at', now(), 'reason', 'ACCOUNT_ERASURE'
  )
  WHERE e.user_id = p_user_id;
  GET DIAGNOSTICS redacted_ops = ROW_COUNT;

  DELETE FROM public.profiles WHERE id = p_user_id;

  RETURN jsonb_build_object(
    'archivedConsents', archived_consents,
    'withdrawnPurposeGrants', withdrawn_grants,
    'anonymizedOrders', anon_orders,
    'anonymizedPayments', anon_payments,
    'anonymizedPaymentAttempts', anon_attempts,
    'orphanVehiclesDeleted', orphan_vehicles,
    'stagingOtpsDeleted', staging_otps,
    'auditsRedacted', redacted_audits,
    'opsRedacted', redacted_ops,
    'regsTouched', coalesce(array_length(regs, 1), 0)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.execute_dpdp_user_erasure(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.execute_dpdp_user_erasure(uuid) TO service_role;

-- Keep erase_user_orphans as thin wrapper for older callers
CREATE OR REPLACE FUNCTION public.erase_user_orphans(p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Full erasure path prefers execute_dpdp_user_erasure; orphans helper
  -- remains for partial cache cleanup. Delegate to full function.
  RETURN public.execute_dpdp_user_erasure(p_user_id);
END;
$$;

REVOKE ALL ON FUNCTION public.erase_user_orphans(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.erase_user_orphans(uuid) TO service_role;
