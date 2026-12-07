-- Enable invite-only beta and seed allowlisted emails/phones.
-- Run in Supabase SQL editor as postgres / service role.

UPDATE public.app_security_settings
SET invite_only = true, updated_at = now()
WHERE singleton = true;

INSERT INTO public.invite_allowlist (email, phone, note)
VALUES
  -- ('founder@example.com', NULL, 'founder email'),
  -- (NULL, '9876543210', 'founder phone 10-digit')
  (NULL, NULL, 'replace me')
ON CONFLICT DO NOTHING;

-- Remove the placeholder row if you used nulls:
DELETE FROM public.invite_allowlist WHERE email IS NULL AND phone IS NULL;

-- Wire Auth Hook (Dashboard):
--   Before User Created → https://<project-ref>.supabase.co/functions/v1/auth-invite-gate
--   Secret → AUTH_HOOK_SECRET (also set as Edge secret)
