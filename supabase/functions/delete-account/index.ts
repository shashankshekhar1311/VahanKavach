/**
 * delete-account — DPDP Act 2023 right to erasure (self-serve).
 *
 * Authenticates the caller JWT, purges application data (including orphan RC
 * cache + staging OTP + audit/ops PII redaction), then deletes auth.users.
 *
 * Body: { confirm: "DELETE" }
 */

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { z } from 'https://esm.sh/zod@3.23.8';

import { jsonResponse, optionsResponse } from '../_shared/cors.ts';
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

    // Orphans + consent archive + audit/ops redaction BEFORE owned-row deletes.
    // Live consent_audit_logs rows are deleted after archive; consent_audit_archive,
    // consent_purpose_grants (withdrawn), and consent_withdrawal_events are retained.
    const { error: orphanError } = await admin.rpc('erase_user_orphans', {
      p_user_id: user.id,
    });
    if (orphanError) {
      throw new Error(`erase_user_orphans failed: ${orphanError.message}`);
    }

    await eraseUserData(admin, user.id, user.phone ?? null);

    const { error: deleteAuthError } = await admin.auth.admin.deleteUser(user.id);
    if (deleteAuthError) {
      console.error('auth.admin.deleteUser failed', deleteAuthError);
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
      data: { deletedUserId: user.id },
    } satisfies ApiResponse<{ deletedUserId: string }>);
  } catch (err) {
    console.error('delete-account failed', err);
    return jsonResponse(
      {
        success: false,
        error: err instanceof Error ? err.message : 'Account deletion failed',
      } satisfies ApiResponse<never>,
      500,
    );
  }
});

/**
 * Owned-row purge. Consent already archived + withdrawn by erase_user_orphans.
 * vehicles → challans cascade. auth.users delete cascades remaining FKs.
 */
async function eraseUserData(
  admin: SupabaseClient,
  userId: string,
  phone: string | null,
): Promise<void> {
  const steps: Array<{
    label: string;
    run: () => PromiseLike<{ error: { message: string } | null }>;
  }> = [
    {
      label: 'consent_audit_logs',
      run: () => admin.from('consent_audit_logs').delete().eq('user_id', userId),
    },
    {
      label: 'vehicle_claim_attempts',
      run: () => admin.from('vehicle_claim_attempts').delete().eq('user_id', userId),
    },
    {
      label: 'vehicle_lookups',
      run: () => admin.from('vehicle_lookups').delete().eq('user_id', userId),
    },
    {
      label: 'payment_attempts',
      run: () => admin.from('payment_attempts').delete().eq('user_id', userId),
    },
    {
      label: 'vehicle_entitlements',
      run: () => admin.from('vehicle_entitlements').delete().eq('user_id', userId),
    },
    {
      label: 'vehicles',
      run: () => admin.from('vehicles').delete().eq('user_id', userId),
    },
    {
      label: 'subscriptions',
      run: () => admin.from('subscriptions').delete().eq('user_id', userId),
    },
    {
      label: 'profiles',
      run: () => admin.from('profiles').delete().eq('id', userId),
    },
  ];

  if (phone) {
    const digits = phone.replace(/\D/g, '');
    const local = digits.length === 12 && digits.startsWith('91')
      ? digits.slice(2)
      : digits.slice(-10);
    steps.unshift({
      label: 'staging_otp_inbox',
      run: () =>
        admin
          .from('staging_otp_inbox')
          .delete()
          .or(`phone.eq.${local},phone.eq.${digits}`),
    });
  }

  for (const step of steps) {
    const { error } = await step.run();
    if (error) {
      throw new Error(`Failed to delete ${step.label}: ${error.message}`);
    }
  }
}
