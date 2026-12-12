/**
 * Surepass VAHAN / E-Challan provider adapter.
 *
 * Env:
 *   SUREPASS_API_TOKEN  – Bearer token (required)
 *   SUREPASS_BASE_URL   – defaults to https://kyc-api.surepass.io/api/v1
 *   SUREPASS_TIMEOUT_MS – request timeout in ms (default 10000)
 *   SUREPASS_LIVE_ENABLED – false pauses all Surepass calls (no credit burn)
 *   SUREPASS_CHALLAN_ENABLED – false skips challan API (default until path known)
 *   SUREPASS_CHALLAN_PATH – optional override when challan is enabled
 */

import type {
  ChallanItem,
  FuelType,
  IVehicleDataProvider,
  StandardVehicleCompliance,
} from '../types.ts';
import {
  chassisLast5ForStorage,
  isMaskedChassisNumber,
  MASKED_CHASSIS_MESSAGE,
  parseChassisIdentity,
} from '../vehicle-sanitize.ts';
import { contactComplianceFromRcData } from './contact-compliance.ts';
import {
  maskSecrets,
  safeLog,
  tripCircuit,
  withRetryAndCircuit,
} from './resilience.ts';

const DEFAULT_BASE_URL = 'https://kyc-api.surepass.io/api/v1';
const DEFAULT_TIMEOUT_MS = 10_000;
/** Keep Surepass quiet after backend_down so we don't keep burning wallet. */
const BACKEND_DOWN_COOLDOWN_MS = 15 * 60 * 1000;

function surepassLiveEnabled(): boolean {
  const raw = (Deno.env.get('SUREPASS_LIVE_ENABLED') ?? 'true').trim().toLowerCase();
  return raw !== 'false' && raw !== '0' && raw !== 'off';
}

function surepassChallanEnabled(): boolean {
  const raw = (Deno.env.get('SUREPASS_CHALLAN_ENABLED') ?? 'false')
    .trim()
    .toLowerCase();
  return raw === 'true' || raw === '1' || raw === 'on';
}

function assertSurepassLive(): void {
  if (!surepassLiveEnabled()) {
    throw new ProviderHttpError(
      'Surepass live calls are paused (SUREPASS_LIVE_ENABLED=false) to protect credits while upstream is unreliable. Re-enable after Surepass confirms RC Full + challan are healthy.',
      503,
    );
  }
}

/** Normalize base URL so `/rc/rc-full` resolves correctly. */
function normalizeSurepassBaseUrl(raw: string | undefined): string {
  let base = (raw ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  if (!base) base = DEFAULT_BASE_URL;

  // Host-only (prod or sandbox) → append /api/v1
  if (
    /^https?:\/\/(kyc-api|sandbox)\.surepass\.io$/i.test(base) ||
    /^https?:\/\/sandbox\.surepass\.io$/i.test(base)
  ) {
    base = `${base}/api/v1`;
  }
  // …/api without v1
  if (/^https?:\/\/(kyc-api|sandbox)\.surepass\.io\/api$/i.test(base)) {
    base = `${base}/v1`;
  }
  return base;
}

interface SurepassRcPayload {
  rc_number?: string;
  chasi_no?: string;
  chassis_number?: string;
  vehicle_chasi_number?: string;
  eng_no?: string;
  engine_number?: string;
  vehicle_engine_number?: string;
  maker_description?: string;
  maker_model?: string;
  fuel_type?: string;
  regn_dt?: string;
  registration_date?: string;
  pucc_upto?: string;
  pucc_number?: string;
  pucc_no?: string;
  insurance_upto?: string;
  insurance_company?: string;
  insurance_policy_number?: string;
  insurance_policy_no?: string;
  fit_dt?: string;
  fit_up_to?: string;
  owner_name?: string;
  vehicle_class?: string;
  vehicleClass?: string;
  class?: string;
  rto?: string;
  registered_at_rto?: string;
  registering_authority?: string;
  office_name?: string;
  rc_status?: string;
  rcStatus?: string;
  status?: string;
  status_code?: number | string;
  message?: string;
  challan_details?: SurepassChallanRaw[] | null;
  challans?: SurepassChallanRaw[] | null;
}

function pickChassisNo(data: SurepassRcPayload): string | undefined {
  const raw =
    data.chasi_no ?? data.chassis_number ?? data.vehicle_chasi_number ?? '';
  const s = String(raw).trim();
  return s.length > 0 ? s : undefined;
}

interface SurepassChallanRaw {
  challan_number?: string;
  challan_no?: string;
  amount?: string | number;
  challan_amount?: string | number;
  challan_date?: string;
  challan_date_time?: string;
  offense_details?: string;
  offense_name?: string;
  offence?: string;
  offense?: string;
  offense_details_list?: Array<{ offense_name?: string } | string>;
  challan_place?: string;
  challan_location?: string;
  place?: string;
  location?: string;
  status?: string;
  challan_status?: string;
  court_challan?: boolean;
  court_name?: string;
  state?: string;
  rto?: string;
  accused_name?: string;
  name_of_accused?: string;
  image_url?: string;
  vehicle_image_url?: string;
  pdf_url?: string;
  challan_pdf_url?: string;
}

function isEmptyRcPayload(data: SurepassRcPayload | undefined): boolean {
  if (!data) return true;
  return !(
    pickChassisNo(data) ||
    data.maker_model ||
    data.maker_description ||
    data.owner_name ||
    data.eng_no ||
    data.engine_number ||
    data.vehicle_engine_number
  );
}

function extractChallanRows(data: unknown): SurepassChallanRaw[] {
  if (!data) return [];
  if (Array.isArray(data)) return data as SurepassChallanRaw[];
  if (typeof data !== 'object') return [];
  const obj = data as Record<string, unknown>;
  const nested = [
    obj.challans,
    obj.challan_details,
    obj.pendingData,
    obj.disposedData,
    obj.results,
  ];
  const fromLists: SurepassChallanRaw[] = [];
  for (const v of nested) {
    if (Array.isArray(v)) fromLists.push(...(v as SurepassChallanRaw[]));
  }
  if (fromLists.length > 0) return fromLists;
  // Some Surepass challan routes return a single challan object under `data`.
  if (
    obj.challan_number != null ||
    obj.challan_no != null ||
    obj.offences != null ||
    obj.offense_name != null
  ) {
    return [obj as SurepassChallanRaw];
  }
  return [];
}

export class ProviderHttpError extends Error {
  readonly status: number;
  readonly upstreamStatus?: number;

  constructor(message: string, status = 502, upstreamStatus?: number) {
    super(message);
    this.name = 'ProviderHttpError';
    this.status = status;
    this.upstreamStatus = upstreamStatus;
  }
}

function lastFiveAlnum(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return chassisLast5ForStorage(raw) ?? undefined;
}

function chassisFieldsFromUpstream(raw: string | undefined): {
  chassisLast5?: string;
  chassisAltLast5?: string;
} {
  if (!raw || isMaskedChassisNumber(raw)) {
    throw new ProviderHttpError(MASKED_CHASSIS_MESSAGE, 422);
  }
  const identity = parseChassisIdentity(raw);
  const chassisLast5 = identity?.storageLast5 ?? undefined;
  if (!chassisLast5) {
    throw new ProviderHttpError(MASKED_CHASSIS_MESSAGE, 422);
  }
  const chassisAltLast5 =
    identity?.altLast5 && identity.altLast5 !== chassisLast5
      ? identity.altLast5
      : undefined;
  return { chassisLast5, chassisAltLast5 };
}

export class SurepassProvider implements IVehicleDataProvider {
  private readonly baseUrl: string;
  private readonly apiToken: string;
  private readonly timeoutMs: number;
  /** Challans embedded in the last RC Full response (when present). */
  private lastRcChallans: ChallanItem[] | null = null;

  constructor(options?: {
    apiToken?: string;
    baseUrl?: string;
    timeoutMs?: number;
  }) {
    const apiToken = options?.apiToken ?? Deno.env.get('SUREPASS_API_TOKEN');
    if (!apiToken) {
      throw new Error('SUREPASS_API_TOKEN is missing in environment variables.');
    }

    this.apiToken = apiToken;
    this.baseUrl = normalizeSurepassBaseUrl(
      options?.baseUrl ?? Deno.env.get('SUREPASS_BASE_URL') ?? undefined,
    );
    this.timeoutMs =
      options?.timeoutMs ??
      Number(Deno.env.get('SUREPASS_TIMEOUT_MS') ?? DEFAULT_TIMEOUT_MS);
    safeLog('surepass client configured', {
      baseUrl: this.baseUrl,
      timeoutMs: this.timeoutMs,
      liveEnabled: surepassLiveEnabled(),
      challanEnabled: surepassChallanEnabled(),
    });
  }

  async getVehicleDetails(regNumber: string): Promise<StandardVehicleCompliance> {
    assertSurepassLive();
    this.lastRcChallans = null;
    // maxRetries: 0 — paid API; never multiply charges on flaky upstream.
    const json = await withRetryAndCircuit(
      'surepass',
      () =>
        this.postJson<{
          data?: SurepassRcPayload;
          success?: boolean;
          status_code?: number;
          message?: string;
          message_code?: string;
        }>('/rc/rc-full', {
          id_number: regNumber,
        }, { expectRcPayload: true }),
      { maxRetries: 0 },
    );

    if (
      json.success === false ||
      String(json.message_code ?? '').toLowerCase() === 'backend_down' ||
      /backend\s*down/i.test(String(json.message ?? ''))
    ) {
      tripCircuit('surepass', BACKEND_DOWN_COOLDOWN_MS, 'backend_down');
      throw new ProviderHttpError(
        'Surepass VAHAN backend is down. Live lookups paused ~15 minutes to protect credits. Try again later.',
        503,
        typeof json.status_code === 'number' ? json.status_code : 500,
      );
    }

    const data = json.data;
    if (!data || isEmptyRcPayload(data)) {
      safeLog('surepass empty RC payload', {
        regNumber,
        success: json.success,
        status_code: json.status_code,
        message: json.message ?? data?.message,
        message_code: json.message_code,
      });
      tripCircuit('surepass', BACKEND_DOWN_COOLDOWN_MS, 'empty_rc_payload');
      throw new ProviderHttpError(
        'Surepass returned an empty RC record. Live lookups paused briefly to protect credits. Try again later.',
        503,
        typeof json.status_code === 'number' ? json.status_code : 500,
      );
    }

    const embedded =
      data.challan_details ?? data.challans ?? null;
    if (Array.isArray(embedded) && embedded.length > 0) {
      this.lastRcChallans = embedded
        .map((c) => this.mapChallan(c))
        .filter((c) => Boolean(c.challanNumber));
    }

    const now = new Date();
    const pucRaw = data.pucc_upto;
    const pucDate = pucRaw ? new Date(pucRaw) : null;
    const daysRemaining = pucDate
      ? Math.ceil((pucDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24))
      : 0;

    const chassis = chassisFieldsFromUpstream(pickChassisNo(data));
    const engineRaw =
      data.eng_no ?? data.engine_number ?? data.vehicle_engine_number;
    const fitRaw = data.fit_dt ?? data.fit_up_to;
    const regDate = data.regn_dt ?? data.registration_date ?? '';
    const vehicleClass =
      String(
        data.vehicle_class ?? data.vehicleClass ?? data.class ?? '',
      ).trim() || null;
    const rto =
      String(
        data.rto ??
          data.registered_at_rto ??
          data.registering_authority ??
          data.office_name ??
          '',
      ).trim() || null;
    const rcStatus =
      String(data.rc_status ?? data.rcStatus ?? data.status ?? '').trim() ||
      null;

    return {
      regNumber: data.rc_number || regNumber,
      chassisLast5: chassis.chassisLast5,
      chassisAltLast5: chassis.chassisAltLast5,
      engineLast5: lastFiveAlnum(engineRaw),
      makerModel:
        `${data.maker_description || ''} ${data.maker_model || ''}`.trim() ||
        'UNKNOWN',
      fuelType: this.normalizeFuel(data.fuel_type),
      registrationDate: regDate,
      vehicleClass,
      rto,
      rcStatus,
      puc: {
        isValid: daysRemaining > 0,
        validUpto: pucDate && !Number.isNaN(pucDate.getTime())
          ? pucDate.toISOString()
          : null,
        daysRemaining: Math.max(0, daysRemaining),
        pucNumber: data.pucc_no ?? data.pucc_number,
      },
      insurance: {
        isValid: data.insurance_upto
          ? new Date(data.insurance_upto) > now
          : false,
        validUpto: data.insurance_upto
          ? new Date(data.insurance_upto).toISOString()
          : null,
        companyName: data.insurance_company || null,
        policyNumber:
          data.insurance_policy_no ?? data.insurance_policy_number,
      },
      fitness: {
        validUpto: fitRaw ? new Date(fitRaw).toISOString() : null,
      },
      contactCompliance: contactComplianceFromRcData(
        data as unknown as Record<string, unknown>,
      ),
    };
  }

  async getPendingChallans(
    regNumber: string,
    chassisLast5?: string,
  ): Promise<ChallanItem[]> {
    if (this.lastRcChallans && this.lastRcChallans.length > 0) {
      return this.lastRcChallans;
    }

    // Default OFF: unknown challan routes were HTML-404 and wasted calls/credits.
    if (!surepassChallanEnabled()) {
      safeLog('surepass challan skipped (SUREPASS_CHALLAN_ENABLED=false)', {
        regNumber,
      });
      return [];
    }

    if (!surepassLiveEnabled()) {
      return [];
    }

    const override = Deno.env.get('SUREPASS_CHALLAN_PATH')?.trim();
    // Official console sample (advanced-rc-challan):
    // POST /rc/rc-related/challan-advanced  { "rc_number": "..." }
    // Fallbacks tried only on HTTP 404 (not billed).
    const paths = [
      override,
      '/rc/rc-related/challan-advanced',
      '/rc/challan-details',
      '/echallan/challan-details',
    ].filter((p): p is string => Boolean(p));

    const body = {
      rc_number: regNumber,
      id_number: regNumber,
      ...(chassisLast5 ? { chassis_number: chassisLast5 } : {}),
    };

    for (const path of paths) {
      try {
        const json = await withRetryAndCircuit(
          'surepass',
          () =>
            this.postJson<{
              data?: Record<string, unknown> | SurepassChallanRaw[] | null;
              success?: boolean;
              message_code?: string;
            }>(path, body, { expectRcPayload: false }),
          { maxRetries: 0 },
        );
        const raw = extractChallanRows(json.data);
        safeLog('surepass challan ok', { path, count: raw.length });
        return raw
          .map((c) => this.mapChallan(c))
          .filter((c) => Boolean(c.challanNumber));
      } catch (err) {
        const upstream =
          err instanceof ProviderHttpError ? err.upstreamStatus : undefined;
        safeLog('surepass challan path failed', {
          path,
          upstreamStatus: upstream,
          error: err instanceof Error ? err.message : String(err),
        });
        // Wrong route → try next. Auth/product/errors: do not block Protect.
        if (upstream === 404) continue;
        // 401 on a real route usually means challan product not on this token —
        // try next candidate once, then stop.
        if (upstream === 401 || upstream === 403) continue;
        return [];
      }
    }

    safeLog('surepass challan all paths failed — returning empty', {
      regNumber,
    });
    return [];
  }

  private mapChallan(c: SurepassChallanRaw): ChallanItem {
    // Official challan-advanced uses Pending | Disposed (not Paid).
    const statusUpper = String(
      c.status ?? c.challan_status ?? '',
    ).toUpperCase();
    let status: ChallanItem['status'] = 'UNPAID';
    if (statusUpper.includes('PENDING')) {
      status = 'UNPAID';
    } else if (
      statusUpper.includes('DISPOSED') ||
      statusUpper.includes('PAID') ||
      statusUpper.includes('CLOSED') ||
      statusUpper.includes('SETTLED')
    ) {
      status = 'PAID';
    } else if (statusUpper.includes('DISPUTE')) {
      status = 'DISPUTED';
    }

    const dateRaw =
      c.challan_date_time ??
      c.challan_date ??
      (c as { date_time?: string }).date_time ??
      undefined;
    const violationDate = dateRaw ? new Date(dateRaw) : new Date();

    const challanNumber = String(
      c.challan_number ?? c.challan_no ?? '',
    ).trim();

    const listNames: string[] = [];
    if (Array.isArray(c.offense_details_list)) {
      for (const item of c.offense_details_list) {
        if (typeof item === 'string' && item.trim()) {
          listNames.push(item.trim());
        } else if (item && typeof item === 'object') {
          const name = String(item.offense_name ?? '').trim();
          if (name) listNames.push(name);
        }
      }
    }
    const offences = (c as { offences?: unknown }).offences;
    if (Array.isArray(offences)) {
      for (const item of offences) {
        if (typeof item === 'string' && item.trim()) listNames.push(item.trim());
        else if (item && typeof item === 'object') {
          const o = item as Record<string, unknown>;
          const name = String(
            o.offense_name ?? o.offence ?? o.name ?? o.offense ?? '',
          ).trim();
          if (name) listNames.push(name);
        }
      }
    }

    const violationType =
      String(c.offense_details ?? '').trim() ||
      String(c.offense_name ?? '').trim() ||
      String(c.offence ?? '').trim() ||
      String(c.offense ?? '').trim() ||
      (listNames.length > 0 ? listNames.join('; ') : '') ||
      'Traffic Violation';

    const location =
      String(c.challan_place ?? '').trim() ||
      String(c.challan_location ?? '').trim() ||
      String(c.place ?? '').trim() ||
      String(c.location ?? '').trim() ||
      String((c as { incident_location?: string }).incident_location ?? '')
        .trim() ||
      'Unknown Location';

    const accusedName =
      String(c.accused_name ?? '').trim() ||
      String(c.name_of_accused ?? '').trim() ||
      undefined;
    const state = String(c.state ?? '').trim() || undefined;
    const rto = String(c.rto ?? '').trim() || undefined;
    const courtName = String(c.court_name ?? '').trim() || undefined;
    const courtChallan =
      typeof c.court_challan === 'boolean' ? c.court_challan : undefined;

    return {
      challanNumber,
      amount: Number(c.amount ?? c.challan_amount) || 0,
      violationDate: Number.isNaN(violationDate.getTime())
        ? new Date().toISOString()
        : violationDate.toISOString(),
      violationType,
      location,
      status,
      evidenceUrl: c.image_url || c.vehicle_image_url || undefined,
      challanPdfUrl: c.pdf_url || c.challan_pdf_url || undefined,
      accusedName,
      state,
      rto,
      courtName,
      courtChallan,
    };
  }

  private normalizeFuel(fuel: string | undefined): FuelType {
    const f = (fuel || '').toUpperCase();
    if (f.includes('PETROL')) return 'PETROL';
    if (f.includes('DIESEL')) return 'DIESEL';
    if (f.includes('CNG')) return 'CNG';
    if (f.includes('ELEC')) return 'ELECTRIC';
    if (f.includes('HYBRID')) return 'HYBRID';
    return 'OTHER';
  }

  private async postJson<T>(
    path: string,
    body: Record<string, unknown>,
    options?: { expectRcPayload?: boolean },
  ): Promise<T> {
    const expectRcPayload = options?.expectRcPayload !== false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const text = await response.text().catch(() => '');
      let parsed: (T & {
        data?: SurepassRcPayload;
        success?: boolean;
        status_code?: number;
        message?: string;
        message_code?: string;
      }) | null = null;
      try {
        parsed = text ? (JSON.parse(text) as typeof parsed) : null;
      } catch {
        parsed = null;
      }

      if (!response.ok) {
        const safeBody = String(maskSecrets(text.slice(0, 400)));
        safeLog('surepass request failed', {
          url: `${this.baseUrl}${path}`,
          path,
          status: response.status,
          body: safeBody,
        });

        const messageCode = String(
          (parsed as { message_code?: string } | null)?.message_code ?? '',
        ).toLowerCase();
        const message = String(
          (parsed as { message?: string } | null)?.message ?? '',
        );
        if (
          messageCode === 'backend_down' ||
          /backend\s*down/i.test(message)
        ) {
          tripCircuit('surepass', BACKEND_DOWN_COOLDOWN_MS, 'backend_down');
          throw new ProviderHttpError(
            'Surepass VAHAN backend is down. Live lookups paused ~15 minutes to protect credits.',
            503,
            response.status,
          );
        }

        // Sandbox often returns HTTP 500 with an empty RC stub JSON.
        // Only apply this to RC Full — challan payloads look "empty" by RC fields.
        if (
          expectRcPayload &&
          parsed &&
          typeof parsed === 'object' &&
          'data' in parsed
        ) {
          const rcData = (parsed as { data?: SurepassRcPayload }).data;
          if (isEmptyRcPayload(rcData)) {
            tripCircuit('surepass', BACKEND_DOWN_COOLDOWN_MS, 'empty_rc_http_error');
            throw new ProviderHttpError(
              'Surepass returned an empty RC record. Live lookups paused briefly to protect credits.',
              503,
              response.status,
            );
          }
          // Non-empty payload despite non-2xx — continue (rare).
          return parsed as T;
        }

        throw new ProviderHttpError(
          response.status === 401 || response.status === 403
            ? 'Upstream RC provider rejected credentials. Check SUREPASS_API_TOKEN.'
            : response.status === 429
            ? 'Upstream RC provider rate-limited. Try again shortly.'
            : response.status === 404
            ? 'Upstream RC endpoint not found. Check SUREPASS_BASE_URL.'
            : 'Upstream RC provider unavailable. Please try again shortly.',
          response.status === 504 ? 504 : 502,
          response.status,
        );
      }

      if (!parsed) {
        throw new ProviderHttpError(
          'Upstream RC provider returned invalid JSON.',
          502,
          response.status,
        );
      }
      return parsed as T;
    } catch (err) {
      if (err instanceof ProviderHttpError) throw err;
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new ProviderHttpError(
          `Surepass request timed out after ${this.timeoutMs}ms.`,
          504,
          504,
        );
      }
      throw new ProviderHttpError(
        `Surepass network error: ${
          err instanceof Error ? err.message : String(err)
        }`,
        502,
      );
    } finally {
      clearTimeout(timer);
    }
  }
}

