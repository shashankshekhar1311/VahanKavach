/**
 * Helpers for RC mobile / Aadhaar seeding detection across providers.
 *
 * Important: many providers (e.g. Surepass with less_info=true) omit or blank
 * mobile_number even when the RC is seeded in Parivahan. Missing mobile must
 * NOT be treated as "not seeded" — that causes false ₹1,000 fine warnings.
 * Only warn on explicit dummy mobiles or explicit unlinked aadhaar flags.
 */

import type { ContactCompliance } from '../types.ts';

export const PARIVAHAN_MOBILE_UPDATE_URL =
  'https://vahan.parivahan.gov.in/mobileupdate/';

export const RC_CONTACT_WARNING_NOTICE =
  'Mobile and Aadhaar not seeded in VAHAN database. Rs 1,000 fine risk.';

const DUMMY_MOBILES = new Set([
  '0000000000',
  '9999999999',
  '1111111111',
  '1234567890',
]);

/** Linked by default (safe for fixtures that omit contactCompliance). */
export function linkedContactCompliance(
  overrides?: Partial<ContactCompliance>,
): ContactCompliance {
  return {
    mobileLinked: true,
    aadhaarLinked: true,
    ...overrides,
  };
}

export function unlinkedContactCompliance(
  warningNotice: string = RC_CONTACT_WARNING_NOTICE,
): ContactCompliance {
  return {
    mobileLinked: false,
    aadhaarLinked: false,
    warningNotice,
  };
}

/**
 * True only for known placeholder numbers (not for missing/blank/masked).
 */
export function isDummyMobile(raw: string | null | undefined): boolean {
  if (raw == null) return false;
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length < 10) return false;
  const last10 = digits.slice(-10);
  return DUMMY_MOBILES.has(last10);
}

function pickMobileRaw(data: Record<string, unknown>): string | null {
  const mobileRaw =
    data.mobile_number ??
    data.mobileNumber ??
    data.masked_mobile ??
    data.maskedMobile ??
    data.owner_mobile ??
    data.rc_mobile_no ??
    null;

  if (mobileRaw === null || mobileRaw === undefined) return null;
  const s = String(mobileRaw).trim();
  return s.length > 0 ? s : null;
}

/**
 * Derive contactCompliance from a raw RC payload (Setu / Surepass / VAHAN).
 *
 * - Real mobile digits → linked
 * - Known dummy mobiles → unlinked (warn)
 * - Missing / blank / mask-only (common with less_info) → unknown → no warn
 * - Explicit aadhaar flags respected; otherwise follow mobile when known
 */
export function contactComplianceFromRcData(
  data: Record<string, unknown>,
): ContactCompliance {
  const mobileStr = pickMobileRaw(data);
  const lessInfo =
    data.less_info === true ||
    String(data.less_info ?? '').toLowerCase() === 'true';

  let mobileLinked: boolean;
  let mobileKnown = false;

  if (mobileStr && isDummyMobile(mobileStr)) {
    mobileLinked = false;
    mobileKnown = true;
  } else if (mobileStr && String(mobileStr).replace(/\D/g, '').length >= 10) {
    mobileLinked = true;
    mobileKnown = true;
  } else if (mobileStr && String(mobileStr).replace(/\D/g, '').length > 0) {
    // Masked-but-present (e.g. 98******21) → treat as seeded
    mobileLinked = true;
    mobileKnown = true;
  } else {
    // Omitted by provider — do not accuse user of non-seeding
    mobileLinked = true;
    mobileKnown = false;
  }

  const aadhaarFlag =
    data.aadhaar_flag ??
    data.aadhaarFlag ??
    data.aadhaar_linked ??
    data.aadhaarLinked ??
    data.is_aadhaar_linked ??
    null;

  let aadhaarLinked: boolean;
  let aadhaarKnown = false;

  if (typeof aadhaarFlag === 'boolean') {
    aadhaarLinked = aadhaarFlag;
    aadhaarKnown = true;
  } else if (aadhaarFlag == null || aadhaarFlag === '') {
    // No signal: if mobile known unlinked, inherit; else assume OK
    aadhaarLinked = mobileKnown ? mobileLinked : true;
    aadhaarKnown = mobileKnown && !mobileLinked;
  } else {
    const s = String(aadhaarFlag).trim().toLowerCase();
    if (['y', 'yes', 'true', '1', 'linked', 'seeded'].includes(s)) {
      aadhaarLinked = true;
      aadhaarKnown = true;
    } else if (['n', 'no', 'false', '0', 'unlinked', 'not_linked'].includes(s)) {
      aadhaarLinked = false;
      aadhaarKnown = true;
    } else {
      aadhaarLinked = mobileKnown ? mobileLinked : true;
      aadhaarKnown = false;
    }
  }

  const maskedMobile = mobileStr ? maskMobile(mobileStr) : undefined;

  // Only show fine warning when we have positive evidence of unlinked.
  const showWarning =
    (mobileKnown && !mobileLinked) || (aadhaarKnown && !aadhaarLinked);

  if (lessInfo && !showWarning) {
    // Intentional no-op log left to provider callers if needed
  }

  return {
    mobileLinked,
    aadhaarLinked,
    maskedMobile,
    warningNotice: showWarning ? RC_CONTACT_WARNING_NOTICE : undefined,
  };
}

function maskMobile(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  const last10 = digits.slice(-10);
  if (last10.length < 10) return '******';
  return `${last10.slice(0, 2)}******${last10.slice(-2)}`;
}
