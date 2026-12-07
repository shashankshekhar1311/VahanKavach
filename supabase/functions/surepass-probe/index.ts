/**
 * surepass-probe — one-shot RC Full validation (no VahanKavach credit burn).
 *
 * Auth: service-role Bearer only.
 * Body: { regNumber: string }
 *
 * Returns a redacted quality report so we can see if Surepass is healthy
 * without dumping PII or burning app scan credits.
 */

import { z } from 'https://esm.sh/zod@3.23.8';

import { jsonResponse, optionsResponse } from '../_shared/cors.ts';
import type { ApiResponse } from '../_shared/types.ts';

const RequestSchema = z.object({
  regNumber: z
    .string()
    .trim()
    .min(6)
    .max(16)
    .transform((s) => s.toUpperCase().replace(/[^A-Z0-9]/g, '')),
  /** When true, include redacted field inventory of Surepass `data`. */
  dumpFields: z.boolean().optional().default(false),
  /**
   * Discover challan endpoint (HEAD-style probe of candidate paths).
   * 404s are free per Surepass billing; stops at first 200/422.
   */
  discoverChallan: z.boolean().optional().default(false),
});

const CHALLAN_PATH_CANDIDATES = [
  // Console: advanced-rc-challan
  '/rc/rc-related/challan-advanced',
  '/rc/challan-details',
  '/echallan/challan-details',
];

const SENSITIVE_KEY =
  /owner|name|father|address|mobile|phone|email|aadhaar|aadhar|chasi|chassis|engine|eng_no|policy|financer|nominee/i;
const PUC_KEY = /puc|pollut/i;

function describeValue(value: unknown): {
  type: string;
  present: boolean;
  empty: boolean;
  preview?: string | number | boolean | null;
} {
  if (value === null || value === undefined) {
    return { type: value === null ? 'null' : 'undefined', present: false, empty: true };
  }
  if (Array.isArray(value)) {
    return {
      type: 'array',
      present: true,
      empty: value.length === 0,
      preview: `len:${value.length}`,
    };
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value as Record<string, unknown>);
    return {
      type: 'object',
      present: true,
      empty: keys.length === 0,
      preview: `keys:${keys.slice(0, 12).join(',')}`,
    };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return {
      type: 'string',
      present: true,
      empty: trimmed.length === 0,
      preview: trimmed.length > 0 ? `len:${trimmed.length}` : '',
    };
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return { type: typeof value, present: true, empty: false, preview: value };
  }
  return { type: typeof value, present: true, empty: false };
}

/** Redacted inventory: full values only for PUC / less_info / status-ish keys. */
function inventoryDataFields(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (PUC_KEY.test(key) || key === 'less_info' || key === 'rc_status' || key === 'client_id') {
      out[key] = value ?? null;
      continue;
    }
    const desc = describeValue(value);
    if (SENSITIVE_KEY.test(key)) {
      out[key] = {
        type: desc.type,
        present: desc.present && !desc.empty,
        redacted: true,
      };
      continue;
    }
    out[key] = desc;
  }
  return out;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

/** Collect platform service credentials (legacy JWT + new secret keys). */
function serviceRoleCandidates(): string[] {
  const out: string[] = [];
  const primary = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')?.trim() ?? '';
  if (primary) out.push(primary);

  const rawSecrets = Deno.env.get('SUPABASE_SECRET_KEYS')?.trim() ?? '';
  if (rawSecrets) {
    try {
      const parsed = JSON.parse(rawSecrets) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim()) out.push(item.trim());
          else if (
            item &&
            typeof item === 'object' &&
            typeof (item as { api_key?: string }).api_key === 'string'
          ) {
            const k = (item as { api_key: string }).api_key.trim();
            if (k) out.push(k);
          }
        }
      } else if (typeof parsed === 'string' && parsed.trim()) {
        out.push(parsed.trim());
      }
    } catch {
      for (const part of rawSecrets.split(/[\s,]+/)) {
        if (part) out.push(part);
      }
    }
  }
  return [...new Set(out)];
}

function authorizeServiceRole(req: Request): boolean {
  const candidates = serviceRoleCandidates();
  const auth = req.headers.get('Authorization')?.trim() ?? '';
  const bearer = auth.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? '';
  const apikey = req.headers.get('apikey')?.trim() ?? '';

  for (const expected of candidates) {
    if (bearer && timingSafeEqual(bearer, expected)) return true;
    if (apikey && timingSafeEqual(apikey, expected)) return true;
  }

  // Optional one-shot ops token (set via secrets; omit in normal operation).
  const probeToken = Deno.env.get('OPS_PROBE_TOKEN')?.trim() ?? '';
  const provided =
    req.headers.get('x-ops-probe-token')?.trim() ??
    bearer ??
    '';
  if (probeToken && provided && timingSafeEqual(provided, probeToken)) {
    return true;
  }
  return false;
}

function normalizeBaseUrl(raw: string | undefined): string {
  let base = (raw ?? 'https://kyc-api.surepass.io/api/v1').trim().replace(
    /\/+$/,
    '',
  );
  if (/^https?:\/\/(kyc-api|sandbox)\.surepass\.io$/i.test(base)) {
    base = `${base}/api/v1`;
  }
  return base;
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return optionsResponse(req);
  if (req.method === 'GET') {
    return new Response('VahanKavach surepass-probe OK', { status: 200 });
  }
  if (req.method !== 'POST') {
    return jsonResponse(
      { success: false, error: 'Method not allowed' } satisfies ApiResponse<never>,
      405,
    );
  }
  if (!authorizeServiceRole(req)) {
    return jsonResponse(
      { success: false, error: 'Unauthorized' } satisfies ApiResponse<never>,
      401,
    );
  }

  const live = (Deno.env.get('SUREPASS_LIVE_ENABLED') ?? 'true').toLowerCase();
  if (live === 'false' || live === '0' || live === 'off') {
    return jsonResponse(
      {
        success: false,
        error: 'SUREPASS_LIVE_ENABLED=false — enable before probing',
      } satisfies ApiResponse<never>,
      503,
    );
  }

  const token = Deno.env.get('SUREPASS_API_TOKEN')?.trim();
  if (!token) {
    return jsonResponse(
      { success: false, error: 'SUREPASS_API_TOKEN missing' } satisfies ApiResponse<never>,
      500,
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(
      { success: false, error: 'Invalid JSON' } satisfies ApiResponse<never>,
      400,
    );
  }
  const parsed = RequestSchema.safeParse(body);
  if (!parsed.success) {
    return jsonResponse(
      {
        success: false,
        error: parsed.error.issues[0]?.message ?? 'Invalid body',
      } satisfies ApiResponse<never>,
      400,
    );
  }

  const baseUrl = normalizeBaseUrl(Deno.env.get('SUREPASS_BASE_URL') ?? undefined);
  const started = Date.now();

  if (parsed.data.discoverChallan) {
    const body = {
      rc_number: parsed.data.regNumber,
      id_number: parsed.data.regNumber,
    };
    const attempts: Array<Record<string, unknown>> = [];
    let winner: string | null = null;

    for (const path of CHALLAN_PATH_CANDIDATES) {
      try {
        const res = await fetch(`${baseUrl}${path}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(body),
        });
        const text = await res.text();
        const isJson = text.trim().startsWith('{') || text.trim().startsWith('[');
        let messageCode: string | null = null;
        let dataKeys: string[] | null = null;
        let challanCount: number | null = null;
        if (isJson) {
          try {
            const j = JSON.parse(text) as Record<string, unknown>;
            messageCode = String(j.message_code ?? j.message ?? '') || null;
            const d = (j.data ?? {}) as Record<string, unknown>;
            dataKeys = Object.keys(d).sort();
            const lists = [
              d.challans,
              d.challan_details,
              d.pendingData,
              d.disposedData,
            ];
            challanCount = lists.reduce((n: number, v) => {
              return n + (Array.isArray(v) ? v.length : 0);
            }, 0);
          } catch {
            /* ignore */
          }
        }
        const row = {
          path,
          httpStatus: res.status,
          contentType: res.headers.get('content-type'),
          isJson,
          messageCode,
          dataKeys,
          challanCount,
        };
        attempts.push(row);
        if (res.status === 200 || res.status === 422) {
          winner = path;
          break;
        }
      } catch (err) {
        attempts.push({
          path,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return jsonResponse({
      success: true,
      data: {
        mode: 'challan-discover',
        regNumber: parsed.data.regNumber,
        baseUrl,
        latencyMs: Date.now() - started,
        winner,
        pinnedHint: winner
          ? `SUREPASS_CHALLAN_PATH=${winner}`
          : null,
        attempts,
      },
    } as ApiResponse<Record<string, unknown>>);
  }

  const url = `${baseUrl}/rc/rc-full`;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ id_number: parsed.data.regNumber }),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      return jsonResponse(
        {
          success: false,
          error: 'Surepass returned non-JSON',
          data: {
            httpStatus: res.status,
            latencyMs: Date.now() - started,
            bodyPreview: text.slice(0, 120),
          },
        } as ApiResponse<Record<string, unknown>>,
        502,
      );
    }

    const data = (json.data ?? {}) as Record<string, unknown>;
    const chassis = String(
      data.vehicle_chasi_number ?? data.chasi_no ?? data.chassis_number ?? '',
    ).trim();
    const puccUpto = data.pucc_upto;
    const puccNumber = String(data.pucc_number ?? data.pucc_no ?? '').trim();
    const insuranceUpto = data.insurance_upto;
    const maker = String(data.maker_model ?? '').trim();
    const lessInfo = data.less_info === true;
    const mobile = String(data.mobile_number ?? '').trim();
    const challanDetails = data.challan_details;

    const dataKeys = Object.keys(data).sort();
    const pucRelatedKeys = dataKeys.filter((k) => PUC_KEY.test(k));

    const report = {
      regNumber: parsed.data.regNumber,
      baseUrl,
      httpStatus: res.status,
      latencyMs: Date.now() - started,
      success: json.success === true,
      status_code: json.status_code ?? null,
      message: json.message ?? null,
      message_code: json.message_code ?? null,
      client_id: data.client_id ?? null,
      less_info: lessInfo,
      has_chassis: chassis.length >= 5,
      chassis_last5: chassis.length >= 5 ? chassis.slice(-5) : null,
      has_maker: maker.length > 0,
      has_insurance: Boolean(insuranceUpto),
      has_pucc: Boolean(puccUpto) || puccNumber.length > 0,
      pucc_upto: puccUpto ?? null,
      pucc_number: puccNumber.length > 0 ? `len:${puccNumber.length}` : null,
      puc_related_keys: pucRelatedKeys,
      top_level_keys: Object.keys(json).sort(),
      data_key_count: dataKeys.length,
      data_keys: dataKeys,
      has_mobile: mobile.length > 0,
      has_challan_details: Array.isArray(challanDetails)
        ? challanDetails.length > 0
        : challanDetails != null,
      rc_status: data.rc_status ?? null,
      healthy_for_protect:
        json.success === true &&
        chassis.length >= 5 &&
        maker.length > 0,
      ...(parsed.data.dumpFields
        ? { data_field_inventory: inventoryDataFields(data) }
        : {}),
    };

    return jsonResponse({
      success: true,
      data: report,
    } satisfies ApiResponse<typeof report>);
  } catch (err) {
    return jsonResponse(
      {
        success: false,
        error: err instanceof Error ? err.message : 'Probe failed',
      } satisfies ApiResponse<never>,
      502,
    );
  }
});
