/**
 * ops-agent — Founder ops co-pilot + morning digest.
 *
 * Auth: service-role Bearer (webhooks / pg_cron via pg_net).
 *
 * Body:
 *   { action: "query", text: string, channel?: "whatsapp"|"telegram", sender?: string }
 *   { action: "digest" }
 *
 * Secrets:
 *   OPS_AGENT_LLM_API_KEY (optional)
 *   OPS_AGENT_LLM_BASE_URL (optional, default OpenAI)
 *   OPS_AGENT_LLM_MODEL (optional)
 *   OPS_PROVIDER_BALANCE_ALERT (optional numeric threshold)
 *   TELEGRAM_BOT_TOKEN / WHATSAPP_* for digest delivery
 */

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { z } from 'https://esm.sh/zod@3.23.8';

import { jsonResponse, optionsResponse } from '../_shared/cors.ts';
import { buildDigestReport, handleOpsQuery } from '../_shared/ops/agent.ts';
import { listOpsAdminTargets } from '../_shared/ops/allowlist.ts';
import { telegramSendText } from '../_shared/notifications/telegram.provider.ts';
import { sendTextMessage } from '../_shared/whatsapp.client.ts';
import type { ApiResponse } from '../_shared/types.ts';

const RequestSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('query'),
    text: z.string().min(1).max(2000),
    channel: z.enum(['whatsapp', 'telegram']).optional(),
    sender: z.string().optional(),
  }),
  z.object({
    action: z.literal('digest'),
  }),
]);

function createServiceClient(): SupabaseClient {
  const url = Deno.env.get('SUPABASE_URL');
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) {
    throw new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing');
  }
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function bearerIsServiceRole(req: Request): boolean {
  const auth = req.headers.get('Authorization') ?? '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const token = m[1].trim();
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')?.trim() ?? '';
  if (!serviceKey || token.length !== serviceKey.length) return false;
  let mismatch = 0;
  for (let i = 0; i < serviceKey.length; i++) {
    mismatch |= serviceKey.charCodeAt(i) ^ token.charCodeAt(i);
  }
  return mismatch === 0;
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return optionsResponse(req);
  if (req.method === 'GET') {
    return new Response('VahanKavach ops-agent OK', { status: 200 });
  }
  if (req.method !== 'POST') {
    return jsonResponse(
      { success: false, error: 'Method not allowed' } satisfies ApiResponse<never>,
      405,
    );
  }

  if (!bearerIsServiceRole(req)) {
    return jsonResponse(
      { success: false, error: 'Unauthorized' } satisfies ApiResponse<never>,
      401,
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

  try {
    const admin = createServiceClient();

    if (parsed.data.action === 'query') {
      const reply = await handleOpsQuery(admin, parsed.data.text);
      return jsonResponse({
        success: true,
        data: { reply },
      } satisfies ApiResponse<{ reply: string }>);
    }

    const digest = await buildDigestReport(admin);
    const targets = await listOpsAdminTargets(admin);
    const deliveries: Array<{ channel: string; to: string; ok: boolean; error?: string }> =
      [];

    for (const phone of targets.phones) {
      try {
        await sendTextMessage(phone, digest.text);
        deliveries.push({ channel: 'whatsapp', to: phone, ok: true });
      } catch (err) {
        deliveries.push({
          channel: 'whatsapp',
          to: phone,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    for (const chatId of targets.telegramChatIds) {
      try {
        // telegramSendText expects HTML-ish; escape minimal by using plain-ish text
        await telegramSendText(
          chatId,
          digest.text
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;'),
        );
        deliveries.push({ channel: 'telegram', to: chatId, ok: true });
      } catch (err) {
        deliveries.push({
          channel: 'telegram',
          to: chatId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return jsonResponse({
      success: true,
      data: {
        alertLowBalance: digest.alertLowBalance,
        alertHighErrors: digest.alertHighErrors,
        deliveries,
        preview: digest.text,
      },
    } satisfies ApiResponse<{
      alertLowBalance: boolean;
      alertHighErrors: boolean;
      deliveries: typeof deliveries;
      preview: string;
    }>);
  } catch (err) {
    console.error('ops-agent error', err);
    return jsonResponse(
      {
        success: false,
        error: err instanceof Error ? err.message : 'Ops agent failed',
      } satisfies ApiResponse<never>,
      500,
    );
  }
});
