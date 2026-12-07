-- VahanKavach Founder Ops Agent — metrics schema, RPCs, rollup + digest cron.
--
-- Digest / rollup Edge calls reuse vault secrets from Module 4:
--   puc_alert_edge_base_url, service_role_key
--
-- Manual tests:
--   SELECT public.ops_rollup_day((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date - 1);
--   SELECT public.ops_summary(CURRENT_DATE - 7, CURRENT_DATE);
--   SELECT public.dispatch_ops_digest();

CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;
CREATE EXTENSION IF NOT EXISTS supabase_vault WITH SCHEMA vault;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.ops_admin_allowlist (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label text NOT NULL DEFAULT 'founder',
  phone_e164 text,
  telegram_chat_id text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ops_admin_allowlist_has_identity CHECK (
    phone_e164 IS NOT NULL OR telegram_chat_id IS NOT NULL
  ),
  CONSTRAINT ops_admin_allowlist_phone_format CHECK (
    phone_e164 IS NULL OR phone_e164 ~ '^\+[1-9][0-9]{7,14}$'
  )
);

COMMENT ON TABLE public.ops_admin_allowlist IS
  'Founder-only allowlist for the ops agent (WhatsApp E.164 and/or Telegram chat id).';

CREATE UNIQUE INDEX IF NOT EXISTS ops_admin_allowlist_phone_uidx
  ON public.ops_admin_allowlist (phone_e164)
  WHERE phone_e164 IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ops_admin_allowlist_telegram_uidx
  ON public.ops_admin_allowlist (telegram_chat_id)
  WHERE telegram_chat_id IS NOT NULL;

DROP TRIGGER IF EXISTS ops_admin_allowlist_set_updated_at ON public.ops_admin_allowlist;
CREATE TRIGGER ops_admin_allowlist_set_updated_at
  BEFORE UPDATE ON public.ops_admin_allowlist
  FOR EACH ROW
  EXECUTE FUNCTION public.set_updated_at();

CREATE TABLE IF NOT EXISTS public.ops_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_type text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  user_id uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  provider text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT ops_events_type_check CHECK (
    event_type IN (
      'protect_ok',
      'protect_fail',
      'credit_consumed',
      'credits_granted',
      'order_paid'
    )
  )
);

COMMENT ON TABLE public.ops_events IS
  'Append-only product ops facts for founder metrics (Protect, credits, payments).';

CREATE INDEX IF NOT EXISTS ops_events_occurred_idx
  ON public.ops_events (occurred_at DESC);

CREATE INDEX IF NOT EXISTS ops_events_type_day_idx
  ON public.ops_events (event_type, occurred_at);

CREATE TABLE IF NOT EXISTS public.ops_daily_metrics (
  day date PRIMARY KEY,
  new_users integer NOT NULL DEFAULT 0,
  active_users_1d integer NOT NULL DEFAULT 0,
  vehicles_added integer NOT NULL DEFAULT 0,
  protects_ok integer NOT NULL DEFAULT 0,
  protects_fail integer NOT NULL DEFAULT 0,
  negative_rc_hits integer NOT NULL DEFAULT 0,
  credits_consumed integer NOT NULL DEFAULT 0,
  credits_granted integer NOT NULL DEFAULT 0,
  credits_balance_sum integer NOT NULL DEFAULT 0,
  orders_count integer NOT NULL DEFAULT 0,
  gmv_paise bigint NOT NULL DEFAULT 0,
  surepass_calls integer NOT NULL DEFAULT 0,
  deepvue_calls integer NOT NULL DEFAULT 0,
  mock_calls integer NOT NULL DEFAULT 0,
  provider_errors integer NOT NULL DEFAULT 0,
  rolled_up_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.ops_daily_metrics IS
  'IST-day rollups for the founder ops agent.';

CREATE TABLE IF NOT EXISTS public.ops_provider_balances (
  provider text PRIMARY KEY,
  balance_units numeric,
  currency text NOT NULL DEFAULT 'INR',
  notes text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ops_provider_balances_provider_check CHECK (
    provider IN ('surepass', 'deepvue', 'setu', 'llm')
  )
);

COMMENT ON TABLE public.ops_provider_balances IS
  'Manual or polled upstream wallet balances (Surepass / Deepvue / etc.).';

CREATE TABLE IF NOT EXISTS public.ops_digest_dispatches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  digest_on date NOT NULL DEFAULT ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date),
  pg_net_request_id bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ops_digest_dispatches_unique_day UNIQUE (digest_on)
);

COMMENT ON TABLE public.ops_digest_dispatches IS
  'Idempotency log for morning founder ops digests (one per IST day).';

-- ---------------------------------------------------------------------------
-- RLS — service_role only
-- ---------------------------------------------------------------------------

ALTER TABLE public.ops_admin_allowlist ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ops_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ops_daily_metrics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ops_provider_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ops_digest_dispatches ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ops_admin_allowlist_service_role_all ON public.ops_admin_allowlist;
CREATE POLICY ops_admin_allowlist_service_role_all
  ON public.ops_admin_allowlist FOR ALL TO service_role
  USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS ops_events_service_role_all ON public.ops_events;
CREATE POLICY ops_events_service_role_all
  ON public.ops_events FOR ALL TO service_role
  USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS ops_daily_metrics_service_role_all ON public.ops_daily_metrics;
CREATE POLICY ops_daily_metrics_service_role_all
  ON public.ops_daily_metrics FOR ALL TO service_role
  USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS ops_provider_balances_service_role_all ON public.ops_provider_balances;
CREATE POLICY ops_provider_balances_service_role_all
  ON public.ops_provider_balances FOR ALL TO service_role
  USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS ops_digest_dispatches_service_role_all ON public.ops_digest_dispatches;
CREATE POLICY ops_digest_dispatches_service_role_all
  ON public.ops_digest_dispatches FOR ALL TO service_role
  USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.ops_admin_allowlist FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.ops_events FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.ops_daily_metrics FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.ops_provider_balances FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.ops_digest_dispatches FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE public.ops_admin_allowlist TO service_role;
GRANT ALL ON TABLE public.ops_events TO service_role;
GRANT ALL ON TABLE public.ops_daily_metrics TO service_role;
GRANT ALL ON TABLE public.ops_provider_balances TO service_role;
GRANT ALL ON TABLE public.ops_digest_dispatches TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.ops_events_id_seq TO service_role;

-- ---------------------------------------------------------------------------
-- Allowlist helpers
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.ops_is_admin_phone(p_phone text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.ops_admin_allowlist a
    WHERE a.is_active
      AND a.phone_e164 IS NOT NULL
      AND a.phone_e164 = nullif(btrim(p_phone), '')
  );
$$;

CREATE OR REPLACE FUNCTION public.ops_is_admin_telegram(p_chat_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.ops_admin_allowlist a
    WHERE a.is_active
      AND a.telegram_chat_id IS NOT NULL
      AND a.telegram_chat_id = nullif(btrim(p_chat_id), '')
  );
$$;

REVOKE ALL ON FUNCTION public.ops_is_admin_phone(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ops_is_admin_telegram(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ops_is_admin_phone(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.ops_is_admin_telegram(text) TO service_role;

-- ---------------------------------------------------------------------------
-- Daily rollup (IST calendar day)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.ops_rollup_day(p_day date DEFAULT NULL)
RETURNS public.ops_daily_metrics
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_day date := COALESCE(
    p_day,
    ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date - 1)
  );
  v_start timestamptz := (v_day::timestamp AT TIME ZONE 'Asia/Kolkata');
  v_end timestamptz := ((v_day + 1)::timestamp AT TIME ZONE 'Asia/Kolkata');
  row public.ops_daily_metrics;
BEGIN
  INSERT INTO public.ops_daily_metrics AS m (
    day,
    new_users,
    active_users_1d,
    vehicles_added,
    protects_ok,
    protects_fail,
    negative_rc_hits,
    credits_consumed,
    credits_granted,
    credits_balance_sum,
    orders_count,
    gmv_paise,
    surepass_calls,
    deepvue_calls,
    mock_calls,
    provider_errors,
    rolled_up_at
  )
  VALUES (
    v_day,
    (
      SELECT count(*)::integer
      FROM auth.users u
      WHERE u.created_at >= v_start AND u.created_at < v_end
    ),
    (
      SELECT count(*)::integer
      FROM auth.users u
      WHERE u.last_sign_in_at IS NOT NULL
        AND u.last_sign_in_at >= v_start
        AND u.last_sign_in_at < v_end
    ),
    (
      SELECT count(*)::integer
      FROM public.vehicles v
      WHERE v.created_at >= v_start AND v.created_at < v_end
    ),
    (
      SELECT count(*)::integer
      FROM public.ops_events e
      WHERE e.event_type = 'protect_ok'
        AND e.occurred_at >= v_start AND e.occurred_at < v_end
    ),
    (
      SELECT count(*)::integer
      FROM public.ops_events e
      WHERE e.event_type = 'protect_fail'
        AND e.occurred_at >= v_start AND e.occurred_at < v_end
    ),
    (
      SELECT count(*)::integer
      FROM public.rc_negative_lookups n
      WHERE n.created_at >= v_start AND n.created_at < v_end
    ),
    (
      SELECT count(*)::integer
      FROM public.ops_events e
      WHERE e.occurred_at >= v_start AND e.occurred_at < v_end
        AND (
          e.event_type = 'credit_consumed'
          OR (
            e.event_type = 'protect_ok'
            AND COALESCE((e.metadata ->> 'creditConsumed')::boolean, true)
          )
        )
    ),
    (
      SELECT COALESCE(sum(COALESCE((e.metadata ->> 'creditsGranted')::integer, 0)), 0)::integer
      FROM public.ops_events e
      WHERE e.event_type = 'credits_granted'
        AND e.occurred_at >= v_start AND e.occurred_at < v_end
    ),
    (
      SELECT COALESCE(sum(e.scan_credits_balance), 0)::integer
      FROM public.user_entitlements e
    ),
    (
      SELECT (
        (
          SELECT count(*)::integer
          FROM public.orders o
          WHERE o.status = 'SUCCESS'
            AND o.created_at >= v_start AND o.created_at < v_end
        )
        +
        (
          SELECT count(*)::integer
          FROM public.payments p
          WHERE p.status = 'successful'
            AND p.updated_at >= v_start AND p.updated_at < v_end
        )
        +
        (
          SELECT count(*)::integer
          FROM public.payment_attempts a
          WHERE a.status = 'paid'
            AND a.updated_at >= v_start AND a.updated_at < v_end
        )
      )
    ),
    (
      SELECT (
        COALESCE((
          SELECT sum(round(o.amount * 100))::bigint
          FROM public.orders o
          WHERE o.status = 'SUCCESS'
            AND o.created_at >= v_start AND o.created_at < v_end
        ), 0)
        +
        COALESCE((
          SELECT sum(p.amount_paise)::bigint
          FROM public.payments p
          WHERE p.status = 'successful'
            AND p.updated_at >= v_start AND p.updated_at < v_end
        ), 0)
        +
        COALESCE((
          SELECT sum(COALESCE(a.amount_paise, 0))::bigint
          FROM public.payment_attempts a
          WHERE a.status = 'paid'
            AND a.updated_at >= v_start AND a.updated_at < v_end
        ), 0)
      )
    ),
    (
      SELECT count(*)::integer
      FROM public.ops_events e
      WHERE e.occurred_at >= v_start AND e.occurred_at < v_end
        AND lower(COALESCE(e.provider, '')) LIKE '%surepass%'
    ),
    (
      SELECT count(*)::integer
      FROM public.ops_events e
      WHERE e.occurred_at >= v_start AND e.occurred_at < v_end
        AND lower(COALESCE(e.provider, '')) LIKE '%deepvue%'
    ),
    (
      SELECT count(*)::integer
      FROM public.ops_events e
      WHERE e.occurred_at >= v_start AND e.occurred_at < v_end
        AND lower(COALESCE(e.provider, '')) LIKE '%mock%'
    ),
    (
      SELECT count(*)::integer
      FROM public.ops_events e
      WHERE e.event_type = 'protect_fail'
        AND e.occurred_at >= v_start AND e.occurred_at < v_end
    ),
    now()
  )
  ON CONFLICT (day) DO UPDATE SET
    new_users = EXCLUDED.new_users,
    active_users_1d = EXCLUDED.active_users_1d,
    vehicles_added = EXCLUDED.vehicles_added,
    protects_ok = EXCLUDED.protects_ok,
    protects_fail = EXCLUDED.protects_fail,
    negative_rc_hits = EXCLUDED.negative_rc_hits,
    credits_consumed = EXCLUDED.credits_consumed,
    credits_granted = EXCLUDED.credits_granted,
    credits_balance_sum = EXCLUDED.credits_balance_sum,
    orders_count = EXCLUDED.orders_count,
    gmv_paise = EXCLUDED.gmv_paise,
    surepass_calls = EXCLUDED.surepass_calls,
    deepvue_calls = EXCLUDED.deepvue_calls,
    mock_calls = EXCLUDED.mock_calls,
    provider_errors = EXCLUDED.provider_errors,
    rolled_up_at = now()
  RETURNING * INTO row;

  RETURN row;
END;
$$;

COMMENT ON FUNCTION public.ops_rollup_day(date) IS
  'Rebuild ops_daily_metrics for one Asia/Kolkata calendar day.';

REVOKE ALL ON FUNCTION public.ops_rollup_day(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ops_rollup_day(date) TO postgres, service_role;

-- ---------------------------------------------------------------------------
-- Agent RPCs (aggregates only)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.ops_summary(p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_from date := LEAST(p_from, p_to);
  v_to date := GREATEST(p_from, p_to);
BEGIN
  -- Ensure today has a live rollup for "today" queries.
  IF v_to >= ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date) THEN
    PERFORM public.ops_rollup_day((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date);
  END IF;

  RETURN COALESCE(
    (
      SELECT jsonb_build_object(
        'from', v_from,
        'to', v_to,
        'new_users', COALESCE(sum(m.new_users), 0),
        'active_users_1d', COALESCE(sum(m.active_users_1d), 0),
        'vehicles_added', COALESCE(sum(m.vehicles_added), 0),
        'protects_ok', COALESCE(sum(m.protects_ok), 0),
        'protects_fail', COALESCE(sum(m.protects_fail), 0),
        'negative_rc_hits', COALESCE(sum(m.negative_rc_hits), 0),
        'credits_consumed', COALESCE(sum(m.credits_consumed), 0),
        'credits_granted', COALESCE(sum(m.credits_granted), 0),
        'credits_balance_sum', COALESCE(
          (
            SELECT m2.credits_balance_sum
            FROM public.ops_daily_metrics m2
            WHERE m2.day <= v_to
            ORDER BY m2.day DESC
            LIMIT 1
          ),
          (SELECT COALESCE(sum(e.scan_credits_balance), 0) FROM public.user_entitlements e)
        ),
        'orders_count', COALESCE(sum(m.orders_count), 0),
        'gmv_paise', COALESCE(sum(m.gmv_paise), 0),
        'surepass_calls', COALESCE(sum(m.surepass_calls), 0),
        'deepvue_calls', COALESCE(sum(m.deepvue_calls), 0),
        'mock_calls', COALESCE(sum(m.mock_calls), 0),
        'provider_errors', COALESCE(sum(m.provider_errors), 0)
      )
      FROM public.ops_daily_metrics m
      WHERE m.day >= v_from AND m.day <= v_to
    ),
    jsonb_build_object(
      'from', v_from,
      'to', v_to,
      'new_users', 0,
      'active_users_1d', 0,
      'vehicles_added', 0,
      'protects_ok', 0,
      'protects_fail', 0,
      'negative_rc_hits', 0,
      'credits_consumed', 0,
      'credits_granted', 0,
      'credits_balance_sum', 0,
      'orders_count', 0,
      'gmv_paise', 0,
      'surepass_calls', 0,
      'deepvue_calls', 0,
      'mock_calls', 0,
      'provider_errors', 0
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.ops_logins_daily(p_from date, p_to date)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'day', m.day,
        'active_users_1d', m.active_users_1d,
        'new_users', m.new_users
      )
      ORDER BY m.day
    ),
    '[]'::jsonb
  )
  FROM public.ops_daily_metrics m
  WHERE m.day >= LEAST(p_from, p_to)
    AND m.day <= GREATEST(p_from, p_to);
$$;

CREATE OR REPLACE FUNCTION public.ops_credits_snapshot()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'users_with_credits', (
      SELECT count(*)::integer
      FROM public.user_entitlements e
      WHERE e.scan_credits_balance > 0
    ),
    'credits_balance_sum', (
      SELECT COALESCE(sum(e.scan_credits_balance), 0)::integer
      FROM public.user_entitlements e
    ),
    'consumed_7d', (
      SELECT COALESCE(sum(m.credits_consumed), 0)::integer
      FROM public.ops_daily_metrics m
      WHERE m.day >= ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date - 6)
    ),
    'granted_7d', (
      SELECT COALESCE(sum(m.credits_granted), 0)::integer
      FROM public.ops_daily_metrics m
      WHERE m.day >= ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date - 6)
    ),
    'as_of', (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')
  );
$$;

CREATE OR REPLACE FUNCTION public.ops_provider_usage(p_from date, p_to date)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'from', LEAST(p_from, p_to),
    'to', GREATEST(p_from, p_to),
    'surepass_calls', COALESCE(sum(m.surepass_calls), 0),
    'deepvue_calls', COALESCE(sum(m.deepvue_calls), 0),
    'mock_calls', COALESCE(sum(m.mock_calls), 0),
    'provider_errors', COALESCE(sum(m.provider_errors), 0),
    'protects_ok', COALESCE(sum(m.protects_ok), 0),
    'protects_fail', COALESCE(sum(m.protects_fail), 0)
  )
  FROM public.ops_daily_metrics m
  WHERE m.day >= LEAST(p_from, p_to)
    AND m.day <= GREATEST(p_from, p_to);
$$;

CREATE OR REPLACE FUNCTION public.ops_monthly_matrix(p_months integer DEFAULT 3)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_months integer := GREATEST(1, LEAST(COALESCE(p_months, 3), 24));
  v_from date := date_trunc(
    'month',
    (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::timestamp
  )::date - ((v_months - 1) || ' months')::interval;
BEGIN
  RETURN COALESCE(
    (
      SELECT jsonb_agg(month_row ORDER BY month_row ->> 'month')
      FROM (
        SELECT jsonb_build_object(
          'month', to_char(date_trunc('month', m.day::timestamp), 'YYYY-MM'),
          'new_users', sum(m.new_users),
          'active_users', sum(m.active_users_1d),
          'vehicles_added', sum(m.vehicles_added),
          'protects_ok', sum(m.protects_ok),
          'protects_fail', sum(m.protects_fail),
          'credits_consumed', sum(m.credits_consumed),
          'orders_count', sum(m.orders_count),
          'gmv_paise', sum(m.gmv_paise),
          'surepass_calls', sum(m.surepass_calls),
          'deepvue_calls', sum(m.deepvue_calls)
        ) AS month_row
        FROM public.ops_daily_metrics m
        WHERE m.day >= v_from
        GROUP BY date_trunc('month', m.day::timestamp)
      ) s
    ),
    '[]'::jsonb
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.ops_provider_balances()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'provider', b.provider,
        'balance_units', b.balance_units,
        'currency', b.currency,
        'notes', b.notes,
        'updated_at', b.updated_at
      )
      ORDER BY b.provider
    ),
    '[]'::jsonb
  )
  FROM public.ops_provider_balances b;
$$;

REVOKE ALL ON FUNCTION public.ops_summary(date, date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ops_logins_daily(date, date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ops_credits_snapshot() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ops_provider_usage(date, date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ops_monthly_matrix(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.ops_provider_balances() FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.ops_summary(date, date) TO service_role;
GRANT EXECUTE ON FUNCTION public.ops_logins_daily(date, date) TO service_role;
GRANT EXECUTE ON FUNCTION public.ops_credits_snapshot() TO service_role;
GRANT EXECUTE ON FUNCTION public.ops_provider_usage(date, date) TO service_role;
GRANT EXECUTE ON FUNCTION public.ops_monthly_matrix(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.ops_provider_balances() TO service_role;

-- ---------------------------------------------------------------------------
-- Digest dispatcher (pg_cron → ops-agent)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.dispatch_ops_digest()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, vault, net
AS $$
DECLARE
  v_base text;
  v_key text;
  v_endpoint text;
  v_headers jsonb;
  v_request_id bigint;
  v_today date := (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date;
BEGIN
  -- Roll yesterday + today so digest has fresh numbers.
  PERFORM public.ops_rollup_day(v_today - 1);
  PERFORM public.ops_rollup_day(v_today);

  BEGIN
    INSERT INTO public.ops_digest_dispatches (digest_on)
    VALUES (v_today);
  EXCEPTION
    WHEN unique_violation THEN
      RETURN jsonb_build_object(
        'success', true,
        'skipped', true,
        'reason', 'already_dispatched_today',
        'digest_on', v_today
      );
  END;

  SELECT ds.decrypted_secret INTO v_base
  FROM vault.decrypted_secrets ds
  WHERE ds.name = 'puc_alert_edge_base_url'
  LIMIT 1;

  SELECT ds.decrypted_secret INTO v_key
  FROM vault.decrypted_secrets ds
  WHERE ds.name = 'service_role_key'
  LIMIT 1;

  IF v_base IS NULL OR v_key IS NULL THEN
    DELETE FROM public.ops_digest_dispatches WHERE digest_on = v_today;
    RETURN jsonb_build_object(
      'success', false,
      'error', 'vault secrets puc_alert_edge_base_url / service_role_key missing'
    );
  END IF;

  v_endpoint := rtrim(v_base, '/') || '/functions/v1/ops-agent';
  v_headers := jsonb_build_object(
    'Content-Type', 'application/json',
    'Authorization', 'Bearer ' || v_key
  );

  v_request_id := net.http_post(
    url := v_endpoint,
    headers := v_headers,
    body := jsonb_build_object('action', 'digest'),
    timeout_milliseconds := 15000
  );

  UPDATE public.ops_digest_dispatches
  SET pg_net_request_id = v_request_id
  WHERE digest_on = v_today;

  RETURN jsonb_build_object(
    'success', true,
    'digest_on', v_today,
    'pg_net_request_id', v_request_id,
    'endpoint', v_endpoint
  );
END;
$$;

COMMENT ON FUNCTION public.dispatch_ops_digest() IS
  'Enqueue morning founder ops digest via pg_net → ops-agent.';

REVOKE ALL ON FUNCTION public.dispatch_ops_digest() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dispatch_ops_digest() TO postgres, service_role;

-- Nightly rollup 01:00 IST = 19:30 UTC
DO $$
DECLARE
  existing_jobid bigint;
BEGIN
  SELECT j.jobid INTO existing_jobid
  FROM cron.job AS j
  WHERE j.jobname = 'ops-daily-rollup'
  LIMIT 1;
  IF existing_jobid IS NOT NULL THEN
    PERFORM cron.unschedule(existing_jobid);
  END IF;
  PERFORM cron.schedule(
    'ops-daily-rollup',
    '30 19 * * *',
    $cron$SELECT public.ops_rollup_day(((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date - 1));$cron$
  );
END;
$$;

-- Morning digest 08:00 IST = 02:30 UTC
DO $$
DECLARE
  existing_jobid bigint;
BEGIN
  SELECT j.jobid INTO existing_jobid
  FROM cron.job AS j
  WHERE j.jobname = 'ops-morning-digest'
  LIMIT 1;
  IF existing_jobid IS NOT NULL THEN
    PERFORM cron.unschedule(existing_jobid);
  END IF;
  PERFORM cron.schedule(
    'ops-morning-digest',
    '30 2 * * *',
    'SELECT public.dispatch_ops_digest();'
  );
END;
$$;

NOTIFY pgrst, 'reload schema';
