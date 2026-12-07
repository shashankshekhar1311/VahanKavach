-- Persist extra RC Full compliance fields already returned by upstream.
ALTER TABLE public.vehicles
  ADD COLUMN IF NOT EXISTS registration_date date,
  ADD COLUMN IF NOT EXISTS insurance_company text,
  ADD COLUMN IF NOT EXISTS insurance_policy_number text,
  ADD COLUMN IF NOT EXISTS puc_number text,
  ADD COLUMN IF NOT EXISTS vehicle_class text,
  ADD COLUMN IF NOT EXISTS rto text,
  ADD COLUMN IF NOT EXISTS rc_status text;

COMMENT ON COLUMN public.vehicles.registration_date IS
  'RC registration date from upstream (date-only).';
COMMENT ON COLUMN public.vehicles.insurance_company IS
  'Motor insurance company name from upstream RC.';
COMMENT ON COLUMN public.vehicles.insurance_policy_number IS
  'Insurance policy number from upstream RC (when provided).';
COMMENT ON COLUMN public.vehicles.puc_number IS
  'PUC certificate number from upstream RC (when provided).';
COMMENT ON COLUMN public.vehicles.vehicle_class IS
  'VAHAN vehicle class label (e.g. Motor Car, LMV).';
COMMENT ON COLUMN public.vehicles.rto IS
  'Registering RTO / authority from upstream RC.';
COMMENT ON COLUMN public.vehicles.rc_status IS
  'RC status from upstream (e.g. ACTIVE).';
