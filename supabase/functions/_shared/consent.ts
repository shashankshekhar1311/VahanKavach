/**
 * DPDP consent constants + helpers.
 * Keep purpose/version in sync with apps/web/lib/consent.ts.
 */

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

export const CONSENT_PURPOSE = 'VAHAN_RC_AND_CHALLAN_MONITORING' as const;
export const CONSENT_TEXT_VERSION = 'v1.0_2026' as const;

/** Granular purposes granted together with Protect (vehicle claim). */
export const PROTECT_PURPOSE_BUNDLE = [
  CONSENT_PURPOSE,
  'RC_FULL_LOOKUP',
  'CHALLAN_MONITORING',
] as const;

export class ConsentRequiredError extends Error {
  readonly code = 'CONSENT_REQUIRED';
  constructor(message = 'DPDP consent is required before processing vehicle personal data.') {
    super(message);
    this.name = 'ConsentRequiredError';
  }
}

export class ConsentVersionError extends Error {
  readonly code = 'CONSENT_VERSION_MISMATCH';
  constructor() {
    super(
      'Consent text version is missing or outdated. Refresh the app and accept the current consent notice.',
    );
    this.name = 'ConsentVersionError';
  }
}

/** Claim / first bind: require explicit accepted flag + exact current notice version. */
export function assertFreshConsentGrant(input: {
  consentAccepted?: boolean;
  consent_accepted?: boolean;
  consentTextVersion?: string;
  consent_text_version?: string;
}): { version: string } {
  const accepted =
    input.consentAccepted === true || input.consent_accepted === true;
  if (!accepted) throw new ConsentRequiredError();

  const version = String(
    input.consentTextVersion ?? input.consent_text_version ?? '',
  ).trim();
  if (version !== CONSENT_TEXT_VERSION) throw new ConsentVersionError();
  return { version };
}

/** Refresh / cache serve for already-owned vehicles: durable non-withdrawn consent. */
export async function assertActiveVehicleConsent(
  admin: SupabaseClient,
  userId: string,
  vehicleId: string,
): Promise<void> {
  const { data, error } = await admin
    .from('consent_audit_logs')
    .select('id')
    .eq('user_id', userId)
    .eq('vehicle_id', vehicleId)
    .eq('purpose', CONSENT_PURPOSE)
    .is('withdrawn_at', null)
    .limit(1)
    .maybeSingle();

  if (error) {
    console.error('consent_audit_logs lookup failed', error.message);
    throw new ConsentRequiredError(
      'Could not verify consent record. Try Protect again.',
    );
  }
  if (!data?.id) {
    throw new ConsentRequiredError(
      'No active consent on file for this vehicle. Re-Protect with the consent checkbox.',
    );
  }
}

/**
 * Idempotent grant: one active row per (user, vehicle, purpose).
 * Upserts by withdrawing nothing — inserts only if no active row.
 */
export async function recordConsentGrant(
  admin: SupabaseClient,
  input: {
    userId: string;
    vehicleId: string;
    version: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  },
): Promise<void> {
  const { data: existing, error: lookupError } = await admin
    .from('consent_audit_logs')
    .select('id')
    .eq('user_id', input.userId)
    .eq('vehicle_id', input.vehicleId)
    .eq('purpose', CONSENT_PURPOSE)
    .is('withdrawn_at', null)
    .limit(1)
    .maybeSingle();

  if (lookupError) {
    throw new Error(`consent lookup failed: ${lookupError.message}`);
  }
  if (existing?.id) {
    await recordProtectPurposeBundle(admin, input);
    return;
  }

  const { error } = await admin.from('consent_audit_logs').insert({
    user_id: input.userId,
    vehicle_id: input.vehicleId,
    purpose: CONSENT_PURPOSE,
    consent_text_version: input.version,
    ip_address: input.ipAddress ?? null,
    user_agent: input.userAgent ?? null,
  });

  if (error) {
    // Unique race: treat as success if an active row now exists.
    const { data: again } = await admin
      .from('consent_audit_logs')
      .select('id')
      .eq('user_id', input.userId)
      .eq('vehicle_id', input.vehicleId)
      .eq('purpose', CONSENT_PURPOSE)
      .is('withdrawn_at', null)
      .limit(1)
      .maybeSingle();
    if (again?.id) {
      await recordProtectPurposeBundle(admin, input);
      return;
    }
    throw new Error(`consent_audit_logs insert failed: ${error.message}`);
  }

  await recordProtectPurposeBundle(admin, input);
}

async function recordProtectPurposeBundle(
  admin: SupabaseClient,
  input: {
    userId: string;
    version: string;
  },
): Promise<void> {
  for (const purpose of PROTECT_PURPOSE_BUNDLE) {
    const { data: existing } = await admin
      .from('consent_purpose_grants')
      .select('id')
      .eq('user_id', input.userId)
      .eq('purpose', purpose)
      .is('withdrawn_at', null)
      .limit(1)
      .maybeSingle();
    if (existing?.id) continue;

    const { error } = await admin.from('consent_purpose_grants').insert({
      user_id: input.userId,
      purpose,
      consent_text_version: input.version,
      source: 'PROTECT',
    });
    if (error) {
      const { data: again } = await admin
        .from('consent_purpose_grants')
        .select('id')
        .eq('user_id', input.userId)
        .eq('purpose', purpose)
        .is('withdrawn_at', null)
        .limit(1)
        .maybeSingle();
      if (!again?.id) {
        throw new Error(`consent_purpose_grants insert failed: ${error.message}`);
      }
    }
  }
}

export async function assertAgeAttestedAdult(
  admin: SupabaseClient,
  userId: string,
): Promise<void> {
  const { data, error } = await admin
    .from('profiles')
    .select('age_attested_adult')
    .eq('id', userId)
    .maybeSingle();

  if (error) {
    throw new ConsentRequiredError('Could not verify age attestation.');
  }
  if (!data?.age_attested_adult) {
    throw new ConsentRequiredError(
      'Age attestation required: confirm you are 18 or older before Protect.',
    );
  }
}
