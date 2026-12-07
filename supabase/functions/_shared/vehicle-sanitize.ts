/**
 * In-memory vehicle scrubber — data minimization before persist / client return.
 * Never log raw vendor JSON. Never keep addresses, phones, or full chassis.
 */

import type { StandardVehicleCompliance } from './types.ts';
import { linkedContactCompliance } from './providers/contact-compliance.ts';

/** Strict 30-day upstream cache window (security / API-balance protection). */
export const VEHICLE_CACHE_TTL_DAYS = 30;

export const MASKED_CHASSIS_MESSAGE =
  'Upstream RTO record has masked chassis details; please try again later';

export function vehicleCacheUntilIso(from: Date = new Date()): string {
  const d = new Date(from.getTime());
  d.setUTCDate(d.getUTCDate() + VEHICLE_CACHE_TTL_DAYS);
  return d.toISOString();
}

export function isCachedUntilFresh(
  cachedUntil: string | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!cachedUntil) return false;
  const ts = new Date(cachedUntil).getTime();
  if (Number.isNaN(ts)) return false;
  return ts > now.getTime();
}

/**
 * ISO 3779 VINs never use I/O/Q — users often misread 0↔O and 1↔I.
 * Apply confusion mapping only to the first 17 alphanumeric characters
 * (core VIN); leave any plant / month-year suffix as-is.
 */
export function applyVinIoqConfusion(alnumUpper: string): string {
  const head = alnumUpper
    .slice(0, 17)
    .replace(/O/g, '0')
    .replace(/I/g, '1')
    .replace(/Q/g, '0');
  return head + alnumUpper.slice(17);
}

export type ChassisIdentity = {
  fullNormalized: string;
  coreVin: string;
  /** Preferred DB last-5 = coreVin.slice(-5). */
  storageLast5: string | null;
  /** fullNormalized.slice(-5) when it differs from storageLast5. */
  altLast5: string | null;
};

/**
 * Parse RC / VAHAN chassis into core VIN + full normalized forms.
 * Handles `MA3…700400~AS` / `*` plant suffixes and >17 alnum strings.
 */
export function parseChassisIdentity(
  raw: string | null | undefined,
): ChassisIdentity | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim().toUpperCase();
  if (!trimmed) return null;

  const beforeDelim = (trimmed.split(/[~*]/)[0] ?? trimmed).trim();
  let fullAlnum = trimmed.replace(/[^A-Z0-9]/g, '');
  let coreAlnum = beforeDelim.replace(/[^A-Z0-9]/g, '');

  if (!/[~*]/.test(trimmed) && fullAlnum.length > 17) {
    coreAlnum = fullAlnum.slice(0, 17);
  } else if (coreAlnum.length > 17) {
    coreAlnum = coreAlnum.slice(0, 17);
  }

  fullAlnum = applyVinIoqConfusion(fullAlnum);
  coreAlnum = applyVinIoqConfusion(coreAlnum);

  if (fullAlnum.length < 5 && coreAlnum.length < 5) return null;

  const coreVin = coreAlnum.length >= 5 ? coreAlnum : fullAlnum;
  const fullNormalized = fullAlnum.length >= 5 ? fullAlnum : coreVin;
  const storageLast5 =
    coreVin.length >= 5 ? coreVin.slice(-5) : null;
  const fullLast5 =
    fullNormalized.length >= 5 ? fullNormalized.slice(-5) : null;
  const altLast5 =
    fullLast5 && storageLast5 && fullLast5 !== storageLast5
      ? fullLast5
      : fullLast5 && !storageLast5
      ? fullLast5
      : null;

  return {
    fullNormalized,
    coreVin,
    storageLast5,
    altLast5: altLast5 && altLast5 !== storageLast5 ? altLast5 : null,
  };
}

const PLACEHOLDER_CHASSIS = new Set([
  'NA',
  'N/A',
  'NULL',
  'NONE',
  'NIL',
  'UNDEFINED',
  'UNKNOWN',
  'NOTAVAILABLE',
  'NOTAPPLICABLE',
  'MASKED',
  'REDACTED',
  'HIDDEN',
  'UNAVAILABLE',
]);

/** True when upstream chassis is missing, placeholder, too short, or masked. */
export function isMaskedChassisNumber(
  raw: string | null | undefined,
): boolean {
  if (raw === null || raw === undefined) return true;
  const original = String(raw).trim();
  if (!original) return true;

  const upper = original.toUpperCase();
  const alnum = upper.replace(/[^A-Z0-9]/g, '');

  // Provider placeholders that otherwise become junk last-5 (e.g. "Not Available" → LABLE).
  if (PLACEHOLDER_CHASSIS.has(alnum) || PLACEHOLDER_CHASSIS.has(upper.replace(/\s+/g, ''))) {
    return true;
  }
  if (/^(NOT\s*AVAILABLE|NOT\s*APPLICABLE|N\.?A\.?)$/i.test(original)) {
    return true;
  }

  // Redaction markers (not single X/Y — those are valid ISO 3779 VIN letters).
  if (/\*{2,}/.test(original) || /#{2,}/.test(original)) return true;
  // Long X/Y runs are provider masks (mock uses XXXXX / YYYYY).
  if (/X{3,}/.test(upper) || /Y{3,}/.test(upper)) return true;

  const identity = parseChassisIdentity(original);
  if (!identity?.storageLast5) return true;

  const last5 = identity.storageLast5;
  if (last5.length < 5) return true;
  // All five chars identical (XXXXX / 00000) — never a real RC suffix we accept.
  if (/^([A-Z0-9])\1{4}$/.test(last5)) return true;
  if (PLACEHOLDER_CHASSIS.has(last5)) return true;
  if (/\*/.test(last5) || /#/.test(last5)) return true;

  return false;
}

/** Stored DB last-5 that must never be used for ownership proof. */
export function isPoisonedStoredChassisLast5(
  raw: string | null | undefined,
): boolean {
  if (!raw) return true;
  return isMaskedChassisNumber(raw);
}

/**
 * Normalize a user-typed chassis suffix (last 5) with IOQ confusion mapping.
 */
export function normalizeChassisLast5(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  const cleaned = applyVinIoqConfusion(
    String(raw).toUpperCase().replace(/[^A-Z0-9]/g, ''),
  );
  if (cleaned.length < 5) return null;
  const last5 = cleaned.slice(-5);
  return /^[A-Z0-9]{5}$/.test(last5) ? last5 : null;
}

/**
 * Preferred last-5 for persistence = core VIN end (not plant-suffix end).
 */
export function chassisLast5ForStorage(
  raw: string | null | undefined,
): string | null {
  if (isMaskedChassisNumber(raw)) return null;
  return parseChassisIdentity(raw)?.storageLast5 ?? null;
}

/**
 * Accept user last-5 if it matches coreVin OR fullNormalized last-5
 * (IOQ-normalized). `chassisRawOrStored` may be a full RC chassis or a
 * stored 5-char fragment; `altLast5` covers the plant-suffix end when known.
 */
export function chassisSuffixMatches(
  userSuffix: string | null | undefined,
  chassisRawOrStored: string | null | undefined,
  altLast5?: string | null,
): boolean {
  const user = normalizeChassisLast5(userSuffix);
  if (!user) return false;

  const identity = parseChassisIdentity(chassisRawOrStored);
  const candidates = new Set<string>();
  if (identity?.storageLast5) candidates.add(identity.storageLast5);
  if (identity?.altLast5) candidates.add(identity.altLast5);
  if (identity?.coreVin && identity.coreVin.length >= 5) {
    candidates.add(identity.coreVin.slice(-5));
  }
  if (identity?.fullNormalized && identity.fullNormalized.length >= 5) {
    candidates.add(identity.fullNormalized.slice(-5));
  }

  const alt = normalizeChassisLast5(altLast5);
  if (alt) candidates.add(alt);

  // Stored-only last5 path (cache hit): treat the fragment itself as a candidate.
  const storedFrag = normalizeChassisLast5(chassisRawOrStored);
  if (storedFrag) candidates.add(storedFrag);

  return candidates.has(user);
}

/**
 * Extract only compliance-safe fields. Discards addresses, phones,
 * owner identity, and any unexpected extras. Keeps garage-useful RC
 * compliance metadata (insurance company, PUC no, class, RTO, status).
 */
export function scrubVehicleCompliance(
  raw: StandardVehicleCompliance,
): StandardVehicleCompliance {
  const chassisLast5 =
    normalizeChassisLast5(raw.chassisLast5) ??
    chassisLast5ForStorage(raw.chassisLast5) ??
    undefined;
  const chassisAltLast5 =
    normalizeChassisLast5(raw.chassisAltLast5) ?? undefined;
  const engineLast5 = normalizeChassisLast5(raw.engineLast5) ?? undefined;
  const mobileLinked = raw.contactCompliance?.mobileLinked !== false;
  const aadhaarLinked = raw.contactCompliance?.aadhaarLinked !== false;
  const registrationDate = String(raw.registrationDate ?? '').trim().slice(0, 32);
  const vehicleClass = String(raw.vehicleClass ?? '').trim().slice(0, 120) || null;
  const rto = String(raw.rto ?? '').trim().slice(0, 120) || null;
  const rcStatus = String(raw.rcStatus ?? '').trim().slice(0, 64) || null;
  const pucNumber = String(raw.puc?.pucNumber ?? '').trim().slice(0, 64) || undefined;
  const companyName =
    String(raw.insurance?.companyName ?? '').trim().slice(0, 160) || null;
  const policyNumber =
    String(raw.insurance?.policyNumber ?? '').trim().slice(0, 64) || undefined;

  return {
    regNumber: raw.regNumber,
    chassisLast5,
    chassisAltLast5:
      chassisAltLast5 && chassisAltLast5 !== chassisLast5
        ? chassisAltLast5
        : undefined,
    engineLast5,
    makerModel: (raw.makerModel || '').slice(0, 200),
    fuelType: raw.fuelType || 'OTHER',
    registrationDate,
    vehicleClass,
    rto,
    rcStatus,
    puc: {
      isValid: Boolean(raw.puc?.isValid),
      validUpto: raw.puc?.validUpto ?? null,
      daysRemaining: Number(raw.puc?.daysRemaining) || 0,
      pucNumber,
    },
    insurance: {
      isValid: Boolean(raw.insurance?.isValid),
      validUpto: raw.insurance?.validUpto ?? null,
      companyName,
      policyNumber,
    },
    fitness: {
      validUpto: raw.fitness?.validUpto ?? null,
    },
    contactCompliance: linkedContactCompliance({
      mobileLinked,
      aadhaarLinked,
      // Never forward masked citizen mobiles to clients / DB.
      maskedMobile: undefined,
      warningNotice:
        !mobileLinked || !aadhaarLinked
          ? 'Mobile and Aadhaar not seeded in VAHAN database. Rs 1,000 fine risk.'
          : undefined,
    }),
    fastagStatus: raw.fastagStatus ?? null,
    fastagBank: null,
  };
}

/**
 * Zero-knowledge client projection: never return chassis/engine fragments.
 * Ownership proof stays server-side only (compare last-5, store last-5).
 */
export function toClientVehicle(
  raw: StandardVehicleCompliance,
): StandardVehicleCompliance {
  const scrubbed = scrubVehicleCompliance(raw);
  return {
    ...scrubbed,
    chassisLast5: undefined,
    chassisAltLast5: undefined,
    engineLast5: undefined,
  };
}
