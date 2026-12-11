/**
 * delete-account — DPDP Act 2023 right to erasure (self-serve).
 *
 * Authenticates the caller JWT, runs transactional execute_dpdp_user_erasure
 * (anonymizes tax ledgers; deletes operational PII), then deletes auth.users.
 *
 * Body: { confirm: "DELETE" }
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { z } from 'https://esm.sh/zod@3.23.8';

import { jsonResponse, optionsResponse } from '../_shared/cors.ts';
import { safeError } from '../_shared/logger.ts';
import {
  clientIpFromRequest,
  userAgentFromRequest,
  writeAuditLog,
} from '../_shared/security.ts';
import type { ApiResponse } from '../_shared/types.ts';

const RequestSchema = z.object({
  confirm: z.literal('DELETE'),
});

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return optionsResponse();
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
        { success: false, error: 'Unauthorized' } satisfies ApiResponse<never>,
        401,
      );
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const anon = Deno.env.get('SUPABASE_ANON_KEY');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !anon || !serviceKey) {
      return jsonResponse(
        { success: false, error: 'Server misconfiguration' } satisfies ApiResponse<never>,
        500,
      );
    }

    const userClient = createClient(supabaseUrl, anon, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const {
      data: { user },
      error: authError,
    } = await userClient.auth.getUser();

    if (authError || !user) {
      return jsonResponse(
        { success: false, error: 'Unauthorized' } satisfies ApiResponse<never>,
        401,
      );
    }

    const body = await req.json().catch(() => null);
    const parsed = RequestSchema.safeParse(body);
    if (!parsed.success) {
      return jsonResponse(
        {
          success: false,
          error: 'Confirmation required. Send { "confirm": "DELETE" }.',
        } satisfies ApiResponse<never>,
        400,
      );
    }

    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    await writeAuditLog(admin, {
      userId: user.id,
      eventType: 'ERASURE_REQUEST',
      ipAddress: clientIpFromRequest(req),
      userAgent: userAgentFromRequest(req),
      requestPayload: { confirm: 'DELETE' },
    });
    await writeAuditLog(admin, {
      userId: user.id,
      eventType: 'ACCOUNT_DELETE',
      ipAddress: clientIpFromRequest(req),
      userAgent: userAgentFromRequest(req),
      requestPayload: { confirm: 'DELETE' },
    });

    const { data: erasure, error: erasureError } = await admin.rpc(
      'execute_dpdp_user_erasure',
      { p_user_id: user.id },
    );
    if (erasureError) {
      throw new Error(`execute_dpdp_user_erasure failed: ${erasureError.message}`);
    }

    const { error: deleteAuthError } = await admin.auth.admin.deleteUser(user.id);
    if (deleteAuthError) {
      safeError('auth.admin.deleteUser failed', {
        message: deleteAuthError.message,
      });
      return jsonResponse(
        {
          success: false,
          error: `Account data purged but auth deletion failed: ${deleteAuthError.message}`,
        } satisfies ApiResponse<never>,
        500,
      );
    }

    return jsonResponse({
      success: true,
      data: { deletedUserId: user.id, erasure },
    } satisfies ApiResponse<{ deletedUserId: string; erasure: unknown }>);
  } catch (err) {
    safeError('delete-account failed', {
      message: err instanceof Error ? err.message : String(err),
    });
    return jsonResponse(
      {
        success: false,
        error: err instanceof Error ? err.message : 'Account deletion failed',
      } satisfies ApiResponse<never>,
      500,
    );
  }
});
