-- Option C: self-serve grant for just-in-time purposes (alerts / billing).
-- Withdraw already exists via withdraw_my_consent_purpose.

CREATE OR REPLACE FUNCTION public.grant_my_consent_purpose(p_purpose text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  uid uuid := auth.uid();
  existing_id uuid;
  new_id uuid;
BEGIN
  IF uid IS NULL THEN
    RAISE EXCEPTION 'not authenticated' USING ERRCODE = '42501';
  END IF;

  IF p_purpose NOT IN (
    'ALERTS_TELEGRAM',
    'ALERTS_WHATSAPP',
    'ALERTS_EMAIL',
    'BILLING'
  ) THEN
    RAISE EXCEPTION 'purpose not self-service grant' USING ERRCODE = '22023';
  END IF;

  SELECT g.id INTO existing_id
  FROM public.consent_purpose_grants g
  WHERE g.user_id = uid
    AND g.purpose = p_purpose
    AND g.withdrawn_at IS NULL
  LIMIT 1;

  IF existing_id IS NOT NULL THEN
    RETURN existing_id;
  END IF;

  INSERT INTO public.consent_purpose_grants (
    user_id, purpose, consent_text_version, source
  ) VALUES (
    uid, p_purpose, 'v1.0_2026', 'JIT_UI'
  )
  RETURNING id INTO new_id;

  RETURN new_id;
END;
$$;

COMMENT ON FUNCTION public.grant_my_consent_purpose(text) IS
  'DPDP Option C: grant optional ALERTS_* / BILLING at the moment of use.';

REVOKE ALL ON FUNCTION public.grant_my_consent_purpose(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.grant_my_consent_purpose(text) TO authenticated;
