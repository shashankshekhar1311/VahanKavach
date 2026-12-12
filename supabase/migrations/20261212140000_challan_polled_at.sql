-- 24h e-challan poll cache (API Sathi wallet protection).
ALTER TABLE public.vehicles
  ADD COLUMN IF NOT EXISTS challan_polled_at timestamptz;

COMMENT ON COLUMN public.vehicles.challan_polled_at IS
  'Last successful paid e-challan poll. Reuse cached challan rows for 24 hours.';
