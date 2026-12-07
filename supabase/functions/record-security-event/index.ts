/**
 * record-security-event — authenticated clients record CERT-In audit events
 * (AUTH_LOGIN / AUTH_FAIL). Body is redacted; no raw OTP/phones in payload.
 *
 * Body: { eventType: 'AUTH_LOGIN' | 'AUTH_FAIL', channel?: string, reason?: string }
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { z } from 'https://esm.sh/zod@3.23.8';

import { jsonResponse, optionsResponse } from '../_shared/cors.ts';
import {
  clientIpFromRequest,
  userAgentFromRequest,
  writeAuditLog,
} from '../_shared/security.ts';
import type { ApiResponse } from '../_shared/types.ts';

const RequestSchema = z.object({
  eventType: z.enum(['AUTH_LOGIN', 'AUTH_FAIL', 'AGE_ATTEST']),
  channel: z.enum(['email', 'phone', 'password', 'unknown']).optional(),
  reason: z.string().max(200).optional(),
});

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return optionsResponse();
  if (req.method !== 'POST') {
    return jsonResponse(
      { success: false, error: 'Method not allowed' } satisfies ApiResponse<never>,
      405,
    );
  }

  const authHeader = req.headers.get('Authorization');
  // AUTH_FAIL may happen without a session — allow anon with optional JWT.
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const anon = Deno.env.get('SUPABASE_ANON_KEY');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !anon || !serviceKey) {
    return jsonResponse(
      { success: false, error: 'Server misconfiguration' } satisfies ApiResponse<never>,
      500,
    );
  }

  const body = await req.json().catch(() => null);
  const parsed = RequestSchema.safeParse(body);
  if (!parsed.success) {
    return jsonResponse(
      { success: false, error: 'Invalid body' } satisfies ApiResponse<never>,
      400,
    );
  }

  let userId: string | null = null;
  if (authHeader?.startsWith('Bearer ')) {
    const userClient = createClient(supabaseUrl, anon, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: { user } } = await userClient.auth.getUser();
    userId = user?.id ?? null;
  }

  if (parsed.data.eventType === 'AUTH_LOGIN' && !userId) {
    return jsonResponse(
      { success: false, error: 'Unauthorized' } satisfies ApiResponse<never>,
      401,
    );
  }

  if (parsed.data.eventType === 'AGE_ATTEST' && !userId) {
    return jsonResponse(
      { success: false, error: 'Unauthorized' } satisfies ApiResponse<never>,
      401,
    );
  }

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  await writeAuditLog(admin, {
    userId,
    eventType: parsed.data.eventType,
    ipAddress: clientIpFromRequest(req),
    userAgent: userAgentFromRequest(req),
    requestPayload: {
      channel: parsed.data.channel ?? 'unknown',
      reason: parsed.data.reason ?? null,
    },
  });

  return jsonResponse({
    success: true,
    data: { recorded: true },
  } satisfies ApiResponse<{ recorded: boolean }>);
});
