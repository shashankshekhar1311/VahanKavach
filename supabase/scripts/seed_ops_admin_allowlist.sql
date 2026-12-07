-- =============================================================================
-- VahanKavach — Seed founder ops-agent allowlist
-- Run in: Supabase Dashboard → SQL Editor (as postgres / service role)
-- =============================================================================
--
-- After seeding, message the WhatsApp business number or Telegram bot from the
-- allowlisted identity:
--   /ops          today summary
--   /credits      scan credit wallets
--   /providers    upstream call counts
--   /balances     Surepass/Deepvue balances (from ops_provider_balances)
--   /month        monthly matrix
--   /help
--
-- Optional: record upstream wallet balances for /balances + digest alerts:
--   INSERT INTO public.ops_provider_balances (provider, balance_units, currency, notes)
--   VALUES ('surepass', 50000, 'INR', 'sandbox wallet')
--   ON CONFLICT (provider) DO UPDATE
--     SET balance_units = EXCLUDED.balance_units,
--         notes = EXCLUDED.notes,
--         updated_at = now();
-- =============================================================================

DO $$
DECLARE
  -- EDIT THESE before running:
  v_phone text := '+91XXXXXXXXXX';       -- WhatsApp E.164 (or NULL)
  v_telegram text := NULL;              -- Telegram chat id as text (or NULL)
  v_label text := 'founder';
BEGIN
  IF v_phone IS NULL AND v_telegram IS NULL THEN
    RAISE EXCEPTION 'Set v_phone and/or v_telegram before running';
  END IF;

  IF v_phone IS NOT NULL AND v_phone LIKE '%X%' THEN
    RAISE EXCEPTION 'Replace v_phone placeholder with your real E.164 number';
  END IF;

  IF v_phone IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.ops_admin_allowlist a WHERE a.phone_e164 = v_phone
    ) THEN
      UPDATE public.ops_admin_allowlist
      SET label = v_label, is_active = true, updated_at = now()
      WHERE phone_e164 = v_phone;
    ELSE
      INSERT INTO public.ops_admin_allowlist (label, phone_e164, is_active)
      VALUES (v_label, v_phone, true);
    END IF;
  END IF;

  IF v_telegram IS NOT NULL THEN
    IF EXISTS (
      SELECT 1
      FROM public.ops_admin_allowlist a
      WHERE a.telegram_chat_id = v_telegram
    ) THEN
      UPDATE public.ops_admin_allowlist
      SET label = v_label, is_active = true, updated_at = now()
      WHERE telegram_chat_id = v_telegram;
    ELSE
      INSERT INTO public.ops_admin_allowlist (label, telegram_chat_id, is_active)
      VALUES (v_label, v_telegram, true);
    END IF;
  END IF;

  RAISE NOTICE 'ops_admin_allowlist seeded (phone=%, telegram=%)', v_phone, v_telegram;
END;
$$;

-- Verify:
-- SELECT * FROM public.ops_admin_allowlist ORDER BY created_at;
