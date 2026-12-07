-- =============================================================================
-- VahanKavach — Clear cached RC / chassis lockouts for one registration
-- Run in: Supabase Dashboard → SQL Editor (as postgres / service role)
-- =============================================================================
--
-- Clears for a single plate (edit v_reg below):
--   • public.vehicles (+ CASCADE children: challans, vehicle_entitlements,
--     vehicle_manual_dates, consent_audit_logs, puc_alert_dispatches)
--   • public.rc_negative_lookups          (24h "RC not found" cache)
--   • public.vehicle_claim_attempts       (3-strike / 15-min chassis lockout)
--   • public.vehicle_lookups              (daily quota audit rows for that plate)
--
-- PRESERVES:
--   auth.users, public.profiles, public.user_entitlements (scan credits),
--   public.payments / orders / subscriptions
--
-- Idempotent: safe to re-run; missing rows are a no-op.
-- =============================================================================

DO $$
DECLARE
  -- >>> EDIT THIS <<<  Normalize like the app: strip spaces/hyphens, uppercase.
  v_reg text := upper(regexp_replace(trim('KA01AB1234'), '[^A-Z0-9]', '', 'g'));

  v_vehicle_ids uuid[];
  v_deleted_vehicles integer := 0;
  v_deleted_negative integer := 0;
  v_deleted_attempts integer := 0;
  v_deleted_lookups integer := 0;
BEGIN
  IF v_reg IS NULL OR length(v_reg) < 6 THEN
    RAISE EXCEPTION 'v_reg looks invalid: %', v_reg;
  END IF;

  SELECT coalesce(array_agg(v.id), ARRAY[]::uuid[])
  INTO v_vehicle_ids
  FROM public.vehicles AS v
  WHERE v.reg_number = v_reg;

  -- Explicit child cleanup (most already ON DELETE CASCADE from vehicles).
  IF cardinality(v_vehicle_ids) > 0 THEN
    DELETE FROM public.challans WHERE vehicle_id = ANY (v_vehicle_ids);
    DELETE FROM public.vehicle_entitlements WHERE vehicle_id = ANY (v_vehicle_ids);
    DELETE FROM public.vehicle_manual_dates WHERE vehicle_id = ANY (v_vehicle_ids);
    DELETE FROM public.consent_audit_logs WHERE vehicle_id = ANY (v_vehicle_ids);
    DELETE FROM public.puc_alert_dispatches WHERE vehicle_id = ANY (v_vehicle_ids);

    DELETE FROM public.vehicles WHERE id = ANY (v_vehicle_ids);
    GET DIAGNOSTICS v_deleted_vehicles = ROW_COUNT;
  END IF;

  DELETE FROM public.rc_negative_lookups WHERE reg_number = v_reg;
  GET DIAGNOSTICS v_deleted_negative = ROW_COUNT;

  DELETE FROM public.vehicle_claim_attempts WHERE reg_number = v_reg;
  GET DIAGNOSTICS v_deleted_attempts = ROW_COUNT;

  DELETE FROM public.vehicle_lookups WHERE reg_number = v_reg;
  GET DIAGNOSTICS v_deleted_lookups = ROW_COUNT;

  RAISE NOTICE
    'CACHE CLEAR OK — reg=% vehicles=% negative=% claim_attempts=% lookups=% (credits untouched)',
    v_reg,
    v_deleted_vehicles,
    v_deleted_negative,
    v_deleted_attempts,
    v_deleted_lookups;
END $$;

-- Optional verification:
-- SELECT * FROM public.vehicles WHERE reg_number = 'KA01AB1234';
-- SELECT * FROM public.rc_negative_lookups WHERE reg_number = 'KA01AB1234';
-- SELECT * FROM public.vehicle_claim_attempts WHERE reg_number = 'KA01AB1234';

-- -----------------------------------------------------------------------------
-- OPTIONAL: wipe ALL test vehicle rows (DANGEROUS — leave commented out)
-- Does NOT touch auth.users / profiles / user_entitlements scan credits.
-- -----------------------------------------------------------------------------
-- DO $$
-- BEGIN
--   DELETE FROM public.vehicle_claim_attempts;
--   DELETE FROM public.rc_negative_lookups;
--   DELETE FROM public.vehicle_lookups;
--   DELETE FROM public.challans;
--   DELETE FROM public.vehicle_entitlements;
--   DELETE FROM public.vehicle_manual_dates;
--   DELETE FROM public.consent_audit_logs;
--   DELETE FROM public.puc_alert_dispatches;
--   DELETE FROM public.vehicles;
--   RAISE NOTICE 'WIPED all vehicle cache / garage / lockout rows (credits preserved)';
-- END $$;
