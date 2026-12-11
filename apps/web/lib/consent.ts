/**
 * DPDP consent copy + audit constants.
 * Keep in sync with supabase/functions/_shared/consent.ts (server source of truth).
 */

import { supabase } from "@/lib/supabase";

export const CONSENT_PURPOSE = "VAHAN_RC_AND_CHALLAN_MONITORING" as const;
export const CONSENT_TEXT_VERSION = "v1.0_2026" as const;

export const PURPOSE_VAHAN_RC_LOOKUP = "VAHAN_RC_LOOKUP" as const;
export const PURPOSE_ALERTS_TELEGRAM = "ALERTS_TELEGRAM" as const;
export const PURPOSE_ALERTS_WHATSAPP = "ALERTS_WHATSAPP" as const;
export const PURPOSE_ALERTS_EMAIL = "ALERTS_EMAIL" as const;
export const PURPOSE_BILLING = "BILLING" as const;

export type SelfServicePurpose =
  | typeof PURPOSE_ALERTS_TELEGRAM
  | typeof PURPOSE_ALERTS_WHATSAPP
  | typeof PURPOSE_ALERTS_EMAIL
  | typeof PURPOSE_BILLING
  | "OPS_ANALYTICS";

export type GrantablePurpose =
  | typeof PURPOSE_ALERTS_TELEGRAM
  | typeof PURPOSE_ALERTS_WHATSAPP
  | typeof PURPOSE_ALERTS_EMAIL
  | typeof PURPOSE_BILLING;

/** Option C — short Protect consent (RC / challan for this plate only). */
export function buildVehicleConsentLabel(regDisplay: string): string {
  const plate = regDisplay.trim() || "[REG_NO]";
  return `I consent to look up and monitor RC / PUC / challan for ${plate}.`;
}

export function buildAlertsConsentLabel(channel = "Telegram"): string {
  return `Send compliance alerts on ${channel}. Withdraw anytime in Settings.`;
}

export function buildBillingConsentLabel(): string {
  return "I consent to billing for paid Protect / Pro seats. Tax records may be retained.";
}

export async function grantMyConsentPurpose(
  purpose: GrantablePurpose,
): Promise<void> {
  const { error } = await supabase.rpc("grant_my_consent_purpose", {
    p_purpose: purpose,
  });
  if (error) throw error;
}

export async function withdrawMyConsentPurpose(
  purpose: GrantablePurpose | "OPS_ANALYTICS",
): Promise<void> {
  const { error } = await supabase.rpc("withdraw_my_consent_purpose", {
    p_purpose: purpose,
  });
  if (error) throw error;
}
