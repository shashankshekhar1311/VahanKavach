-- DPDP / security loophole closure:
-- 1) Consent withdraw ledger + preserve evidence on vehicle release
-- 2) Revoke client writes on vehicles / challans (Edge / RPCs only)
-- 3) Lock profiles.phone_number to Auth-synced values
-- 4) release_owned_vehicle RPC with consent withdrawal
-- 5) sync_profile_phone_from_auth RPC
-- 6) Erasure helper for orphan RC cache + PII scrub RPCs

-- ---------------------------------------------------------------------------
-- 1) Consent: withdrawn_at + nullable vehicle_id (SET NULL on vehicle delete)
-- ---------------------------------------------------------------------------

ALTER TABLE public.consent_audit_logs
  ADD COLUMN IF NOT EXISTS withdrawn_at timestamptz;

COMMENT ON COLUMN public.consent_audit_logs.withdrawn_at IS
  'When set, consent is withdrawn. Row retained for DPDP evidence (≥1 year ops policy).';

ALTER TABLE public.consent_audit_logs
  ALTER COLUMN vehicle_id DROP NOT NULL;

ALTER TABLE public.consent_audit_logs
  DROP CONSTRAINT IF EXISTS consent_audit_logs_vehicle_id_fkey;

ALTER TABLE public.consent_audit_logs
  ADD CONSTRAINT consent_audit_logs_vehicle_id_fkey
  FOREIGN KEY (vehicle_id) REFERENCES public.vehicles (id) ON DELETE SET NULL;

-- One active grant per user/vehicle/purpose
CREATE UNIQUE INDEX IF NOT EXISTS consent_audit_logs_active_unique_idx
  ON public.consent_audit_logs (user_id, vehicle_id, purpose)
  WHERE withdrawn_at IS NULL AND vehicle_id IS NOT NULL;

-- Archive table for account erasure (survives auth.users delete)
CREATE TABLE IF NOT EXISTS public.consent_audit_archive (
  id uuid PRIMARY KEY,
  user_id uuid,
  vehicle_id uuid,
  purpose text NOT NULL,
  consent_text_version text NOT NULL,
  ip_address text,
  user_agent text,
  granted_at timestamptz NOT NULL,
  withdrawn_at timestamptz,
  archived_at timestamptz NOT NULL DEFAULT now(),
  archive_reason text NOT NULL DEFAULT 'ACCOUNT_ERASURE'
);

ALTER TABLE public.consent_audit_archive ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS consent_audit_archive_service_role_all ON public.consent_audit_archive;
CREATE POLICY consent_audit_archive_service_role_all
  ON public.consent_audit_archive
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON TABLE public.consent_audit_archive FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.consent_audit_archive TO service_role;

-- Clients may no longer insert consent (Edge/service_role only — closes forge path)
DROP POLICY IF EXISTS consent_audit_logs_owner_insert ON public.consent_audit_logs;
REVOKE INSERT, UPDATE, DELETE ON TABLE public.consent_audit_logs FROM authenticated;
GRANT SELECT ON TABLE public.consent_audit_logs TO authenticated;

-- ---------------------------------------------------------------------------
-- 2) vehicles / challans: authenticated SELECT only
-- ---------------------------------------------------------------------------

DROP POLICY IF EXISTS vehicles_insert_own ON public.vehicles;
DROP POLICY IF EXISTS vehicles_update_own ON public.vehicles;
DROP POLICY IF EXISTS vehicles_delete_own ON public.vehicles;

REVOKE INSERT, UPDATE, DELETE ON TABLE public.vehicles FROM authenticated;
GRANT SELECT ON TABLE public.vehicles TO authenticated;

DROP POLICY IF EXISTS challans_owner_all ON public.challans;
DROP POLICY IF EXISTS challans_owner_select ON public.challans;
DROP POLICY IF EXISTS challans_owner_insert ON public.challans;
DROP POLICY IF EXISTS challans_owner_update ON public.challans;
DROP POLICY IF EXISTS challans_owner_delete ON public.challans;

CREATE POLICY challans_owner_select
  ON public.challans
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.vehicles v
      WHERE v.id = challans.vehicle_id
        AND v.user_id = auth.uid()
    )
  );

REVOKE INSERT, UPDATE, DELETE ON TABLE public.challans FROM authenticated;
GRANT SELECT ON TABLE public.challans TO authenticated;

-- ---------------------------------------------------------------------------
-- 3) profiles.phone_number immutable for clients
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.protect_profile_identity_columns()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  -- Explicit allow-list for SECURITY DEFINER sync RPC / service_role Edge writes.
  IF current_setting('app.allow_phone_sync', true) = '1' THEN
    RETURN NEW;
  END IF;
  IF coalesce(current_setting('request.jwt.claim.role', true), '') = 'service_role' THEN
    RETURN NEW;
  END IF;

  IF tg_op = 'INSERT' THEN
    -- Force phone from auth.users when present (blocks forged insert values).
    NEW.phone_number := (SELECT u.phone FROM auth.users u WHERE u.id = NEW.id);
  ELSIF tg_op = 'UPDATE' THEN
    NEW.phone_number := OLD.phone_number;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS profiles_protect_identity ON public.profiles;
CREATE TRIGGER profiles_protect_identity
  BEFORE INSERT OR UPDATE OF phone_number ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_profile_identity_columns();

-- Authenticated: sync own phone from auth.users only (never arbitrary E.164)
CREATE OR REPLACE FUNCTION public.sync_profile_phone_from_auth()
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  uid uuid := auth.uid();
  auth_phone text;
BEGIN
  IF uid IS NULL THEN
    RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501';
  END IF;

  SELECT u.phone INTO auth_phone FROM auth.users u WHERE u.id = uid;
  IF auth_phone IS NULL OR btrim(auth_phone) = '' THEN
    RETURN NULL;
  END IF;

  PERFORM set_config('app.allow_phone_sync', '1', true);

  UPDATE public.profiles p
  SET phone_number = auth_phone,
      updated_at = now()
  WHERE p.id = uid
    AND (p.phone_number IS NULL OR p.phone_number IS DISTINCT FROM auth_phone);

  RETURN auth_phone;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_profile_phone_from_auth() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_profile_phone_from_auth() TO authenticated;
GRANT EXECUTE ON FUNCTION public.sync_profile_phone_from_auth() TO service_role;

-- ---------------------------------------------------------------------------
-- 4) release_owned_vehicle — withdraw consent then delete garage row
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

  IF p_vehicle_id IS NULL THEN
    RAISE EXCEPTION 'vehicle_id required' USING ERRCODE = '22023';
  END IF;

  -- Withdraw active consents before vehicle row disappears (vehicle_id → NULL via FK).
  UPDATE public.consent_audit_logs c
  SET withdrawn_at = now()
  WHERE c.user_id = uid
    AND c.vehicle_id = p_vehicle_id
    AND c.withdrawn_at IS NULL;

  DELETE FROM public.vehicles v
  WHERE v.id = p_vehicle_id
    AND v.user_id = uid;

  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  IF deleted_count = 0 THEN
    RAISE EXCEPTION 'vehicle not found or not owned' USING ERRCODE = 'P0002';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.release_owned_vehicle(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_owned_vehicle(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.release_owned_vehicle(uuid) TO service_role;

-- ---------------------------------------------------------------------------
-- 5) Erasure helpers (service_role / Edge only)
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
  auth_phone text;
BEGIN
  IF p_user_id IS NULL THEN
    RAISE EXCEPTION 'user_id required';
  END IF;
  -- EXECUTE granted only to service_role (see REVOKE/GRANT below).

  SELECT array_agg(DISTINCT r) INTO regs
  FROM (
    SELECT v.reg_number AS r FROM public.vehicles v WHERE v.user_id = p_user_id
    UNION
    SELECT l.reg_number FROM public.vehicle_lookups l WHERE l.user_id = p_user_id
    UNION
    SELECT a.reg_number FROM public.vehicle_claim_attempts a WHERE a.user_id = p_user_id
  ) s;

  regs := coalesce(regs, ARRAY[]::text[]);

  -- Archive consent evidence before operational delete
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

  -- Orphan unowned RC cache rows this principal ever touched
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

  -- Redact residual PII in audit / ops (retain row for CERT-In window)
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

-- ---------------------------------------------------------------------------
-- 6) Grandfather active garage vehicles with durable consent (no refresh lockout)
-- ---------------------------------------------------------------------------

INSERT INTO public.consent_audit_logs (
  user_id,
  vehicle_id,
  purpose,
  consent_text_version,
  granted_at
)
SELECT
  v.user_id,
  v.id,
  'VAHAN_RC_AND_CHALLAN_MONITORING',
  'v1.0_2026',
  coalesce(v.created_at, now())
FROM public.vehicles v
WHERE v.user_id IS NOT NULL
  AND coalesce(v.is_verified_owner, false) = true
  AND NOT EXISTS (
    SELECT 1
    FROM public.consent_audit_logs c
    WHERE c.user_id = v.user_id
      AND c.vehicle_id = v.id
      AND c.purpose = 'VAHAN_RC_AND_CHALLAN_MONITORING'
      AND c.withdrawn_at IS NULL
  );
