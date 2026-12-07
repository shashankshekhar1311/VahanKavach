/**
 * consent-manager-webhook — DPDP Consent Manager / principal withdrawal ingress.
 *
 * Auth: header x-consent-manager-secret must match CONSENT_MANAGER_WEBHOOK_SECRET.
 * Body JSON:
 *   {
 *     "action": "withdraw",
 *     "purpose": "ALERTS_TELEGRAM" | "VAHAN_RC_AND_CHALLAN_MONITORING" | ...,
 *     "userId"?: "uuid",
 *     "phone"?: "+91...",
 *     "email"?: "...",
 *     "vehicleId"?: "uuid",
 *     "principalRef"?: "external-cm-id"
 *   }
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { z } from 'https://esm.sh/zod@3.23.8';

import { jsonResponse, optionsResponse } from '../_shared/cors.ts';
import { writeAuditLog } from '../_shared/security.ts';
import type { ApiResponse } from '../_shared/types.ts';

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

const BodySchema = z.object({
  action: z.literal('withdraw'),
  purpose: z.enum([
    'RC_FULL_LOOKUP',
    'CHALLAN_MONITORING',
    'ALERTS_TELEGRAM',
    'ALERTS_WHATSAPP',
    'BILLING',
    'OPS_ANALYTICS',
    'VAHAN_RC_AND_CHALLAN_MONITORING',
  ]),
  userId: z.string().uuid().optional(),
  phone: z.string().optional(),
  email: z.string().email().optional(),
  vehicleId: z.string().uuid().optional(),
  principalRef: z.string().max(200).optional(),
});

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return optionsResponse(req);
  if (req.method !== 'POST') {
    return jsonResponse(
      { success: false, error: 'Method not allowed' } satisfies ApiResponse<never>,
      405,
      {},
      req,
    );
  }

  const expected = Deno.env.get('CONSENT_MANAGER_WEBHOOK_SECRET')?.trim() ?? '';
  const provided = req.headers.get('x-consent-manager-secret')?.trim() ?? '';
  if (!expected || !timingSafeEqual(expected, provided)) {
    return jsonResponse(
      { success: false, error: 'Forbidden' } satisfies ApiResponse<never>,
      403,
      {},
      req,
    );
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceKey) {
    return jsonResponse(
      { success: false, error: 'Server misconfiguration' } satisfies ApiResponse<never>,
      500,
      {},
      req,
    );
  }

  const raw = await req.json().catch(() => null);
  const parsed = BodySchema.safeParse(raw);
  if (!parsed.success) {
    return jsonResponse(
      { success: false, error: 'Invalid body' } satisfies ApiResponse<never>,
      400,
      {},
      req,
    );
  }

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let userId = parsed.data.userId ?? null;

  if (!userId && parsed.data.email) {
    const { data: users } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
    const match = users?.users?.find(
      (u) => u.email?.toLowerCase() === parsed.data.email!.toLowerCase(),
    );
    userId = match?.id ?? null;
  }

  if (!userId && parsed.data.phone) {
    const digits = parsed.data.phone.replace(/\D/g, '');
    const local = digits.length === 12 && digits.startsWith('91')
      ? digits.slice(2)
      : digits.slice(-10);
    const { data: profile } = await admin
      .from('profiles')
      .select('id')
      .or(`phone_number.eq.+91${local},phone_number.eq.${parsed.data.phone}`)
      .maybeSingle();
    userId = profile?.id ?? null;
  }

  if (!userId) {
    return jsonResponse(
      { success: false, error: 'Principal not found' } satisfies ApiResponse<never>,
      404,
      {},
      req,
    );
  }

  const { data: withdrawn, error } = await admin.rpc('withdraw_consent_purpose', {
    p_user_id: userId,
    p_purpose: parsed.data.purpose,
    p_source: 'CONSENT_MANAGER',
    p_vehicle_id: parsed.data.vehicleId ?? null,
  });

  if (error) {
    console.error('consent-manager withdraw failed', error.message);
    return jsonResponse(
      { success: false, error: 'Withdrawal failed' } satisfies ApiResponse<never>,
      500,
      {},
      req,
    );
  }

  await writeAuditLog(admin, {
    userId,
    eventType: 'CONSENT_WITHDRAW',
    requestPayload: {
      purpose: parsed.data.purpose,
      source: 'CONSENT_MANAGER',
      withdrawn: withdrawn ?? 0,
    },
  });

  return jsonResponse({
    success: true,
    data: { userId, withdrawn: Number(withdrawn ?? 0) },
  } satisfies ApiResponse<{ userId: string; withdrawn: number }>, 200, {}, req);
});
