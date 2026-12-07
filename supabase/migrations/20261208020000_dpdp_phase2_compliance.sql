-- DPDP Phase 2: granular consent, age attestation, invite allowlist,
-- Consent Manager withdrawal ledger, 1-year consent retention, AUTH event types.

-- ---------------------------------------------------------------------------
-- 1) App security settings (invite-only server flag)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.app_security_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  invite_only boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.app_security_settings (singleton, invite_only)
VALUES (true, false)
ON CONFLICT (singleton) DO NOTHING;

ALTER TABLE public.app_security_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS app_security_settings_service_role_all ON public.app_security_settings;
CREATE POLICY app_security_settings_service_role_all
  ON public.app_security_settings
  FOR ALL TO service_role
  USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.app_security_settings FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.app_security_settings TO service_role;
-- Authenticated may read invite_only flag (UI banner); cannot flip it.
GRANT SELECT ON TABLE public.app_security_settings TO authenticated;

DROP POLICY IF EXISTS app_security_settings_authenticated_select ON public.app_security_settings;
CREATE POLICY app_security_settings_authenticated_select
  ON public.app_security_settings
  FOR SELECT TO authenticated
  USING (true);

-- ---------------------------------------------------------------------------
-- 2) Invite allowlist (email and/or phone)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.invite_allowlist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text,
  phone text,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT invite_allowlist_has_identity CHECK (
    email IS NOT NULL OR phone IS NOT NULL
  ),
  CONSTRAINT invite_allowlist_email_lower CHECK (
    email IS NULL OR email = lower(email)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS invite_allowlist_email_uidx
  ON public.invite_allowlist (email) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS invite_allowlist_phone_uidx
  ON public.invite_allowlist (phone) WHERE phone IS NOT NULL;

ALTER TABLE public.invite_allowlist ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS invite_allowlist_service_role_all ON public.invite_allowlist;
CREATE POLICY invite_allowlist_service_role_all
  ON public.invite_allowlist
  FOR ALL TO service_role
  USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.invite_allowlist FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.invite_allowlist TO service_role;

CREATE OR REPLACE FUNCTION public.is_identity_invited(
  p_email text DEFAULT NULL,
  p_phone text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  enforced boolean;
  email_n text;
  phone_n text;
BEGIN
  SELECT s.invite_only INTO enforced
  FROM public.app_security_settings s
  WHERE s.singleton
  LIMIT 1;

  IF coalesce(enforced, false) = false THEN
    RETURN true;
  END IF;

  email_n := NULLIF(lower(btrim(coalesce(p_email, ''))), '');
  phone_n := NULLIF(regexp_replace(coalesce(p_phone, ''), '\D', '', 'g'), '');
  IF phone_n IS NOT NULL AND length(phone_n) = 12 AND left(phone_n, 2) = '91' THEN
    phone_n := right(phone_n, 10);
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM public.invite_allowlist a
    WHERE (email_n IS NOT NULL AND a.email = email_n)
       OR (phone_n IS NOT NULL AND regexp_replace(coalesce(a.phone, ''), '\D', '', 'g') IN (phone_n, '91' || phone_n))
  );
END;
$$;

REVOKE ALL ON FUNCTION public.is_identity_invited(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_identity_invited(text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.is_identity_invited(text, text) TO authenticated;

-- Block new auth users when invite-only and not allowlisted
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  allowed boolean;
  meta_phone text;
BEGIN
  meta_phone := NULLIF(NEW.raw_user_meta_data ->> 'phone_number', '');
  allowed := public.is_identity_invited(NEW.email, coalesce(NEW.phone, meta_phone));

  IF NOT allowed THEN
    RAISE EXCEPTION 'INVITE_ONLY: this email/phone is not on the beta allowlist'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.profiles (id, phone_number, full_name)
  VALUES (
    NEW.id,
    NULLIF(NEW.phone, ''),
    NULLIF(
      COALESCE(
        NEW.raw_user_meta_data ->> 'full_name',
        NEW.raw_user_meta_data ->> 'name'
      ),
      ''
    )
  )
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$$;

GRANT EXECUTE ON FUNCTION public.handle_new_user() TO supabase_auth_admin;

-- ---------------------------------------------------------------------------
-- 3) Age attestation (18+)
-- ---------------------------------------------------------------------------

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS age_attested_adult boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS age_attested_at timestamptz;

COMMENT ON COLUMN public.profiles.age_attested_adult IS
  'User attested they are 18+. Required before Protect / personal data processing.';
COMMENT ON COLUMN public.profiles.age_attested_at IS
  'When age_attested_adult was set true.';

-- Clients cannot flip attestation except via RPC
CREATE OR REPLACE FUNCTION public.protect_profile_age_columns()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF current_setting('app.allow_age_attest', true) = '1' THEN
    RETURN NEW;
  END IF;
  IF coalesce(current_setting('request.jwt.claim.role', true), '') = 'service_role' THEN
    RETURN NEW;
  END IF;
  IF tg_op = 'UPDATE' THEN
    NEW.age_attested_adult := OLD.age_attested_adult;
    NEW.age_attested_at := OLD.age_attested_at;
  ELSIF tg_op = 'INSERT' THEN
    NEW.age_attested_adult := false;
    NEW.age_attested_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS profiles_protect_age ON public.profiles;
CREATE TRIGGER profiles_protect_age
  BEFORE INSERT OR UPDATE OF age_attested_adult, age_attested_at ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_profile_age_columns();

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

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.attest_adult_age() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.attest_adult_age() TO authenticated;

-- Grandfather existing beta accounts (already onboarded adults).
UPDATE public.profiles
SET
  age_attested_adult = true,
  age_attested_at = coalesce(age_attested_at, now())
WHERE age_attested_adult = false;

-- ---------------------------------------------------------------------------
-- 4) Granular account-level consent grants + Consent Manager ledger
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.consent_purpose_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- SET NULL so grants survive auth.users delete (1y consent evidence)
  user_id uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  purpose text NOT NULL,
  consent_text_version text NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  withdrawn_at timestamptz,
  source text NOT NULL DEFAULT 'USER_UI',
  CONSTRAINT consent_purpose_grants_purpose_check CHECK (
    purpose IN (
      'RC_FULL_LOOKUP',
      'CHALLAN_MONITORING',
      'ALERTS_TELEGRAM',
      'ALERTS_WHATSAPP',
      'BILLING',
      'OPS_ANALYTICS',
      'VAHAN_RC_AND_CHALLAN_MONITORING'
    )
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS consent_purpose_grants_active_uidx
  ON public.consent_purpose_grants (user_id, purpose)
  WHERE withdrawn_at IS NULL;

CREATE INDEX IF NOT EXISTS consent_purpose_grants_user_idx
  ON public.consent_purpose_grants (user_id, granted_at DESC);

ALTER TABLE public.consent_purpose_grants ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS consent_purpose_grants_owner_select ON public.consent_purpose_grants;
CREATE POLICY consent_purpose_grants_owner_select
  ON public.consent_purpose_grants
  FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS consent_purpose_grants_service_role_all ON public.consent_purpose_grants;
CREATE POLICY consent_purpose_grants_service_role_all
  ON public.consent_purpose_grants
  FOR ALL TO service_role
  USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.consent_purpose_grants FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.consent_purpose_grants TO authenticated;
GRANT ALL ON TABLE public.consent_purpose_grants TO service_role;

CREATE TABLE IF NOT EXISTS public.consent_withdrawal_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  purpose text,
  vehicle_id uuid,
  principal_ref text,
  source text NOT NULL,
  request_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS consent_withdrawal_events_created_idx
  ON public.consent_withdrawal_events (created_at DESC);

ALTER TABLE public.consent_withdrawal_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS consent_withdrawal_events_service_role_all ON public.consent_withdrawal_events;
CREATE POLICY consent_withdrawal_events_service_role_all
  ON public.consent_withdrawal_events
  FOR ALL TO service_role
  USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.consent_withdrawal_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.consent_withdrawal_events TO service_role;

-- Withdraw helper used by release + Consent Manager webhook
CREATE OR REPLACE FUNCTION public.withdraw_consent_purpose(
  p_user_id uuid,
  p_purpose text,
  p_source text DEFAULT 'USER',
  p_vehicle_id uuid DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  n integer := 0;
  m integer := 0;
BEGIN
  UPDATE public.consent_purpose_grants g
  SET withdrawn_at = now()
  WHERE g.user_id = p_user_id
    AND g.purpose = p_purpose
    AND g.withdrawn_at IS NULL;
  GET DIAGNOSTICS n = ROW_COUNT;

  IF p_purpose IN ('VAHAN_RC_AND_CHALLAN_MONITORING', 'RC_FULL_LOOKUP', 'CHALLAN_MONITORING') THEN
    UPDATE public.consent_audit_logs c
    SET withdrawn_at = coalesce(c.withdrawn_at, now())
    WHERE c.user_id = p_user_id
      AND c.withdrawn_at IS NULL
      AND (
        c.purpose = p_purpose
        OR c.purpose = 'VAHAN_RC_AND_CHALLAN_MONITORING'
      )
      AND (
        (p_vehicle_id IS NOT NULL AND c.vehicle_id = p_vehicle_id)
        OR (p_vehicle_id IS NULL)
      );
    GET DIAGNOSTICS m = ROW_COUNT;
  END IF;

  INSERT INTO public.consent_withdrawal_events (
    user_id, purpose, vehicle_id, source, request_payload
  ) VALUES (
    p_user_id, p_purpose, p_vehicle_id, p_source,
    jsonb_build_object('grants', n, 'vehicleConsents', m)
  );

  RETURN n + m;
END;
$$;

REVOKE ALL ON FUNCTION public.withdraw_consent_purpose(uuid, text, text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.withdraw_consent_purpose(uuid, text, text, uuid)
  TO service_role;

-- Authenticated self-withdraw for notification/billing purposes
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
    'ALERTS_TELEGRAM', 'ALERTS_WHATSAPP', 'BILLING', 'OPS_ANALYTICS'
  ) THEN
    RAISE EXCEPTION 'purpose not self-service' USING ERRCODE = '22023';
  END IF;
  RETURN public.withdraw_consent_purpose(uid, p_purpose, 'USER_UI', NULL);
END;
$$;

REVOKE ALL ON FUNCTION public.withdraw_my_consent_purpose(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.withdraw_my_consent_purpose(text) TO authenticated;

-- ---------------------------------------------------------------------------
-- 5) Consent retention: never prune archive; CERT-In prune skips consent events
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.prune_audit_logs_beyond_retention()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  deleted_count integer;
BEGIN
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

COMMENT ON FUNCTION public.prune_audit_logs_beyond_retention() IS
  'CERT-In: prune ICT logs older than 180d; retain consent/rights/erasure events.';

-- ---------------------------------------------------------------------------
-- 6) Update release_owned_vehicle to log withdrawal event
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.release_owned_vehicle(p_vehicle_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  uid uuid := auth.uid();
  deleted_count integer;
BEGIN
  IF uid IS NULL THEN
    RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501';
  END IF;

  PERFORM public.withdraw_consent_purpose(
    uid,
    'VAHAN_RC_AND_CHALLAN_MONITORING',
    'VEHICLE_RELEASE',
    p_vehicle_id
  );

  DELETE FROM public.vehicles v
  WHERE v.id = p_vehicle_id
    AND v.user_id = uid;

  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  IF deleted_count = 0 THEN
    RAISE EXCEPTION 'vehicle not found or not owned' USING ERRCODE = 'P0002';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 7) On erasure: withdraw every purpose grant (rows retained via ON DELETE SET NULL)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.erase_user_orphans(p_user_id uuid)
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
  redacted_audits integer := 0;
  redacted_ops integer := 0;
  withdrawn_grants integer := 0;
  auth_phone text;
  purpose_row record;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id required';
  END IF;

  SELECT array_agg(DISTINCT r) INTO regs
  FROM (
    SELECT v.reg_number AS r FROM public.vehicles v WHERE v.user_id = p_user_id
    UNION
    SELECT l.reg_number FROM public.vehicle_lookups l WHERE l.user_id = p_user_id
    UNION
    SELECT a.reg_number FROM public.vehicle_claim_attempts a WHERE a.user_id = p_user_id
  ) s;

  regs := coalesce(regs, ARRAY[]::text[]);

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
  WHERE user_id = p_user_id
    AND withdrawn_at IS NULL;

  FOR purpose_row IN
    SELECT DISTINCT g.purpose
    FROM public.consent_purpose_grants g
    WHERE g.user_id = p_user_id
      AND g.withdrawn_at IS NULL
  LOOP
    withdrawn_grants := withdrawn_grants + public.withdraw_consent_purpose(
      p_user_id, purpose_row.purpose, 'ACCOUNT_ERASURE', NULL
    );
  END LOOP;

  IF cardinality(regs) > 0 THEN
    DELETE FROM public.vehicles v
    WHERE v.user_id IS NULL
      AND v.reg_number = ANY (regs);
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
      'erased', true,
      'at', now(),
      'reason', 'ACCOUNT_ERASURE'
    ),
    ip_address = NULL,
    user_agent = NULL
  WHERE a.user_id = p_user_id;
  GET DIAGNOSTICS redacted_audits = ROW_COUNT;

  UPDATE public.ops_events e
  SET
    metadata = jsonb_build_object(
      'erased', true,
      'at', now(),
      'reason', 'ACCOUNT_ERASURE'
    )
  WHERE e.user_id = p_user_id;
  GET DIAGNOSTICS redacted_ops = ROW_COUNT;

  RETURN jsonb_build_object(
    'archivedConsents', archived_consents,
    'withdrawnPurposeGrants', withdrawn_grants,
    'orphanVehiclesDeleted', orphan_vehicles,
    'stagingOtpsDeleted', staging_otps,
    'auditsRedacted', redacted_audits,
    'opsRedacted', redacted_ops,
    'regsTouched', coalesce(array_length(regs, 1), 0)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.erase_user_orphans(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.erase_user_orphans(uuid) TO service_role;
