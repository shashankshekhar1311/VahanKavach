/**
 * sync-vehicle — hardened Module 2
 *
 * Security:
 *   - Bearer JWT required (no anonymous lookups).
 *   - Strict Indian plate sanitization.
 *   - 30-day cached_until reuse (protects upstream API balance).
 *   - Daily paid-lookup quota via public.check_user_lookup_quota.
 *   - In-memory scrubber: never persist/log addresses, phones, full chassis, raw vendor JSON.
 *   - Zero-knowledge ownership: chassis last-5 match → is_verified_owner.
 *   - Typo wallet-protection: always cache vehicle on RC hit, even if chassis verification fails.
 *   - Fair billing: deduct live sync credit ONLY after upstream returns valid data.
 *
 * Ownership / billing:
 *   - CLAIM: chassisLast5 required + entitlement gate.
 *   - REFRESH: owned + entitled vehicle only.
 *   - Plate owned by another verified account → 409.
 *
 * Body (camelCase or snake_case):
 *   { regNumber|reg_number, mode?, chassisLast5|chassis_last5?, forceRefresh? }
 */

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { z } from 'https://esm.sh/zod@3.23.8';

import { jsonResponse, optionsResponse, rateLimitedResponse } from '../_shared/cors.ts';
import {
  challansFromDbRows,
  computeCompliance,
  toDateOnly,
  vehicleFromDbRow,
  type DbChallanRow,
  type DbVehicleRow,
} from '../_shared/compliance.ts';
import { recordOpsEvent } from '../_shared/ops/events.ts';
import {
  CircuitOpenError,
  createVehicleDataProvider,
  ProviderHttpError,
  resolveVehicleProviderMode,
  VehicleProviderConfigError,
} from '../_shared/providers/index.ts';
import { linkedContactCompliance } from '../_shared/providers/contact-compliance.ts';
import {
  chassisSuffixMatches,
  isCachedUntilFresh,
  isPoisonedStoredChassisLast5,
  MASKED_CHASSIS_MESSAGE,
  normalizeChassisLast5,
  scrubVehicleCompliance,
  toClientVehicle,
  vehicleCacheUntilIso,
} from '../_shared/vehicle-sanitize.ts';

import type {
  ApiResponse,
  ChallanItem,
  StandardVehicleCompliance,
  SyncVehicleResponseData,
} from '../_shared/types.ts';
import { toDbChallanStatus } from '../_shared/types.ts';
import { InvalidRegistrationError } from '../_shared/utils/registration.ts';
import {
  assertCanClaimVehicle,
  assertVehicleEntitledForRefresh,
  grantVehicleEntitlement,
} from '../_shared/billing/entitlements.ts';
import {
  assertAndConsumeLiveSync,
  assertLiveSyncAvailable,
  LiveSyncEntitlementError,
} from '../_shared/billing/plans.ts';
import {
  assertStrictIndianVehicleNumber,
  assertUserLookupQuota,
  assertVehicleLookupRateLimit,
  clientIpFromRequest,
  dailyLookupQuotaForPro,
  DEFAULT_DAILY_LOOKUP_QUOTA,
  plateAuditHash,
  RateLimitError,
  SecurityValidationError,
  userAgentFromRequest,
  writeAuditLog,
} from '../_shared/security.ts';
import {
  assertActiveVehicleConsent,
  assertAgeAttestedAdult,
  assertFreshConsentGrant,
  assertGrantedRcLookupConsent,
  ConsentRequiredError,
  ConsentVersionError,
  grantClaimPurposesFromCheckbox,
  recordConsentGrant,
} from '../_shared/consent.ts';
import { safeError, safeLog } from '../_shared/logger.ts';
import { notificationDispatcher } from '../_shared/notifications/dispatcher.ts';

const RequestSchema = z
  .object({
    regNumber: z.string().optional(),
    reg_number: z.string().optional(),
    forceRefresh: z.boolean().optional().default(false),
    mode: z.enum(['claim', 'refresh', 'challan_refresh']).optional(),
    challanRefresh: z.boolean().optional().default(false),
    challan_refresh: z.boolean().optional(),
    chassisLast5: z.string().optional(),
    chassis_last5: z.string().optional(),
    consentAccepted: z.boolean().optional(),
    consent_accepted: z.boolean().optional(),
    consentTextVersion: z.string().optional(),
    consent_text_version: z.string().optional(),
    consentRcLookup: z.boolean().optional(),
    consent_rc_lookup: z.boolean().optional(),
  })
  .refine((d) => Boolean(d.regNumber?.trim() || d.reg_number?.trim()), {
    message: 'regNumber is required',
  });

const MAX_CLAIM_REJECTS_PER_HOUR = 8;
const CHASSIS_LOCKOUT_MAX = 3;
const RC_NOT_FOUND_MESSAGE =
  'RC record not found. This plate was not matched in VAHAN. Try again after 24 hours if you believe this is wrong.';

const VEHICLE_SELECT =
  'id, user_id, reg_number, chassis_last_5, engine_last_5, maker_model, fuel_type, puc_expiry_date, insurance_expiry_date, fitness_expiry_date, fastag_status, fastag_bank, last_polled_at, challan_polled_at, cached_until, is_verified_owner, rc_mobile_linked, rc_aadhaar_linked, rc_contact_warning, registration_date, insurance_company, insurance_policy_number, puc_number, vehicle_class, rto, rc_status';

const CHALLAN_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function isChallanCacheFresh(polledAt: string | null | undefined): boolean {
  if (!polledAt) return false;
  const ts = new Date(polledAt).getTime();
  if (Number.isNaN(ts)) return false;
  return Date.now() - ts < CHALLAN_CACHE_TTL_MS;
}

function autoFetchChallansOnRcSync(): boolean {
  return resolveVehicleProviderMode() !== 'apisathi';
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') {
    return optionsResponse();
  }

  if (req.method !== 'POST') {
    return jsonResponse(
      { success: false, error: 'Method not allowed. Use POST.' } satisfies ApiResponse<never>,
      405,
    );
  }

  try {
    const authHeader = req.headers.get('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return jsonResponse(
        {
          success: false,
          error: 'Missing or invalid Authorization header. Expected Bearer <JWT>.',
        } satisfies ApiResponse<never>,
        401,
      );
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
    if (!supabaseUrl || !supabaseAnonKey) {
      return jsonResponse(
        {
          success: false,
          error: 'Server misconfiguration: SUPABASE_URL / SUPABASE_ANON_KEY missing.',
        } satisfies ApiResponse<never>,
        500,
      );
    }

    const supabase: SupabaseClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return jsonResponse(
        {
          success: false,
          error: 'Unauthorized. Provide a valid Supabase Auth JWT.',
        } satisfies ApiResponse<never>,
        401,
      );
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return jsonResponse(
        {
          success: false,
          error:
            'Invalid JSON body. Expected { regNumber|reg_number, chassisLast5|chassis_last5?, forceRefresh? }.',
        } satisfies ApiResponse<never>,
        400,
      );
    }

    const parsed = RequestSchema.safeParse(body);
    if (!parsed.success) {
      return jsonResponse(
        {
          success: false,
          error: parsed.error.issues.map((i) => i.message).join('; '),
        } satisfies ApiResponse<never>,
        400,
      );
    }

    const ip = clientIpFromRequest(req);
    const userAgent = userAgentFromRequest(req);
    const rate = assertVehicleLookupRateLimit(ip);

    const rawReg = parsed.data.regNumber ?? parsed.data.reg_number ?? '';
    const regNumber = assertStrictIndianVehicleNumber(rawReg);
    const forceRefreshRequested = parsed.data.forceRefresh;
    const chassisSubmitted = assertOptionalChassisLast5(
      parsed.data.chassisLast5 ?? parsed.data.chassis_last5,
    );

    const admin = createServiceClient();
    const plateHash = await plateAuditHash(regNumber);
    await writeAuditLog(admin, {
      userId: user.id,
      eventType: 'VEHICLE_LOOKUP',
      ipAddress: ip,
      userAgent,
      requestPayload: {
        plateHash,
        mode: parsed.data.mode ?? null,
        forceRefreshRequested,
        rateRemaining: rate.remaining,
        hasChassisProof: Boolean(chassisSubmitted),
      },
    });

    const { data: existingAny, error: vehicleLookupError } = await admin
      .from('vehicles')
      .select(VEHICLE_SELECT)
      .eq('reg_number', regNumber)
      .maybeSingle();

    if (vehicleLookupError) {
      console.error('vehicles lookup failed', vehicleLookupError.message);
      return jsonResponse(
        { success: false, error: 'Failed to query vehicles.' } satisfies ApiResponse<never>,
        500,
      );
    }

    const existingVehicle = (existingAny as DbVehicleRow | null) ?? null;

    // Plate already attached to another account — never serve or re-claim.
    if (existingVehicle?.user_id && existingVehicle.user_id !== user.id) {
      if (chassisSubmitted) {
        await recordClaimAttempt(admin, user.id, regNumber, chassisSubmitted, 'conflict');
      }
      return jsonResponse(
        {
          success: false,
          error:
            'This registration number is already linked to another VahanKavach account.',
        } satisfies ApiResponse<never>,
        409,
      );
    }

    const ownedByCaller =
      Boolean(existingVehicle?.user_id) && existingVehicle?.user_id === user.id;

    const challanRefreshRequested =
      parsed.data.challanRefresh === true ||
      parsed.data.challan_refresh === true ||
      parsed.data.mode === 'challan_refresh';

    const mode =
      challanRefreshRequested
        ? 'challan_refresh'
        : parsed.data.mode ??
          (ownedByCaller ? 'refresh' : 'claim');

    // --- Age attestation (18+) before personal data processing ----------------
    try {
      await assertAgeAttestedAdult(admin, user.id);
    } catch (err) {
      if (err instanceof ConsentRequiredError) {
        return jsonResponse(
          {
            success: false,
            error: err.message,
            data: { code: 'AGE_ATTESTATION_REQUIRED' },
          } as ApiResponse<{ code: string }>,
          403,
        );
      }
      throw err;
    }

    // --- DPDP consent BEFORE any personal data attach/serve/upstream ----------
    // Claim: fresh checkboxes → grant purposes → require GRANTED AGE + VAHAN_RC_LOOKUP.
    // Refresh: durable vehicle consent + active purpose grants.
    let freshConsentVersion: string | null = null;
    if (mode === 'claim' || (!ownedByCaller && Boolean(chassisSubmitted))) {
      try {
        const fresh = assertFreshConsentGrant(parsed.data);
        freshConsentVersion = fresh.version;
        await grantClaimPurposesFromCheckbox(admin, {
          userId: user.id,
          version: fresh.version,
        });
        await assertGrantedRcLookupConsent(admin, user.id);
      } catch (err) {
        if (
          err instanceof ConsentRequiredError ||
          err instanceof ConsentVersionError
        ) {
          return jsonResponse(
            {
              success: false,
              error: err.message,
              data: { code: err.code },
            } as ApiResponse<{ code: string }>,
            403,
          );
        }
        throw err;
      }
    } else if (ownedByCaller && existingVehicle?.id) {
      try {
        await assertActiveVehicleConsent(admin, user.id, existingVehicle.id);
        await assertGrantedRcLookupConsent(admin, user.id);
      } catch (err) {
        if (err instanceof ConsentRequiredError) {
          return jsonResponse(
            {
              success: false,
              error: err.message,
              data: { code: err.code },
            } as ApiResponse<{ code: string }>,
            403,
          );
        }
        throw err;
      }
    }

    // --- 24h negative cache: never re-call Deepvue for known-missing plates -----
    const negative = await getFreshNegativeLookup(admin, regNumber);
    if (negative) {
      await recordVehicleLookup(admin, user.id, regNumber, true);
      return jsonResponse(
        {
          success: false,
          error: RC_NOT_FOUND_MESSAGE,
          data: {
            code: 'RC_NOT_FOUND_CACHED',
            reason: negative.reason,
            expiresAt: negative.expires_at,
          },
        } as ApiResponse<{
          code: string;
          reason: string;
          expiresAt: string;
        }>,
        404,
      );
    }

    if (mode === 'challan_refresh') {
      return await refreshChallansOnDemand(
        admin,
        user.id,
        existingVehicle,
        ownedByCaller,
        regNumber,
        forceRefreshRequested,
        ip,
        userAgent,
      );
    }

    // --- Hard 30-day cache (forceRefresh cannot bypass; protects API balance) -----
    // Exception: poisoned/masked chassis_last_5 must not block re-claim — clear & fall through.
    const cachedChassisPoisoned = isPoisonedStoredChassisLast5(
      existingVehicle?.chassis_last_5,
    );
    if (
      existingVehicle &&
      isCachedUntilFresh(existingVehicle.cached_until) &&
      !(cachedChassisPoisoned && chassisSubmitted && !ownedByCaller)
    ) {
      await recordVehicleLookup(admin, user.id, regNumber, true);

      if (chassisSubmitted) {
        const storedMatch = chassisSuffixMatches(
          chassisSubmitted,
          existingVehicle.chassis_last_5,
        );
        if (storedMatch) {
          if (!ownedByCaller) {
            await attachVerifiedOwner(
              admin,
              existingVehicle.id,
              user.id,
              chassisSubmitted,
            );
            existingVehicle.user_id = user.id;
            existingVehicle.is_verified_owner = true;
            existingVehicle.chassis_last_5 = chassisSubmitted;
            if (freshConsentVersion) {
              await recordConsentGrant(admin, {
                userId: user.id,
                vehicleId: existingVehicle.id,
                version: freshConsentVersion,
                ipAddress: ip,
                userAgent,
              });
            }
          }
        } else if (!ownedByCaller) {
          // Cache-first: wrong chassis never triggers a second Deepvue call.
          const lock = await assertChassisClaimAllowed(
            admin,
            user.id,
            regNumber,
          );
          await recordClaimAttempt(
            admin,
            user.id,
            regNumber,
            chassisSubmitted,
            'rejected',
          );
          const after = await getChassisLockoutStatus(
            admin,
            user.id,
            regNumber,
          );
          return chassisMismatchResponse(after, lock);
        }
      } else if (!ownedByCaller) {
        return jsonResponse(
          {
            success: false,
            error:
              'Ownership proof required. Enter the last 5 characters of the chassis number from your RC.',
          } satisfies ApiResponse<never>,
          403,
        );
      }

      return await respondFromCache(admin, existingVehicle);
    }

    if (existingVehicle && cachedChassisPoisoned) {
      safeLog('Clearing poisoned chassis_last_5 before live claim', {
        plateHash,
        chassis_last_5: existingVehicle.chassis_last_5,
      });
      await admin
        .from('vehicles')
        .update({
          chassis_last_5: null,
          engine_last_5: null,
          cached_until: new Date(0).toISOString(),
          last_polled_at: null,
          is_verified_owner: false,
        })
        .eq('id', existingVehicle.id);
      existingVehicle.chassis_last_5 = null;
      existingVehicle.cached_until = new Date(0).toISOString();
    }

    // --- REFRESH path (owned vehicles only) -----------------------------------
    if (mode === 'refresh') {
      if (!ownedByCaller || !existingVehicle) {
        return jsonResponse(
          {
            success: false,
            error:
              'Refresh is only allowed for vehicles you already own. Use Protect with chassis last 5 to claim first.',
          } satisfies ApiResponse<never>,
          403,
        );
      }

      const entitled = await assertVehicleEntitledForRefresh(admin, existingVehicle.id);
      if (!entitled.ok) {
        return jsonResponse(
          { success: false, error: entitled.message } satisfies ApiResponse<never>,
          402,
        );
      }

      await enforceDailyQuota(admin, user.id);
      // Pre-check paid entitlement before any Deepvue spend (consume after SUCCESS).
      await assertLiveSyncAvailable(admin, user.id);
      return await syncFromUpstream(admin, user.id, existingVehicle.id, regNumber, {
        chassisSubmitted,
        attachOwner: true,
        verifiedOwner: true,
      }, ip, userAgent);
    }

    // --- CLAIM path (New or unlinked vehicle) ---------------------------------
    // Consent already enforced above (freshConsentVersion set).
    if (!chassisSubmitted) {
      return jsonResponse(
        {
          success: false,
          error:
            'Ownership proof required. Enter the last 5 characters of the chassis number from your RC to claim this vehicle.',
        } satisfies ApiResponse<never>,
        403,
      );
    }
    if (!freshConsentVersion) {
      return jsonResponse(
        {
          success: false,
          error:
            'DPDP consent is required before processing vehicle personal data. Accept the consent checkbox and try again.',
          data: { code: 'CONSENT_REQUIRED' },
        } as ApiResponse<{ code: string }>,
        403,
      );
    }

    const claimGate = await assertCanClaimVehicle(admin, user.id);
    if (!claimGate.ok) {
      return jsonResponse(
        {
          success: false,
          error: claimGate.message,
          data: { code: claimGate.code, vehicleQtyNeeded: claimGate.vehicleQtyNeeded },
        } as ApiResponse<{ code: string; vehicleQtyNeeded: number }>,
        402,
      );
    }

    const recentRejects = await countRecentRejects(admin, user.id);
    if (recentRejects >= MAX_CLAIM_REJECTS_PER_HOUR) {
      return jsonResponse(
        {
          success: false,
          error:
            'Too many failed ownership checks. Wait up to an hour before trying again.',
        } satisfies ApiResponse<never>,
        429,
      );
    }

    const lockBefore = await assertChassisClaimAllowed(
      admin,
      user.id,
      regNumber,
    );

    // Quota + paid live-sync availability BEFORE Deepvue (zero wallet drain).
    await enforceDailyQuota(admin, user.id);
    await assertLiveSyncAvailable(admin, user.id);

    const providerMode = resolveVehicleProviderMode();
    const provider = createVehicleDataProvider();
    let upstreamRaw: StandardVehicleCompliance;

    try {
      upstreamRaw = await provider.getVehicleDetails(regNumber);
    } catch (upstreamErr) {
      if (
        upstreamErr instanceof ProviderHttpError &&
        upstreamErr.status === 404
      ) {
        await upsertNegativeLookup(admin, regNumber, 'INVALID_RC_NUMBER');
        await recordVehicleLookup(admin, user.id, regNumber, false);
        void recordOpsEvent(admin, {
          eventType: 'protect_fail',
          userId: user.id,
          provider: providerMode,
          metadata: { regNumber, code: 'RC_NOT_FOUND' },
        });
        return jsonResponse(
          {
            success: false,
            error: RC_NOT_FOUND_MESSAGE,
            data: { code: 'RC_NOT_FOUND', cachedForHours: 24 },
          } as ApiResponse<{ code: string; cachedForHours: number }>,
          404,
        );
      }
      if (
        upstreamErr instanceof ProviderHttpError &&
        (upstreamErr.status === 422 ||
          upstreamErr.message === MASKED_CHASSIS_MESSAGE)
      ) {
        // Masked chassis: do not cache a broken last-5; do not burn credits.
        await recordVehicleLookup(admin, user.id, regNumber, false);
        void recordOpsEvent(admin, {
          eventType: 'protect_fail',
          userId: user.id,
          provider: providerMode,
          metadata: { regNumber, code: 'CHASSIS_MASKED_UPSTREAM' },
        });
        return jsonResponse(
          {
            success: false,
            error: MASKED_CHASSIS_MESSAGE,
            data: { code: 'CHASSIS_MASKED_UPSTREAM' },
          } as ApiResponse<{ code: string }>,
          422,
        );
      }
      void recordOpsEvent(admin, {
        eventType: 'protect_fail',
        userId: user.id,
        provider: providerMode,
        metadata: {
          regNumber,
          code: 'UPSTREAM_ERROR',
          status:
            upstreamErr instanceof ProviderHttpError
              ? upstreamErr.status
              : undefined,
        },
      });
      // Upstream failed: credit is preserved untouched
      throw upstreamErr;
    }

    const scrubbed = scrubVehicleCompliance({ ...upstreamRaw, regNumber });
    const upstreamChassis = normalizeChassisLast5(scrubbed.chassisLast5);
    // Reject mock/placeholder chassis (XXXXX) — do not gate on engine last-5.
    if (!upstreamChassis || isPoisonedStoredChassisLast5(upstreamChassis)) {
      await recordVehicleLookup(admin, user.id, regNumber, false);
      return jsonResponse(
        {
          success: false,
          error: MASKED_CHASSIS_MESSAGE,
          data: { code: 'CHASSIS_MASKED_UPSTREAM' },
        } as ApiResponse<{ code: string }>,
        422,
      );
    }

    const isChassisMatch = chassisSuffixMatches(
      chassisSubmitted,
      scrubbed.chassisLast5,
      scrubbed.chassisAltLast5,
    );

    // Cache RC metadata for cost protection, but never persist a chassis suffix
    // that failed ownership proof when it could poison the 30-day cache.
    // On mismatch: store chassis_last_5 = null so the next Protect can re-fetch.
    const vehicleRow = await upsertVehicle(admin, {
      userId: isChassisMatch ? user.id : null,
      existingId: existingVehicle?.id,
      vehicle: scrubbed,
      chassisLast5: isChassisMatch ? upstreamChassis : null,
      isVerifiedOwner: isChassisMatch,
    });

    if (!isChassisMatch) {
      safeLog('chassis mismatch after live RC', {
        plateHash,
        submittedLast5: chassisSubmitted,
        upstreamLast5: scrubbed.chassisLast5 ?? null,
        upstreamAltLast5: scrubbed.chassisAltLast5 ?? null,
      });
      await recordClaimAttempt(admin, user.id, regNumber, chassisSubmitted, 'rejected');
      await recordVehicleLookup(admin, user.id, regNumber, false);
      const after = await getChassisLockoutStatus(admin, user.id, regNumber);
      return chassisMismatchResponse(after, lockBefore);
    }

    // Chassis verified: fetch challans, persist, THEN consume credit (zero-leakage).
    await recordClaimAttempt(admin, user.id, regNumber, chassisSubmitted, 'verified');

    try {
      await recordConsentGrant(admin, {
        userId: user.id,
        vehicleId: vehicleRow.id,
        version: freshConsentVersion,
        ipAddress: ip !== 'unknown' ? ip : null,
        userAgent,
      });
    } catch (consentErr) {
      safeError(
        'consent_audit_logs insert failed',
        consentErr instanceof Error ? consentErr.message : consentErr,
      );
      return jsonResponse(
        {
          success: false,
          error: 'Could not record consent. Try Protect again.',
          data: { code: 'CONSENT_RECORD_FAILED' },
        } as ApiResponse<{ code: string }>,
        500,
      );
    }

    const upstreamChallans = autoFetchChallansOnRcSync()
      ? await provider.getPendingChallans(
        regNumber,
        scrubbed.chassisLast5 ?? undefined,
      )
      : [];

    await upsertChallans(admin, vehicleRow.id, upstreamChallans);
    await assertAndConsumeLiveSync(admin, user.id);
    await grantVehicleEntitlement(admin, user.id, vehicleRow.id, claimGate.mode);
    await recordVehicleLookup(admin, user.id, regNumber, false);

    void recordOpsEvent(admin, {
      eventType: 'protect_ok',
      userId: user.id,
      provider: providerMode,
      metadata: {
        plateHash,
        challanCount: upstreamChallans.length,
        creditConsumed: true,
      },
    });

    await writeAuditLog(admin, {
      userId: user.id,
      eventType: 'CHALLAN_QUERY',
      ipAddress: ip,
      userAgent,
      requestPayload: {
        plateHash,
        challanCount: upstreamChallans.length,
        source: 'UPSTREAM',
      },
    });

    const clientVehicle = toClientVehicle(scrubbed);
    const payload: SyncVehicleResponseData = {
      source: 'UPSTREAM',
      vehicle: clientVehicle,
      challans: upstreamChallans,
      compliance: computeCompliance(clientVehicle, upstreamChallans),
    };

    return jsonResponse({
      success: true,
      data: payload,
    } satisfies ApiResponse<SyncVehicleResponseData>);
  } catch (err) {
    return handleError(err);
  }
});

async function enforceDailyQuota(
  admin: SupabaseClient,
  userId: string,
): Promise<void> {
  const { data: profile } = await admin
    .from('profiles')
    .select('is_pro')
    .eq('id', userId)
    .maybeSingle();

  const maxDaily =
    profile?.is_pro === true
      ? dailyLookupQuotaForPro()
      : DEFAULT_DAILY_LOOKUP_QUOTA;

  await assertUserLookupQuota(admin, userId, maxDaily);
}

async function recordVehicleLookup(
  admin: SupabaseClient,
  userId: string,
  regNumber: string,
  isCacheHit: boolean,
): Promise<void> {
  const { error } = await admin.from('vehicle_lookups').insert({
    user_id: userId,
    reg_number: regNumber,
    is_cache_hit: isCacheHit,
  });
  if (error) {
    console.error('vehicle_lookups insert failed', error.message);
  }
}

async function attachVerifiedOwner(
  admin: SupabaseClient,
  vehicleId: string,
  userId: string,
  chassisLast5: string,
): Promise<void> {
  const claimGate = await assertCanClaimVehicle(admin, userId);
  if (!claimGate.ok) {
    throw new HttpAppError(claimGate.message, 402);
  }

  const { error } = await admin
    .from('vehicles')
    .update({
      user_id: userId,
      chassis_last_5: chassisLast5,
      is_verified_owner: true,
    })
    .eq('id', vehicleId);

  if (error) {
    console.error('attachVerifiedOwner failed', error.message);
    throw new HttpAppError('Failed to attach verified ownership.', 500);
  }

  await grantVehicleEntitlement(admin, userId, vehicleId, claimGate.mode);
}

async function refreshChallansOnDemand(
  admin: SupabaseClient,
  userId: string,
  existingVehicle: DbVehicleRow | null,
  ownedByCaller: boolean,
  regNumber: string,
  forceRefresh: boolean,
  ip: string,
  userAgent: string | null,
): Promise<Response> {
  if (!ownedByCaller || !existingVehicle) {
    return jsonResponse(
      {
        success: false,
        error:
          'E-challan refresh is only allowed for vehicles you already own.',
      } satisfies ApiResponse<never>,
      403,
    );
  }

  const entitled = await assertVehicleEntitledForRefresh(
    admin,
    existingVehicle.id,
  );
  if (!entitled.ok) {
    return jsonResponse(
      { success: false, error: entitled.message } satisfies ApiResponse<never>,
      402,
    );
  }

  if (!forceRefresh && isChallanCacheFresh(existingVehicle.challan_polled_at)) {
    await recordVehicleLookup(admin, userId, regNumber, true);
    return await respondFromCache(admin, existingVehicle);
  }

  await enforceDailyQuota(admin, userId);
  await assertLiveSyncAvailable(admin, userId);

  const provider = createVehicleDataProvider();
  const fetchChallans = provider.fetchChallans?.bind(provider) ??
    ((plate: string) => provider.getPendingChallans(plate));

  let upstreamChallans: ChallanItem[];
  try {
    upstreamChallans = await fetchChallans(regNumber, {
      chassisNumber: existingVehicle.chassis_last_5,
      engineNumber: existingVehicle.engine_last_5,
    });
  } catch (upstreamErr) {
    void recordOpsEvent(admin, {
      eventType: 'protect_fail',
      userId,
      provider: resolveVehicleProviderMode(),
      metadata: {
        plateHash: await plateAuditHash(regNumber),
        code: 'CHALLAN_UPSTREAM_ERROR',
        status:
          upstreamErr instanceof ProviderHttpError
            ? upstreamErr.status
            : undefined,
      },
    });
    throw upstreamErr;
  }

  await admin
    .from('challans')
    .delete()
    .eq('vehicle_id', existingVehicle.id)
    .in('status', ['UNPAID', 'DISPUTED']);
  await upsertChallans(admin, existingVehicle.id, upstreamChallans);
  const nowIso = new Date().toISOString();
  const { error: pollError } = await admin
    .from('vehicles')
    .update({ challan_polled_at: nowIso })
    .eq('id', existingVehicle.id);
  if (pollError) {
    safeError('challan_polled_at update failed', pollError.message);
  }

  await assertAndConsumeLiveSync(admin, userId);
  await recordVehicleLookup(admin, userId, regNumber, false);

  const plateHash = await plateAuditHash(regNumber);
  void recordOpsEvent(admin, {
    eventType: 'protect_ok',
    userId,
    provider: resolveVehicleProviderMode(),
    metadata: {
      plateHash,
      challanCount: upstreamChallans.length,
      creditConsumed: true,
      source: 'CHALLAN_REFRESH',
    },
  });

  await writeAuditLog(admin, {
    userId,
    eventType: 'CHALLAN_QUERY',
    ipAddress: ip,
    userAgent,
    requestPayload: {
      plateHash,
      challanCount: upstreamChallans.length,
      source: 'UPSTREAM',
    },
  });

  existingVehicle.challan_polled_at = nowIso;
  const vehicle = toClientVehicle(vehicleFromDbRow(existingVehicle));
  const payload: SyncVehicleResponseData = {
    source: 'UPSTREAM',
    vehicle,
    challans: upstreamChallans,
    compliance: computeCompliance(vehicle, upstreamChallans),
  };

  return jsonResponse({
    success: true,
    data: payload,
  } satisfies ApiResponse<SyncVehicleResponseData>);
}

async function respondFromCache(
  admin: SupabaseClient,
  existingVehicle: DbVehicleRow,
): Promise<Response> {
  const { data: cachedChallans, error: challanLookupError } = await admin
    .from('challans')
    .select(
      'challan_number, amount, violation_date, violation_type, location, evidence_url, status, accused_name, state, rto, court_name, court_challan, challan_pdf_url',
    )
    .eq('vehicle_id', existingVehicle.id);

  if (challanLookupError) {
    console.error('challans lookup failed', challanLookupError.message);
    return jsonResponse(
      { success: false, error: 'Failed to query challans.' } satisfies ApiResponse<never>,
      500,
    );
  }

  const vehicle = toClientVehicle(vehicleFromDbRow(existingVehicle));
  const challans = challansFromDbRows((cachedChallans ?? []) as DbChallanRow[]);
  const payload: SyncVehicleResponseData = {
    source: 'CACHE',
    vehicle,
    challans,
    compliance: computeCompliance(vehicle, challans),
  };

  return jsonResponse({
    success: true,
    data: payload,
  } satisfies ApiResponse<SyncVehicleResponseData>);
}

async function syncFromUpstream(
  admin: SupabaseClient,
  userId: string,
  existingId: string | undefined,
  regNumber: string,
  opts: {
    chassisSubmitted: string | null;
    attachOwner: boolean;
    verifiedOwner: boolean;
  },
  ip: string,
  userAgent: string | null,
): Promise<Response> {
  const providerMode = resolveVehicleProviderMode();
  const provider = createVehicleDataProvider();
  let upstreamRaw: StandardVehicleCompliance;
  try {
    upstreamRaw = await provider.getVehicleDetails(regNumber);
  } catch (upstreamErr) {
    if (
      upstreamErr instanceof ProviderHttpError &&
      upstreamErr.status === 404
    ) {
      await upsertNegativeLookup(admin, regNumber, 'INVALID_RC_NUMBER');
      await recordVehicleLookup(admin, userId, regNumber, false);
      void recordOpsEvent(admin, {
        eventType: 'protect_fail',
        userId,
        provider: providerMode,
        metadata: { regNumber, code: 'RC_NOT_FOUND', path: 'syncFromUpstream' },
      });
      return jsonResponse(
        {
          success: false,
          error: RC_NOT_FOUND_MESSAGE,
          data: { code: 'RC_NOT_FOUND', cachedForHours: 24 },
        } as ApiResponse<{ code: string; cachedForHours: number }>,
        404,
      );
    }
    if (
      upstreamErr instanceof ProviderHttpError &&
      (upstreamErr.status === 422 ||
        upstreamErr.message === MASKED_CHASSIS_MESSAGE)
    ) {
      await recordVehicleLookup(admin, userId, regNumber, false);
      void recordOpsEvent(admin, {
        eventType: 'protect_fail',
        userId,
        provider: providerMode,
        metadata: {
          regNumber,
          code: 'CHASSIS_MASKED_UPSTREAM',
          path: 'syncFromUpstream',
        },
      });
      return jsonResponse(
        {
          success: false,
          error: MASKED_CHASSIS_MESSAGE,
          data: { code: 'CHASSIS_MASKED_UPSTREAM' },
        } as ApiResponse<{ code: string }>,
        422,
      );
    }
    void recordOpsEvent(admin, {
      eventType: 'protect_fail',
      userId,
      provider: providerMode,
      metadata: {
        regNumber,
        code: 'UPSTREAM_ERROR',
        path: 'syncFromUpstream',
      },
    });
    throw upstreamErr;
  }
  const scrubbed = scrubVehicleCompliance({ ...upstreamRaw, regNumber });

  let isVerifiedOwner = opts.verifiedOwner;
  let chassisLast5 = normalizeChassisLast5(scrubbed.chassisLast5);

  if (!chassisLast5) {
    await recordVehicleLookup(admin, userId, regNumber, false);
    return jsonResponse(
      {
        success: false,
        error: MASKED_CHASSIS_MESSAGE,
        data: { code: 'CHASSIS_MASKED_UPSTREAM' },
      } as ApiResponse<{ code: string }>,
      422,
    );
  }

  if (opts.chassisSubmitted) {
    isVerifiedOwner = chassisSuffixMatches(
      opts.chassisSubmitted,
      scrubbed.chassisLast5,
      scrubbed.chassisAltLast5,
    );
  }

  // Persist RC + challans first; burn credit only after successful upstream mapping.
  const upstreamChallans = autoFetchChallansOnRcSync()
    ? await provider.getPendingChallans(
      regNumber,
      chassisLast5 ?? undefined,
    )
    : [];

  const vehicleRow = await upsertVehicle(admin, {
    userId: opts.attachOwner ? userId : null,
    existingId,
    vehicle: scrubbed,
    chassisLast5,
    isVerifiedOwner: opts.attachOwner ? isVerifiedOwner : false,
  });

  await upsertChallans(admin, vehicleRow.id, upstreamChallans);
  await assertAndConsumeLiveSync(admin, userId);
  await recordVehicleLookup(admin, userId, regNumber, false);

  const refreshPlateHash = await plateAuditHash(regNumber);
  void recordOpsEvent(admin, {
    eventType: 'protect_ok',
    userId,
    provider: providerMode,
    metadata: {
      plateHash: refreshPlateHash,
      challanCount: upstreamChallans.length,
      creditConsumed: true,
      path: 'syncFromUpstream',
    },
  });

  await writeAuditLog(admin, {
    userId,
    eventType: 'CHALLAN_QUERY',
    ipAddress: ip,
    userAgent,
    requestPayload: {
      plateHash: refreshPlateHash,
      challanCount: upstreamChallans.length,
      source: 'UPSTREAM',
    },
  });

  const clientVehicle = toClientVehicle(scrubbed);
  const payload: SyncVehicleResponseData = {
    source: 'UPSTREAM',
    vehicle: clientVehicle,
    challans: upstreamChallans,
    compliance: computeCompliance(clientVehicle, upstreamChallans),
  };

  return jsonResponse({
    success: true,
    data: payload,
  } satisfies ApiResponse<SyncVehicleResponseData>);
}

function assertOptionalChassisLast5(
  raw: string | null | undefined,
): string | null {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return null;
  }
  const normalized = normalizeChassisLast5(raw);
  if (!normalized || normalized.length !== 5) {
    throw new SecurityValidationError(
      'chassisLast5 must be exactly 5 alphanumeric characters from your RC.',
    );
  }
  return normalized;
}

async function recordClaimAttempt(
  admin: SupabaseClient,
  userId: string,
  regNumber: string,
  chassisLast5: string,
  outcome: 'verified' | 'rejected' | 'conflict',
): Promise<void> {
  const { error } = await admin.from('vehicle_claim_attempts').insert({
    user_id: userId,
    reg_number: regNumber,
    chassis_last_5_submitted: chassisLast5,
    outcome,
  });
  if (error) {
    console.error('vehicle_claim_attempts insert failed', error.message);
  }
}

async function countRecentRejects(
  admin: SupabaseClient,
  userId: string,
): Promise<number> {
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count, error } = await admin
    .from('vehicle_claim_attempts')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('outcome', 'rejected')
    .gte('created_at', since);

  if (error) {
    console.error('claim reject count failed', error.message);
    // Fail closed: treat as rate-limited when counter is unavailable.
    return MAX_CLAIM_REJECTS_PER_HOUR;
  }
  return count ?? 0;
}

type ChassisLockoutStatus = {
  locked: boolean;
  reject_count: number;
  attempts_remaining: number;
  retry_after_sec: number;
};

async function getChassisLockoutStatus(
  admin: SupabaseClient,
  userId: string,
  regNumber: string,
): Promise<ChassisLockoutStatus> {
  const { data, error } = await admin.rpc('chassis_claim_lockout_status', {
    p_user_id: userId,
    p_reg_number: regNumber,
  });
  if (error) {
    console.error('chassis_claim_lockout_status failed', error.message);
    // Fail closed: never allow claim attempts when lockout status is unknown.
    throw new HttpAppError(
      'Ownership lockout service temporarily unavailable. Try again shortly.',
      503,
    );
  }
  const row = (Array.isArray(data) ? data[0] : data) as ChassisLockoutStatus | null;
  return {
    locked: Boolean(row?.locked),
    reject_count: Number(row?.reject_count ?? 0),
    attempts_remaining: Number(
      row?.attempts_remaining ?? CHASSIS_LOCKOUT_MAX,
    ),
    retry_after_sec: Number(row?.retry_after_sec ?? 0),
  };
}

async function assertChassisClaimAllowed(
  admin: SupabaseClient,
  userId: string,
  regNumber: string,
): Promise<ChassisLockoutStatus> {
  const status = await getChassisLockoutStatus(admin, userId, regNumber);
  if (status.locked) {
    const mins = Math.max(1, Math.ceil(status.retry_after_sec / 60));
    throw new HttpAppError(
      `Too many wrong chassis attempts for this plate. Try again in ${mins} minute(s).`,
      429,
    );
  }
  return status;
}

function chassisMismatchResponse(
  after: ChassisLockoutStatus,
  _before: ChassisLockoutStatus,
): Response {
  const remaining = after.attempts_remaining;
  const suffix =
    after.locked || remaining <= 0
      ? ` Locked for ${Math.max(1, Math.ceil(after.retry_after_sec / 60))} minute(s).`
      : ` ${remaining} attempt${remaining === 1 ? '' : 's'} left before a 15-minute lockout.`;
  return jsonResponse(
    {
      success: false,
      error:
        'Chassis last 5 does not match RC records. Check your registration certificate and try again.' +
        suffix,
      data: {
        code: after.locked ? 'CHASSIS_LOCKOUT' : 'CHASSIS_MISMATCH',
        attemptsRemaining: remaining,
        retryAfterSec: after.retry_after_sec,
      },
    } as ApiResponse<{
      code: string;
      attemptsRemaining: number;
      retryAfterSec: number;
    }>,
    after.locked ? 429 : 403,
  );
}

async function getFreshNegativeLookup(
  admin: SupabaseClient,
  regNumber: string,
): Promise<{ reason: string; expires_at: string } | null> {
  const { data, error } = await admin.rpc('get_fresh_rc_negative', {
    p_reg_number: regNumber,
  });
  if (error) {
    console.error('get_fresh_rc_negative failed', error.message);
    return null;
  }
  const row = (Array.isArray(data) ? data[0] : data) as {
    reason?: string;
    expires_at?: string;
  } | null;
  if (!row?.expires_at) return null;
  return {
    reason: row.reason ?? 'INVALID_RC_NUMBER',
    expires_at: row.expires_at,
  };
}

async function upsertNegativeLookup(
  admin: SupabaseClient,
  regNumber: string,
  reason: string,
  subCode?: string,
): Promise<void> {
  const { error } = await admin.rpc('upsert_rc_negative', {
    p_reg_number: regNumber,
    p_reason: reason,
    p_sub_code: subCode ?? null,
    p_ttl_hours: 24,
  });
  if (error) {
    console.error('upsert_rc_negative failed', error.message);
  }
}

async function upsertVehicle(
  admin: SupabaseClient,
  input: {
    userId: string | null;
    existingId: string | undefined;
    vehicle: StandardVehicleCompliance;
    chassisLast5: string | null;
    isVerifiedOwner: boolean;
  },
): Promise<{ id: string }> {
  const contact = input.vehicle.contactCompliance ?? linkedContactCompliance();
  const mobileLinked = contact.mobileLinked !== false;
  const aadhaarLinked = contact.aadhaarLinked !== false;
  // Prefer explicit warningNotice — missing mobile from less_info APIs is not "unseeded".
  const rcContactWarning = Boolean(contact.warningNotice);
  const nowIso = new Date().toISOString();

  const row = {
    ...(input.existingId ? { id: input.existingId } : {}),
    user_id: input.userId,
    reg_number: input.vehicle.regNumber,
    chassis_last_5: input.chassisLast5,
    engine_last_5: normalizeChassisLast5(input.vehicle.engineLast5),
    maker_model: input.vehicle.makerModel || null,
    fuel_type: input.vehicle.fuelType,
    puc_expiry_date: toDateOnly(input.vehicle.puc.validUpto),
    insurance_expiry_date: toDateOnly(input.vehicle.insurance.validUpto),
    fitness_expiry_date: toDateOnly(input.vehicle.fitness.validUpto),
    registration_date: toDateOnly(input.vehicle.registrationDate),
    insurance_company: input.vehicle.insurance.companyName ?? null,
    insurance_policy_number: input.vehicle.insurance.policyNumber ?? null,
    puc_number: input.vehicle.puc.pucNumber ?? null,
    vehicle_class: input.vehicle.vehicleClass ?? null,
    rto: input.vehicle.rto ?? null,
    rc_status: input.vehicle.rcStatus ?? null,
    fastag_status: input.vehicle.fastagStatus ?? null,
    fastag_bank: null,
    rc_mobile_linked: mobileLinked,
    rc_aadhaar_linked: aadhaarLinked,
    rc_contact_warning: rcContactWarning,
    is_verified_owner: input.isVerifiedOwner,
    last_polled_at: nowIso,
    cached_until: vehicleCacheUntilIso(new Date(nowIso)),
    ...(rcContactWarning ? {} : { contact_audit_notified: false }),
  };

  const { data, error } = await admin
    .from('vehicles')
    .upsert(row, { onConflict: 'reg_number' })
    .select('id, contact_audit_notified, rc_contact_warning')
    .single();

  if (error || !data) {
    console.error('vehicles upsert failed', error?.message);
    throw new HttpAppError(
      error?.code === '23505'
        ? 'This registration number is already linked to another account.'
        : `Failed to upsert vehicle: ${error?.message ?? 'unknown error'}`,
      error?.code === '23505' ? 409 : 500,
    );
  }

  const saved = data as {
    id: string;
    contact_audit_notified: boolean | null;
    rc_contact_warning: boolean | null;
  };

  if (input.userId && rcContactWarning && !saved.contact_audit_notified) {
    await maybeDispatchRcContactWarning(
      admin,
      input.userId,
      saved.id,
      input.vehicle,
    );
  }

  return { id: saved.id };
}

async function maybeDispatchRcContactWarning(
  admin: SupabaseClient,
  userId: string,
  vehicleId: string,
  vehicle: StandardVehicleCompliance,
): Promise<void> {
  try {
    const { data: profile, error } = await admin
      .from('profiles')
      .select(
        'id, full_name, phone_number, preferred_channel, telegram_chat_id, signal_number',
      )
      .eq('id', userId)
      .maybeSingle();

    if (error || !profile) {
      console.warn('RC contact warning skipped — profile missing', error?.message);
      return;
    }

    if (!profile.telegram_chat_id && !profile.phone_number) {
      console.warn(
        'RC contact warning skipped — no Telegram chat or phone on profile',
      );
      return;
    }

    const contact = vehicle.contactCompliance ?? linkedContactCompliance();

    await notificationDispatcher.dispatch({
      userId,
      ownerName: profile.full_name,
      preferredChannel: profile.preferred_channel,
      phoneNumber: profile.phone_number,
      telegramChatId: profile.telegram_chat_id,
      signalNumber: profile.signal_number,
      regNumber: vehicle.regNumber,
      makerModel: vehicle.makerModel || null,
      pucExpiryDate: vehicle.puc.validUpto,
      daysLeft: 0,
      alertType: 'RC_CONTACT_WARNING',
      alertLabel: 'RC Contact',
      maskedMobile: null,
      warningNotice: contact.warningNotice ?? null,
    });

    const { error: flagError } = await admin
      .from('vehicles')
      .update({ contact_audit_notified: true })
      .eq('id', vehicleId);

    if (flagError) {
      console.error('contact_audit_notified update failed', flagError.message);
    }
  } catch (err) {
    console.error('RC_CONTACT_WARNING dispatch failed', err);
  }
}

async function upsertChallans(
  admin: SupabaseClient,
  vehicleId: string,
  challans: ChallanItem[],
): Promise<void> {
  if (challans.length === 0) return;

  const rows = challans.map((c) => ({
    vehicle_id: vehicleId,
    challan_number: c.challanNumber,
    amount: c.amount,
    violation_date: c.violationDate,
    violation_type: c.violationType,
    location: c.location,
    evidence_url: c.evidenceUrl ?? null,
    status: toDbChallanStatus(c.status),
    accused_name: c.accusedName ?? null,
    state: c.state ?? null,
    rto: c.rto ?? null,
    court_name: c.courtName ?? null,
    court_challan: c.courtChallan ?? false,
    challan_pdf_url: c.challanPdfUrl ?? null,
  }));

  const { error } = await admin
    .from('challans')
    .upsert(rows, { onConflict: 'challan_number' });

  if (error) {
    console.error('challans upsert failed', error.message);
    throw new HttpAppError(`Failed to upsert challans: ${error.message}`, 500);
  }
}

class HttpAppError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'HttpAppError';
    this.status = status;
  }
}

function createServiceClient(): SupabaseClient {
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceKey) {
    throw new HttpAppError(
      'Server misconfiguration: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing.',
      500,
    );
  }
  return createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function handleError(err: unknown): Response {
  if (err instanceof RateLimitError) {
    // Best-effort CERT-In RATE_LIMITED trail (no user context in this helper).
    try {
      const admin = createServiceClient();
      void writeAuditLog(admin, {
        eventType: 'RATE_LIMITED',
        requestPayload: {
          scope: 'sync-vehicle',
          retryAfterSec: err.retryAfterSec,
        },
      });
    } catch {
      /* ignore */
    }
    return rateLimitedResponse(err.message, err.retryAfterSec);
  }

  if (err instanceof LiveSyncEntitlementError) {
    return jsonResponse(
      { success: false, error: err.message } satisfies ApiResponse<never>,
      err.status,
    );
  }

  if (
    err instanceof SecurityValidationError ||
    err instanceof InvalidRegistrationError
  ) {
    return jsonResponse(
      { success: false, error: err.message } satisfies ApiResponse<never>,
      err.status,
    );
  }

  if (err instanceof CircuitOpenError) {
    return jsonResponse(
      { success: false, error: err.message } satisfies ApiResponse<never>,
      err.status,
    );
  }

  if (err instanceof ProviderHttpError) {
    return jsonResponse(
      { success: false, error: err.message } satisfies ApiResponse<never>,
      err.status,
    );
  }

  if (err instanceof VehicleProviderConfigError) {
    return jsonResponse(
      { success: false, error: err.message } satisfies ApiResponse<never>,
      err.status,
    );
  }

  if (err instanceof HttpAppError) {
    return jsonResponse(
      { success: false, error: err.message } satisfies ApiResponse<never>,
      err.status,
    );
  }

  console.error('sync-vehicle unhandled error', err);
  return jsonResponse(
    {
      success: false,
      error: 'Internal server error',
    } satisfies ApiResponse<never>,
    500,
  );
}