-- Enrich e-challan rows with Surepass challan-advanced metadata.
ALTER TABLE public.challans
  ADD COLUMN IF NOT EXISTS accused_name text,
  ADD COLUMN IF NOT EXISTS state text,
  ADD COLUMN IF NOT EXISTS rto text,
  ADD COLUMN IF NOT EXISTS court_name text,
  ADD COLUMN IF NOT EXISTS court_challan boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS challan_pdf_url text;

COMMENT ON COLUMN public.challans.accused_name IS
  'Masked accused name from upstream e-challan (when provided).';
COMMENT ON COLUMN public.challans.state IS
  'State code from upstream e-challan (e.g. DL, MH, HR).';
COMMENT ON COLUMN public.challans.rto IS
  'RTO / issuing authority label from upstream e-challan.';
COMMENT ON COLUMN public.challans.court_name IS
  'Court name when court_challan is true.';
COMMENT ON COLUMN public.challans.court_challan IS
  'True when upstream marks the challan as court-bound.';
COMMENT ON COLUMN public.challans.challan_pdf_url IS
  'Optional PDF URL from upstream (when provided).';
