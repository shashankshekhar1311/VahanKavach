-- Fix: get_effective_subscription_tier was STABLE but calls ensure_user_entitlement
-- (INSERT). PostgREST then rejects Edge POST /rpc/... with HTTP 405, which surfaces
-- as "Internal server error" on Protect / sync-vehicle.
-- Also avoid INSERT-inside-STABLE read-only transaction failures.

CREATE OR REPLACE FUNCTION public.get_effective_subscription_tier(p_user_id uuid)
RETURNS public.subscription_tier
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  row public.user_entitlements;
BEGIN
  row := public.ensure_user_entitlement(p_user_id);

  IF row.tier IN ('pro_annual', 'fleet_pass') THEN
    IF row.tier_expires_at IS NOT NULL AND row.tier_expires_at > now() THEN
      RETURN row.tier;
    END IF;
    RETURN 'free'::public.subscription_tier;
  END IF;

  IF row.tier = 'adhoc_audit' AND row.scan_credits_balance > 0 THEN
    RETURN 'adhoc_audit'::public.subscription_tier;
  END IF;

  -- Free-tier users with leftover scan credits (e.g. beta grants) still count as entitled.
  IF COALESCE(row.scan_credits_balance, 0) > 0 THEN
    RETURN 'adhoc_audit'::public.subscription_tier;
  END IF;

  RETURN 'free'::public.subscription_tier;
END;
$$;

COMMENT ON FUNCTION public.get_effective_subscription_tier(uuid) IS
  'Effective plan for live-sync gating. VOLATILE because it may upsert user_entitlements.';

REVOKE ALL ON FUNCTION public.get_effective_subscription_tier(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_effective_subscription_tier(uuid) TO service_role;
