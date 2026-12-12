/**
 * API Sathi VAHAN RC adapter.
 *
 * Env:
 *   APISATHI_API_KEY                 – X-API-Key (required when this provider is selected)
 *   APISATHI_ENDPOINT_URL            – RC lookup override
 *   APISATHI_CHALLAN_ENDPOINT_URL    – e-challan override (default https://apisathi.in/gw/v1/rc-challan/)
 *   APISATHI_TIMEOUT_MS              – request timeout in ms (default 15000)
 */

import type {
  CanonicalChallanRecord,
  CanonicalChallanStatus,
  ChallanItem,
  ChallanLookupIdentity,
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
import { safeError, safeLog } from '../logger.ts';
import { plateAuditHash } from '../security.ts';
import { ProviderHttpError } from './surepass.provider.ts';
import { withRetryAndCircuit } from './resilience.ts';

const DEFAULT_ENDPOINT_URL = 'https://apisathi.in/gw/v1/vehicle-rc-v1/';
const DEFAULT_CHALLAN_ENDPOINT_URL = 'https://apisathi.in/gw/v1/rc-challan/';
const DEFAULT_TIMEOUT_MS = 15_000;

const STATE_NAME_TO_CODE: Record<string, string> = {
  'ANDHRA PRADESH': 'AP',
  'ARUNACHAL PRADESH': 'AR',
  ASSAM: 'AS',
  BIHAR: 'BR',
  CHHATTISGARH: 'CG',
  GOA: 'GA',
  GUJARAT: 'GJ',
  HARYANA: 'HR',
  'HIMACHAL PRADESH': 'HP',
  JHARKHAND: 'JH',
  KARNATAKA: 'KA',
  KERALA: 'KL',
  'MADHYA PRADESH': 'MP',
  MAHARASHTRA: 'MH',
  MANIPUR: 'MN',
  MEGHALAYA: 'ML',
  MIZORAM: 'MZ',
  NAGALAND: 'NL',
  ODISHA: 'OD',
  ORISSA: 'OD',
  PUNJAB: 'PB',
  RAJASTHAN: 'RJ',
  SIKKIM: 'SK',
  'TAMIL NADU': 'TN',
  TELANGANA: 'TS',
  TRIPURA: 'TR',
  'UTTAR PRADESH': 'UP',
  UTTARAKHAND: 'UK',
  'WEST BENGAL': 'WB',
  DELHI: 'DL',
  'NCT OF DELHI': 'DL',
  CHANDIGARH: 'CH',
  PUDUCHERRY: 'PY',
  PONDICHERRY: 'PY',
};

const PLACEHOLDER_DATES = new Set([
  '',
  'NA',
  'N/A',
  'N.A.',
  'NULL',
  'NONE',
  'NIL',
  'UNDEFINED',
  'UNKNOWN',
  'NOTAVAILABLE',
  'NOT APPLICABLE',
  'NOTAPPLICABLE',
  '-',
  '--',
  '1900-01-01',
  '01-01-1900',
  '01/01/1900',
  '1900/01/01',
]);

const SAMPLE_RC_MESSAGE =
  'API Sathi returned sandbox sample RC data, so chassis ownership cannot be verified. Set a live_ API Sathi key in Supabase secrets and retry Protect.';

const NOT_FOUND_CODES = new Set([
  'INVALID_RC_NUMBER',
  'INVALID_RC',
  'RC_NOT_FOUND',
  'NO_RECORD_FOUND',
  'RECORD_NOT_FOUND',
  'NO_MATCHING_RECORD',
  'NOT_FOUND',
]);

function cleanPlate(regNumber: string): string {
  return regNumber.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

function normalizeEndpointUrl(raw: string | undefined): string {
  let url = (raw ?? DEFAULT_ENDPOINT_URL).trim();
  if (!url) url = DEFAULT_ENDPOINT_URL;
  // Trailing slash is required by API Sathi gateway routes.
  if (!url.endsWith('/')) url = `${url}/`;
  return url;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

/** Merge top-level JSON with nested `data` / `result` objects. */
function flattenRcPayload(json: Record<string, unknown>): Record<string, unknown> {
  const data = asRecord(json.data);
  const result = asRecord(json.result);
  const nestedData = data ? asRecord(data.data) ?? asRecord(data.result) : null;
  const nestedResult = result
    ? asRecord(result.data) ?? asRecord(result.result)
    : null;
  return {
    ...json,
    ...(result ?? {}),
    ...(data ?? {}),
    ...(nestedResult ?? {}),
    ...(nestedData ?? {}),
  };
}

function pickString(data: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const raw = data[key];
    if (raw === null || raw === undefined) continue;
    const s = String(raw).trim();
    if (s.length > 0) return s;
  }
  return undefined;
}

function pickUnknown(data: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (data[key] !== undefined && data[key] !== null && String(data[key]).trim() !== '') {
      return data[key];
    }
  }
  return undefined;
}

function errorEnvelope(json: Record<string, unknown> | null): {
  code: string;
  message: string;
} {
  if (!json) return { code: '', message: '' };
  const err = asRecord(json.error);
  const code = String(
    err?.code ?? json.code ?? json.error_code ?? json.message_code ?? '',
  )
    .trim()
    .toUpperCase();
  const message = String(
    err?.message ?? json.message ?? json.error ?? json.detail ?? '',
  ).trim();
  return { code, message };
}

function resultCodeOf(data: Record<string, unknown>): string {
  const raw = data.result_code ?? data.resultCode ?? data.status_code;
  if (raw === null || raw === undefined) return '';
  return String(raw).trim();
}

function isTestApiKey(apiKey: string): boolean {
  return apiKey.trim().toLowerCase().startsWith('test_');
}

function looksLikeSandboxSample(value: unknown): boolean {
  const text = String(value ?? '').trim().toUpperCase();
  if (!text) return false;
  return (
    text === 'SAMPLE' ||
    text.startsWith('SAMPLE ') ||
    text.includes('SAMPLE MAKER') ||
    text.includes('SAMPLE MODEL') ||
    text.includes('SAMPLE CHASSIS')
  );
}

function looksLikeNotFound(code: string, message: string, resultCode: string): boolean {
  if (NOT_FOUND_CODES.has(code)) return true;
  if (resultCode === '102' || resultCode === '103') return true;
  const blob = `${code} ${message}`.toLowerCase();
  return (
    /rc not found|no record|record not found|invalid rc|not found in vahan|no matching/.test(
      blob,
    )
  );
}

function isPlaceholderDate(raw: string): boolean {
  const upper = raw.trim().toUpperCase();
  if (PLACEHOLDER_DATES.has(upper) || PLACEHOLDER_DATES.has(upper.replace(/\s+/g, ''))) {
    return true;
  }
  const ymd = raw.trim();
  return ymd.startsWith('1900-01-01') || ymd.startsWith('01-01-1900') ||
    ymd.startsWith('01/01/1900');
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function ymdIfValid(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return null;
  }
  if (year < 1901 || year > 2100) return null;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  const ymd = `${year}-${pad2(month)}-${pad2(day)}`;
  return ymd === '1900-01-01' ? null : ymd;
}

/** Normalize DD-MM-YYYY, DD/MM/YYYY, YYYY-MM-DD, or ISO timestamps to YYYY-MM-DD. */
export function normalizeApisathiDate(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text || isPlaceholderDate(text)) return null;

  const isoDate = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  if (isoDate) {
    return ymdIfValid(Number(isoDate[1]), Number(isoDate[2]), Number(isoDate[3]));
  }

  const dmy = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/.exec(text);
  if (dmy) {
    return ymdIfValid(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
  }

  const ymdSlash = /^(\d{4})[/.](\d{1,2})[/.](\d{1,2})/.exec(text);
  if (ymdSlash) {
    return ymdIfValid(
      Number(ymdSlash[1]),
      Number(ymdSlash[2]),
      Number(ymdSlash[3]),
    );
  }

  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return null;
  return ymdIfValid(
    parsed.getUTCFullYear(),
    parsed.getUTCMonth() + 1,
    parsed.getUTCDate(),
  );
}

function dateIsFutureOrToday(ymd: string | null): boolean {
  if (!ymd) return false;
  const end = new Date(`${ymd}T23:59:59.000Z`).getTime();
  return Number.isFinite(end) && end >= Date.now();
}

function daysRemainingFromYmd(ymd: string | null): number {
  if (!ymd) return 0;
  const end = new Date(`${ymd}T00:00:00.000Z`).getTime();
  if (!Number.isFinite(end)) return 0;
  return Math.max(0, Math.ceil((end - Date.now()) / (1000 * 60 * 60 * 24)));
}

function normalizeFuel(raw: unknown): FuelType {
  const v = String(raw ?? '').toUpperCase();
  if (v.includes('DIESEL')) return 'DIESEL';
  if (v.includes('CNG')) return 'CNG';
  if (v.includes('ELECTRIC') || v === 'EV') return 'ELECTRIC';
  if (v.includes('HYBRID')) return 'HYBRID';
  if (v.includes('PETROL') || v.includes('MOTOR SPIRIT')) return 'PETROL';
  return 'OTHER';
}

function lastFiveAlnum(raw: unknown): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  return chassisLast5ForStorage(String(raw)) ?? undefined;
}

function chassisLooksRejected(raw: string): boolean {
  if (isMaskedChassisNumber(raw)) return true;
  const alnum = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (alnum.length < 5) return true;
  const last5 = alnum.slice(-5);
  if (last5.length < 5) return true;
  const tail = raw.trim().slice(-5).toUpperCase();
  if (/XXX/.test(tail) || /\*\*\*/.test(tail) || /#{3}/.test(tail)) return true;
  if (/X{3,}/.test(last5) || /\*/.test(last5)) return true;
  return false;
}

function chassisFieldsFromUpstream(raw: unknown): {
  chassisLast5?: string;
  chassisAltLast5?: string;
} {
  if (raw === null || raw === undefined) {
    throw new ProviderHttpError(MASKED_CHASSIS_MESSAGE, 422);
  }
  const text = String(raw);
  if (chassisLooksRejected(text)) {
    throw new ProviderHttpError(MASKED_CHASSIS_MESSAGE, 422);
  }
  const identity = parseChassisIdentity(text);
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

function mapRcStatus(data: Record<string, unknown>): string | null {
  const blacklist = pickString(data, [
    'blacklist_status',
    'black_list_status',
    'blacklist',
    'blacklisted',
    'is_blacklisted',
    'noc_status',
  ]);
  if (blacklist) {
    const b = blacklist.toUpperCase();
    if (
      b === 'Y' ||
      b === 'YES' ||
      b === 'TRUE' ||
      b === '1' ||
      b.includes('BLACKLIST')
    ) {
      return 'BLACKLISTED';
    }
  }
  return (
    pickString(data, ['rc_status', 'rcStatus', 'status', 'vehicle_status']) ??
    null
  );
}

function toStateCode(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^[A-Za-z]{2}$/.test(trimmed)) return trimmed.toUpperCase();
  return STATE_NAME_TO_CODE[trimmed.toUpperCase()] ?? trimmed.toUpperCase();
}

function canonicalChallanStatus(raw: string, courtName?: string): CanonicalChallanStatus {
  const s = raw.toUpperCase();
  if (
    s.includes('VIRTUAL') ||
    s.includes('COURT') ||
    Boolean(courtName)
  ) {
    return 'VIRTUAL_COURT';
  }
  if (
    s.includes('DISPOS') ||
    s.includes('PAID') ||
    s.includes('CLOSED') ||
    s.includes('SETTLED')
  ) {
    return 'DISPOSED';
  }
  return 'PENDING';
}

function canonicalToChallanItem(row: CanonicalChallanRecord): ChallanItem {
  const status: ChallanItem['status'] =
    row.status === 'DISPOSED'
      ? 'PAID'
      : row.status === 'VIRTUAL_COURT'
      ? 'DISPUTED'
      : 'UNPAID';
  return {
    challanNumber: row.challan_number,
    amount: row.amount,
    violationDate: row.challan_date ?? new Date().toISOString().slice(0, 10),
    violationType: row.offense_name,
    location: row.state_code ?? 'Traffic Jurisdiction',
    status,
    state: row.state_code,
    courtName: row.court_name,
    courtChallan: row.status === 'VIRTUAL_COURT',
  };
}

function extractChallanRows(payload: Record<string, unknown>): Record<string, unknown>[] {
  const nested = flattenRcPayload(payload);
  const lists = [
    nested.challans,
    nested.challan_details,
    nested.challan_list,
    nested.pendingData,
    nested.disposedData,
    nested.results,
  ];
  const rows: Record<string, unknown>[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const rec = asRecord(item);
      if (rec) rows.push(rec);
    }
  }
  return rows;
}

function mapCanonicalChallan(raw: Record<string, unknown>): CanonicalChallanRecord | null {
  const challanNumber = pickString(raw, [
    'challan_number',
    'challan_no',
    'challanNo',
    'notice_no',
  ]);
  if (!challanNumber) return null;

  const amountRaw = pickUnknown(raw, ['amount', 'challan_amount', 'fine_amount', 'penalty']);
  const amount = Number(String(amountRaw ?? '0').replace(/[^0-9.]/g, ''));
  const courtName = pickString(raw, ['court_name', 'courtName', 'court']);
  const statusRaw = pickString(raw, [
    'challan_status',
    'status',
    'payment_status',
  ]) ?? 'PENDING';
  const stateCode = toStateCode(
    pickString(raw, ['state_code', 'state', 'state_name', 'rto_state']),
  );

  return {
    challan_number: challanNumber,
    challan_date: normalizeApisathiDate(
      pickUnknown(raw, ['challan_date', 'challan_date_time', 'violation_date', 'date']),
    ),
    offense_name:
      pickString(raw, [
        'offense_name',
        'offence',
        'offense',
        'violation_type',
        'challan_reason',
      ]) ?? 'Traffic Violation',
    amount: Number.isFinite(amount) ? amount : 0,
    status: canonicalChallanStatus(statusRaw, courtName),
    court_name: courtName,
    state_code: stateCode,
  };
}

function isNoChallanMessage(message: string): boolean {
  return /no challan|no pending challan|clean vehicle|echallan_count.?0/i.test(message);
}

function fullIdentityOrUndefined(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const alnum = raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  // vehicles.chassis_last_5 / engine_last_5 are 5 chars — never send those as full IDs.
  if (alnum.length < 8) return undefined;
  return alnum;
}

function policyNumberOf(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const v = raw.trim();
  if (!v || v === '00000' || v.toUpperCase() === 'NA' || v.toUpperCase() === 'NULL') {
    return undefined;
  }
  return v;
}

export class ApisathiProvider implements IVehicleDataProvider {
  private readonly apiKey: string;
  private readonly endpointUrl: string;
  private readonly challanEndpointUrl: string;
  private readonly timeoutMs: number;

  constructor(options?: {
    apiKey?: string;
    endpointUrl?: string;
    timeoutMs?: number;
  }) {
    const apiKey = (options?.apiKey ?? Deno.env.get('APISATHI_API_KEY') ?? '')
      .trim();
    if (!apiKey) {
      throw new Error(
        'APISATHI_API_KEY is missing in environment variables. Set APISATHI_API_KEY when VEHICLE_PROVIDER=apisathi.',
      );
    }
    if (isTestApiKey(apiKey)) {
      throw new ProviderHttpError(SAMPLE_RC_MESSAGE, 503);
    }

    this.apiKey = apiKey;
    this.endpointUrl = normalizeEndpointUrl(
      options?.endpointUrl ?? Deno.env.get('APISATHI_ENDPOINT_URL') ?? undefined,
    );
    this.challanEndpointUrl = normalizeEndpointUrl(
      Deno.env.get('APISATHI_CHALLAN_ENDPOINT_URL') ?? DEFAULT_CHALLAN_ENDPOINT_URL,
    );
    const timeoutRaw =
      options?.timeoutMs ??
      Number(Deno.env.get('APISATHI_TIMEOUT_MS') ?? DEFAULT_TIMEOUT_MS);
    this.timeoutMs =
      Number.isFinite(timeoutRaw) && timeoutRaw > 0
        ? timeoutRaw
        : DEFAULT_TIMEOUT_MS;

    safeLog('apisathi client configured', {
      endpointUrl: this.endpointUrl,
      challanEndpointUrl: this.challanEndpointUrl,
      timeoutMs: this.timeoutMs,
    });
  }

  async getVehicleDetails(regNumber: string): Promise<StandardVehicleCompliance> {
    const plate = cleanPlate(regNumber);
    const plateHash = await plateAuditHash(plate);

    const json = await withRetryAndCircuit(
      'apisathi',
      () => this.postRc(plate, plateHash),
      { maxRetries: 0 },
    );

    const data = flattenRcPayload(json);
    const { code, message } = errorEnvelope(json);
    const resultCode = resultCodeOf(data);
    const verifiedRaw = data.verified;
    const verified =
      verifiedRaw === true ||
      String(verifiedRaw ?? '').toLowerCase() === 'true';

    if (
      looksLikeNotFound(code, message, resultCode) ||
      verifiedRaw === false ||
      String(verifiedRaw ?? '').toLowerCase() === 'false'
    ) {
      throw new ProviderHttpError(
        'Vehicle registration not found in VAHAN records. Check the plate and try again.',
        404,
        200,
      );
    }

    const chassisRaw = pickUnknown(data, [
      'chassis_number',
      'chasi_no',
      'vehicle_chasi_number',
      'chassis_no',
      'chassis',
      'vehicle_chassis_number',
      'rc_chassis_no',
    ]);
    const makerHint = pickString(data, [
      'maker',
      'maker_description',
      'maker_model',
      'model',
      'owner_name',
    ]);
    if (
      looksLikeSandboxSample(makerHint) ||
      looksLikeSandboxSample(chassisRaw) ||
      looksLikeSandboxSample(data.owner_name)
    ) {
      safeError('apisathi sandbox sample RC rejected', { plateHash });
      throw new ProviderHttpError(SAMPLE_RC_MESSAGE, 503);
    }

    if (!verified && !chassisRaw && !pickString(data, ['owner_name', 'maker_model', 'maker'])) {
      throw new ProviderHttpError(
        'Vehicle registration not found in VAHAN records. Check the plate and try again.',
        404,
        200,
      );
    }

    const chassis = chassisFieldsFromUpstream(chassisRaw);
    const engineRaw = pickUnknown(data, [
      'engine_number',
      'eng_no',
      'vehicle_engine_number',
      'engine_no',
      'rc_engine_no',
    ]);

    const maker = pickString(data, ['maker', 'maker_description', 'vehicle_manufacturer_name']) ??
      '';
    const model = pickString(data, ['maker_model', 'model', 'vehicle_model']) ?? '';
    const makerModel = [maker, model]
      .filter((part, idx, arr) => part && arr.indexOf(part) === idx)
      .join(' ')
      .trim() || model || maker || 'UNKNOWN';

    const registrationDate =
      normalizeApisathiDate(
        pickUnknown(data, [
          'registration_date',
          'reg_date',
          'regn_dt',
          'rc_regn_dt',
        ]),
      ) ?? '';

    const pucUpto = normalizeApisathiDate(
      pickUnknown(data, [
        'pucc_upto',
        'puc_upto',
        'puc_expiry',
        'pucc_expiry',
        'puc_valid_upto',
        'rc_pucc_upto',
      ]),
    );
    const insuranceUpto = normalizeApisathiDate(
      pickUnknown(data, [
        'insurance_upto',
        'insurance_expiry',
        'insurance_valid_upto',
        'rc_insurance_upto',
      ]),
    );
    const fitnessUpto = normalizeApisathiDate(
      pickUnknown(data, [
        'fitness_upto',
        'fit_up_to',
        'fit_dt',
        'rc_fit_upto',
        'fitness_valid_upto',
      ]),
    );

    const insurer = pickString(data, [
      'insurance_company',
      'insurer',
      'insurer_name',
      'insurance_company_name',
      'rc_insurance_comp',
    ]) ?? null;

    const vehicleClass =
      pickString(data, ['vehicle_class', 'vehicleClass', 'class', 'rc_vh_class_desc']) ??
      null;
    const rto =
      pickString(data, [
        'rto',
        'registered_at_rto',
        'registering_authority',
        'office_name',
        'rto_code',
      ]) ?? null;

    return {
      regNumber: pickString(data, ['rc_number', 'reg_no', 'registration_number']) ?? plate,
      chassisLast5: chassis.chassisLast5,
      chassisAltLast5: chassis.chassisAltLast5,
      engineLast5: lastFiveAlnum(engineRaw),
      makerModel,
      fuelType: normalizeFuel(pickUnknown(data, ['fuel_type', 'fuel', 'rc_fuel_desc'])),
      registrationDate,
      vehicleClass,
      rto,
      rcStatus: mapRcStatus(data),
      puc: {
        isValid: dateIsFutureOrToday(pucUpto),
        validUpto: pucUpto,
        daysRemaining: daysRemainingFromYmd(pucUpto),
        pucNumber: pickString(data, [
          'pucc_number',
          'pucc_no',
          'puc_number',
          'puc_no',
          'rc_pucc_no',
        ]),
      },
      insurance: {
        isValid: dateIsFutureOrToday(insuranceUpto),
        validUpto: insuranceUpto,
        companyName: insurer,
        policyNumber: policyNumberOf(
          pickString(data, [
            'insurance_policy_number',
            'insurance_policy_no',
            'policy_number',
            'policy_no',
            'rc_insurance_policy_no',
          ]),
        ),
      },
      fitness: {
        validUpto: fitnessUpto,
      },
      contactCompliance: contactComplianceFromRcData(data),
    };
  }

  async getPendingChallans(
    regNumber: string,
    chassisLast5?: string,
  ): Promise<ChallanItem[]> {
    return this.fetchChallans(regNumber, { chassisNumber: chassisLast5 });
  }

  /**
   * Paid e-challan lookup. Call only from an on-demand refresh path.
   * API Sathi rc-challan accepts `rc_number` only (additionalProperties: false).
   * Full chassis/engine are accepted here for adapters that need them, but last-5
   * values from `vehicles` are never sent upstream.
   */
  async fetchChallans(
    regNumber: string,
    identity?: ChallanLookupIdentity,
  ): Promise<ChallanItem[]> {
    const plate = cleanPlate(regNumber);
    const plateHash = await plateAuditHash(plate);
    const chassisFull = fullIdentityOrUndefined(identity?.chassisNumber);
    const engineFull = fullIdentityOrUndefined(identity?.engineNumber);

    const json = await withRetryAndCircuit(
      'apisathi-challan',
      () => this.postChallan(plate, plateHash, chassisFull, engineFull),
      { maxRetries: 0 },
    );

    const data = flattenRcPayload(json);
    const { message } = errorEnvelope(json);
    const resultCode = resultCodeOf(data);
    const countRaw = data.echallan_count ?? data.challan_count;
    const count = countRaw === undefined || countRaw === null
      ? null
      : Number(countRaw);

    const rows = extractChallanRows(json);
    if (
      rows.length === 0 ||
      resultCode === '103' ||
      count === 0 ||
      isNoChallanMessage(message) ||
      isNoChallanMessage(String(data.message ?? ''))
    ) {
      return [];
    }

    return rows
      .map((row) => mapCanonicalChallan(row))
      .filter((row): row is CanonicalChallanRecord => row !== null)
      .map(canonicalToChallanItem);
  }

  private async postRc(
    plate: string,
    plateHash: string,
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await fetch(this.endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-API-Key': this.apiKey,
          'Idempotency-Key': crypto.randomUUID(),
        },
        body: JSON.stringify({ rc_number: plate }),
        signal: controller.signal,
      });

      const text = await res.text().catch(() => '');
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = text ? asRecord(JSON.parse(text)) : null;
      } catch {
        parsed = null;
      }

      const { code, message } = errorEnvelope(parsed);

      if (!res.ok) {
        safeError('apisathi rc lookup HTTP error', {
          plateHash,
          status: res.status,
          code: code || undefined,
        });
        throw this.mapHttpError(res.status, code, message);
      }

      if (!parsed) {
        safeError('apisathi rc lookup invalid JSON', {
          plateHash,
          status: res.status,
        });
        throw new ProviderHttpError(
          'Upstream RC provider returned invalid JSON.',
          502,
          res.status,
        );
      }

      return parsed;
    } catch (err) {
      if (err instanceof ProviderHttpError) throw err;
      if (err instanceof DOMException && err.name === 'AbortError') {
        safeError('apisathi rc lookup timeout', {
          plateHash,
          timeoutMs: this.timeoutMs,
        });
        throw new ProviderHttpError(
          `API Sathi request timed out after ${this.timeoutMs}ms.`,
          504,
          504,
        );
      }
      safeError('apisathi rc lookup network error', {
        plateHash,
        message: err instanceof Error ? err.message : 'network_error',
      });
      throw new ProviderHttpError(
        'Upstream RC provider unavailable. Please try again shortly.',
        502,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async postChallan(
    plate: string,
    plateHash: string,
    chassisFull?: string,
    engineFull?: string,
  ): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    const body: Record<string, string> = { rc_number: plate };
    // Official rc-challan schema is rc_number-only. Attach identity only when
    // full values exist AND the operator opted into a vendor that accepts them.
    const sendIdentity =
      (Deno.env.get('APISATHI_CHALLAN_SEND_IDENTITY') ?? '').toLowerCase() ===
      'true';
    if (sendIdentity && chassisFull) body.chassis_number = chassisFull;
    if (sendIdentity && engineFull) body.engine_number = engineFull;

    try {
      const res = await fetch(this.challanEndpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-API-Key': this.apiKey,
          'Idempotency-Key': crypto.randomUUID(),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const text = await res.text().catch(() => '');
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = text ? asRecord(JSON.parse(text)) : null;
      } catch {
        parsed = null;
      }

      const { code, message } = errorEnvelope(parsed);

      if (!res.ok) {
        if (res.status === 404 || isNoChallanMessage(message)) {
          return { challans: [], echallan_count: 0, result_code: 103 };
        }
        safeError('apisathi challan lookup HTTP error', {
          plateHash,
          status: res.status,
          code: code || undefined,
        });
        throw this.mapHttpError(res.status, code, message);
      }

      if (!parsed) {
        safeError('apisathi challan lookup invalid JSON', {
          plateHash,
          status: res.status,
        });
        throw new ProviderHttpError(
          'Upstream challan provider returned invalid JSON.',
          502,
          res.status,
        );
      }

      return parsed;
    } catch (err) {
      if (err instanceof ProviderHttpError) throw err;
      if (err instanceof DOMException && err.name === 'AbortError') {
        safeError('apisathi challan lookup timeout', {
          plateHash,
          timeoutMs: this.timeoutMs,
        });
        throw new ProviderHttpError(
          `API Sathi challan request timed out after ${this.timeoutMs}ms.`,
          504,
          504,
        );
      }
      safeError('apisathi challan lookup network error', {
        plateHash,
        message: err instanceof Error ? err.message : 'network_error',
      });
      throw new ProviderHttpError(
        'Upstream challan provider unavailable. Please try again shortly.',
        502,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private mapHttpError(
    status: number,
    code: string,
    message: string,
  ): ProviderHttpError {
    if (
      status === 404 ||
      looksLikeNotFound(code, message, '')
    ) {
      return new ProviderHttpError(
        'Vehicle registration not found in VAHAN records. Check the plate and try again.',
        404,
        status,
      );
    }
    if (status === 422 && looksLikeNotFound(code, message, '')) {
      return new ProviderHttpError(
        'Vehicle registration not found in VAHAN records. Check the plate and try again.',
        404,
        status,
      );
    }
    if (status === 401 || code === 'INVALID_API_KEY') {
      return new ProviderHttpError(
        'Upstream RC provider rejected credentials. Check APISATHI_API_KEY.',
        502,
        status,
      );
    }
    if (status === 403 || code === 'OUT_OF_SCOPE') {
      return new ProviderHttpError(
        'API Sathi key is not activated for vehicle RC lookups. Check APISATHI_API_KEY product scope.',
        502,
        status,
      );
    }
    if (status === 402 || code === 'INSUFFICIENT_BALANCE') {
      return new ProviderHttpError(
        'API Sathi wallet balance is insufficient. Recharge the provider wallet and retry.',
        502,
        status,
      );
    }
    if (status === 429 || code === 'RATE_LIMITED') {
      return new ProviderHttpError(
        'Upstream RC provider rate-limited. Try again in a few minutes.',
        502,
        status,
      );
    }
    if (status === 504 || code === 'TIMEOUT') {
      return new ProviderHttpError(
        'Upstream RC provider timed out. Please try again shortly.',
        504,
        status,
      );
    }
    if (status >= 500) {
      return new ProviderHttpError(
        'Upstream RC provider unavailable. Please try again shortly.',
        502,
        status,
      );
    }
    if (status === 422 || code === 'INVALID_INPUT' || code === 'INVALID_REQUEST') {
      return new ProviderHttpError(
        'Vehicle registration not found in VAHAN records. Check the plate and try again.',
        404,
        status,
      );
    }
    return new ProviderHttpError(
      'Upstream RC provider unavailable. Please try again shortly.',
      502,
      status,
    );
  }
}
