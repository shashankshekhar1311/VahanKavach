-- =============================================================================
-- VahanKavach — Reset one user's garage to "start afresh"
-- Run in: Supabase Dashboard → SQL Editor (postgres / service role)
-- =============================================================================
--
-- Why you see "opt for Pro":
--   First vehicle = free trial seat.
--   Vehicle #2+ needs Kavach Pro with enough vehicle_qty.
--   Dashboard "PRO 1/1" means that seat is full — adding another plate is blocked.
--
-- This script (for ONE email):
--   • Deletes that user's vehicles (+ challans / entitlements / related rows)
--   • Clears claim lockouts / lookups / RC-negative cache for listed plates
--   • Resets subscriptions so the next Protect is treated as first-vehicle trial
--   • Restores scan credits (default 5) on user_entitlements
--   • Clears contact-warning flags on any leftover rows (none expected)
--
-- PRESERVES: auth.users, profiles (name/phone), payment history rows
-- =============================================================================

DO $$
DECLARE
  -- >>> EDIT THESE <<<
  v_email text := 'YOUR_EMAIL@example.com';
  v_regs text[] := ARRAY[
    'KA05NH0874'
    -- add more plates if needed
  ];
  v_credits integer := 5;

  v_user_id uuid;
  v_norm text;
  v_reg text;
  v_reg_norm text;
  v_vehicle_ids uuid[];
  v_user_vehicle_ids uuid[];
  v_deleted_vehicles integer := 0;
BEGIN
  v_norm := lower(btrim(v_email));
  IF v_norm = '' OR v_norm LIKE '%example.com%' OR v_norm LIKE 'your_email%' THEN
    RAISE EXCEPTION 'Set v_email to the real account email before running';
  END IF;

  SELECT u.id INTO v_user_id
  FROM auth.users AS u
  WHERE lower(u.email) = v_norm
  LIMIT 1;

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'No auth.users row for email % — invite/sign in once first', v_norm;
  END IF;

  -- All vehicles currently owned by this user
  SELECT coalesce(array_agg(v.id), ARRAY[]::uuid[])
  INTO v_user_vehicle_ids
  FROM public.vehicles AS v
  WHERE v.user_id = v_user_id;

  -- Plus any vehicles matching listed regs (even if owned by someone else / orphaned)
  FOREACH v_reg IN ARRAY v_regs
  LOOP
    v_reg_norm := upper(regexp_replace(trim(v_reg), '[^A-Z0-9]', '', 'g'));
    IF length(v_reg_norm) < 6 THEN
      CONTINUE;
    END IF;

    SELECT coalesce(array_agg(v.id), ARRAY[]::uuid[])
    INTO v_vehicle_ids
    FROM public.vehicles AS v
    WHERE v.reg_number = v_reg_norm;

    v_user_vehicle_ids := (
      SELECT coalesce(array_agg(DISTINCT x), ARRAY[]::uuid[])
      FROM unnest(v_user_vehicle_ids || v_vehicle_ids) AS x
    );

    DELETE FROM public.rc_negative_lookups WHERE reg_number = v_reg_norm;
    DELETE FROM public.vehicle_claim_attempts WHERE reg_number = v_reg_norm;
    DELETE FROM public.vehicle_lookups WHERE reg_number = v_reg_norm;
  END LOOP;

  IF cardinality(v_user_vehicle_ids) > 0 THEN
    DELETE FROM public.challans WHERE vehicle_id = ANY (v_user_vehicle_ids);
    DELETE FROM public.vehicle_entitlements WHERE vehicle_id = ANY (v_user_vehicle_ids);
    DELETE FROM public.vehicle_manual_dates WHERE vehicle_id = ANY (v_user_vehicle_ids);
    DELETE FROM public.consent_audit_logs WHERE vehicle_id = ANY (v_user_vehicle_ids);
    DELETE FROM public.puc_alert_dispatches WHERE vehicle_id = ANY (v_user_vehicle_ids);

    DELETE FROM public.vehicles WHERE id = ANY (v_user_vehicle_ids);
    GET DIAGNOSTICS v_deleted_vehicles = ROW_COUNT;
  END IF;

  -- Reset seat / trial subscription so next claim is "vehicle #1" again
  DELETE FROM public.subscriptions WHERE user_id = v_user_id;

  -- Fresh credit wallet (adhoc) — does not invent Pro
  INSERT INTO public.user_entitlements (
    user_id,
    tier,
    scan_credits_balance,
    max_vehicles,
    tier_expires_at
  )
  VALUES (
    v_user_id,
    'adhoc_audit'::public.subscription_tier,
    v_credits,
    5,
    NULL
  )
  ON CONFLICT (user_id) DO UPDATE SET
    tier = 'adhoc_audit'::public.subscription_tier,
    scan_credits_balance = GREATEST(public.user_entitlements.scan_credits_balance, v_credits),
    max_vehicles = GREATEST(COALESCE(public.user_entitlements.max_vehicles, 0), 5),
    tier_expires_at = NULL,
    updated_at = now();

  -- Clear stale Pro flag on profile (live sync uses entitlements; is_pro is legacy UI)
  UPDATE public.profiles
  SET is_pro = false, updated_at = now()
  WHERE id = v_user_id;

  RAISE NOTICE
    'GARAGE RESET OK — email=% user_id=% deleted_vehicles=% credits_floor=%',
    v_norm, v_user_id, v_deleted_vehicles, v_credits;
END $$;

-- Verify (edit email):
-- SELECT u.email, e.tier, e.scan_credits_balance, e.max_vehicles, p.is_pro,
--        (SELECT count(*) FROM public.vehicles v WHERE v.user_id = u.id) AS vehicles
-- FROM auth.users u
-- LEFT JOIN public.user_entitlements e ON e.user_id = u.id
-- LEFT JOIN public.profiles p ON p.id = u.id
-- WHERE lower(u.email) = lower('YOUR_EMAIL@example.com');
