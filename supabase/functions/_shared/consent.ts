/**
 * DPDP consent constants + helpers.
 * Keep purpose/version in sync with apps/web/lib/consent.ts.
 */

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

/** Legacy vehicle-level monitor purpose (still written for garage rows). */
export const CONSENT_PURPOSE = 'VAHAN_RC_AND_CHALLAN_MONITORING' as const;
export const CONSENT_TEXT_VERSION = 'v1.0_2026' as const;

/** Required before any live VAHAN / provider RC call. */
export const PURPOSE_VAHAN_RC_LOOKUP = 'VAHAN_RC_LOOKUP' as const;
export const PURPOSE_AGE_18 = 'AGE_18_PLUS_ATTESTATION' as const;
export const PURPOSE_CHALLAN = 'CHALLAN_MONITORING' as const;
export const PURPOSE_ALERTS_TELEGRAM = 'ALERTS_TELEGRAM' as const;
export const PURPOSE_ALERTS_WHATSAPP = 'ALERTS_WHATSAPP' as const;
export const PURPOSE_ALERTS_EMAIL = 'ALERTS_EMAIL' as const;
export const PURPOSE_BILLING = 'BILLING' as const;

/**
 * Option C: Protect only grants RC / challan purposes.
 * Alerts + billing are granted just-in-time at connect / checkout.
 */
export const PROTECT_REQUIRED_PURPOSES = [
  CONSENT_PURPOSE,
  PURPOSE_VAHAN_RC_LOOKUP,
  'RC_FULL_LOOKUP',
  PURPOSE_CHALLAN,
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

export type FreshConsentInput = {
  consentAccepted?: boolean;
  consent_accepted?: boolean;
  consentTextVersion?: string;
  consent_text_version?: string;
  consentRcLookup?: boolean;
  consent_rc_lookup?: boolean;
};

/** Claim / first bind: require explicit RC consent + notice version. */
export function assertFreshConsentGrant(input: FreshConsentInput): {
  version: string;
  rcLookup: boolean;
} {
  const accepted =
    input.consentAccepted === true ||
    input.consent_accepted === true ||
    input.consentRcLookup === true ||
    input.consent_rc_lookup === true;
  if (!accepted) {
    throw new ConsentRequiredError(
      'Explicit consent for live VAHAN RC lookup is required.',
    );
  }

  const version = String(
    input.consentTextVersion ?? input.consent_text_version ?? '',
  ).trim();
  if (version !== CONSENT_TEXT_VERSION) throw new ConsentVersionError();

  return { version, rcLookup: true };
}

async function hasActivePurpose(
  admin: SupabaseClient,
  userId: string,
  purpose: string,
): Promise<boolean> {
  const { data, error } = await admin
    .from('consent_purpose_grants')
    .select('id')
    .eq('user_id', userId)
    .eq('purpose', purpose)
    .is('withdrawn_at', null)
    .limit(1)
    .maybeSingle();
  if (error) {
    throw new ConsentRequiredError(
      `Could not verify consent purpose ${purpose}.`,
    );
  }
  return Boolean(data?.id);
}

/** B2B: require GRANTED AGE_18_PLUS_ATTESTATION + VAHAN_RC_LOOKUP before upstream. */
export async function assertGrantedRcLookupConsent(
  admin: SupabaseClient,
  userId: string,
): Promise<void> {
  const ageOk = await hasActivePurpose(admin, userId, PURPOSE_AGE_18);
  if (!ageOk) {
    throw new ConsentRequiredError(
      'Age attestation required: confirm you are 18 or older before Protect.',
    );
  }
  const rcOk =
    (await hasActivePurpose(admin, userId, PURPOSE_VAHAN_RC_LOOKUP)) ||
    (await hasActivePurpose(admin, userId, 'RC_FULL_LOOKUP')) ||
    (await hasActivePurpose(admin, userId, CONSENT_PURPOSE));
  if (!rcOk) {
    throw new ConsentRequiredError(
      'Active VAHAN RC lookup consent (GRANTED) is required before provider calls.',
    );
  }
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
  if (!existing?.id) {
    const { error } = await admin.from('consent_audit_logs').insert({
      user_id: input.userId,
      vehicle_id: input.vehicleId,
      purpose: CONSENT_PURPOSE,
      consent_text_version: input.version,
      ip_address: input.ipAddress ?? null,
      user_agent: input.userAgent ?? null,
    });

    if (error) {
      const { data: again } = await admin
        .from('consent_audit_logs')
        .select('id')
        .eq('user_id', input.userId)
        .eq('vehicle_id', input.vehicleId)
        .eq('purpose', CONSENT_PURPOSE)
        .is('withdrawn_at', null)
        .limit(1)
        .maybeSingle();
      if (!again?.id) {
        throw new Error(`consent_audit_logs insert failed: ${error.message}`);
      }
    }
  }

  await recordProtectPurposeBundle(admin, input);
}

async function ensurePurposeGrant(
  admin: SupabaseClient,
  userId: string,
  purpose: string,
  version: string,
  source: string,
): Promise<void> {
  const { data: existing } = await admin
    .from('consent_purpose_grants')
    .select('id')
    .eq('user_id', userId)
    .eq('purpose', purpose)
    .is('withdrawn_at', null)
    .limit(1)
    .maybeSingle();
  if (existing?.id) return;

  const { error } = await admin.from('consent_purpose_grants').insert({
    user_id: userId,
    purpose,
    consent_text_version: version,
    source,
  });
  if (error) {
    const { data: again } = await admin
      .from('consent_purpose_grants')
      .select('id')
      .eq('user_id', userId)
      .eq('purpose', purpose)
      .is('withdrawn_at', null)
      .limit(1)
      .maybeSingle();
    if (!again?.id) {
      throw new Error(`consent_purpose_grants insert failed: ${error.message}`);
    }
  }
}

/** Persist RC/challan purpose grants from Protect BEFORE upstream provider calls. */
export async function grantClaimPurposesFromCheckbox(
  admin: SupabaseClient,
  input: {
    userId: string;
    version: string;
  },
): Promise<void> {
  await recordProtectPurposeBundle(admin, input);
}

async function recordProtectPurposeBundle(
  admin: SupabaseClient,
  input: {
    userId: string;
    version: string;
  },
): Promise<void> {
  for (const purpose of PROTECT_REQUIRED_PURPOSES) {
    await ensurePurposeGrant(
      admin,
      input.userId,
      purpose,
      input.version,
      'PROTECT',
    );
  }
}

/** Just-in-time grant (alerts connect / billing checkout) from Edge service role. */
export async function grantPurposeForUser(
  admin: SupabaseClient,
  userId: string,
  purpose: string,
  source: string,
): Promise<void> {
  await ensurePurposeGrant(
    admin,
    userId,
    purpose,
    CONSENT_TEXT_VERSION,
    source,
  );
}

export async function assertBillingConsent(
  admin: SupabaseClient,
  userId: string,
): Promise<void> {
  const ok = await hasActivePurpose(admin, userId, PURPOSE_BILLING);
  if (!ok) {
    throw new ConsentRequiredError(
      'Billing consent is required before checkout. Accept the billing notice and try again.',
    );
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

  // Prefer purpose grant; backfill if profile says attested but grant missing.
  const granted = await hasActivePurpose(admin, userId, PURPOSE_AGE_18);
  if (!granted) {
    await ensurePurposeGrant(
      admin,
      userId,
      PURPOSE_AGE_18,
      CONSENT_TEXT_VERSION,
      'AGE_PROFILE_SYNC',
    );
  }
}

/** Optional: gate alert dispatch on ALERTS_* purpose. */
export async function hasAlertsConsent(
  admin: SupabaseClient,
  userId: string,
  channel: 'TELEGRAM' | 'WHATSAPP' | 'EMAIL',
): Promise<boolean> {
  const purpose =
    channel === 'TELEGRAM'
      ? PURPOSE_ALERTS_TELEGRAM
      : channel === 'WHATSAPP'
      ? PURPOSE_ALERTS_WHATSAPP
      : PURPOSE_ALERTS_EMAIL;
  return hasActivePurpose(admin, userId, purpose);
}
