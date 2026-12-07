/**
 * auth-invite-gate — Supabase Auth Hook: Before User Created
 *
 * When app_security_settings.invite_only = true, rejects signup unless
 * email/phone is on public.invite_allowlist.
 *
 * Configure in Supabase Dashboard → Auth → Hooks → Before User Created
 * URL: https://<ref>.supabase.co/functions/v1/auth-invite-gate
 * Secret: AUTH_HOOK_SECRET (Standard Webhooks / shared secret per dashboard).
 *
 * verify_jwt = false (Auth calls before session exists).
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

import { jsonResponse, optionsResponse } from '../_shared/cors.ts';

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') return optionsResponse(req);
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: { message: 'Method not allowed' } }), {
      status: 405,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const hookSecret = Deno.env.get('AUTH_HOOK_SECRET')?.trim() ?? '';
  const authHeader = req.headers.get('Authorization') ?? '';
  // Dashboard may send Bearer <secret> or webhook signature schemes.
  const bearer = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const alt = req.headers.get('x-supabase-auth-hook-secret')?.trim() ?? '';
  if (
    !hookSecret ||
    (!timingSafeEqual(hookSecret, bearer) && !timingSafeEqual(hookSecret, alt))
  ) {
    return new Response(JSON.stringify({ error: { message: 'Forbidden' } }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceKey) {
    return new Response(
      JSON.stringify({ error: { message: 'Server misconfiguration' } }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }

  const payload = await req.json().catch(() => null) as {
    user?: { email?: string; phone?: string };
    email?: string;
    phone?: string;
  } | null;

  const email = payload?.user?.email ?? payload?.email ?? null;
  const phone = payload?.user?.phone ?? payload?.phone ?? null;

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: allowed, error } = await admin.rpc('is_identity_invited', {
    p_email: email,
    p_phone: phone,
  });

  if (error) {
    console.error('auth-invite-gate rpc failed', error.message);
    return new Response(
      JSON.stringify({ error: { message: 'Invite check failed' } }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  }

  if (!allowed) {
    // Auth Hook rejection shape (Supabase Before User Created)
    return new Response(
      JSON.stringify({
        error: {
          http_code: 403,
          message: 'INVITE_ONLY: this identity is not on the beta allowlist',
        },
      }),
      { status: 403, headers: { 'Content-Type': 'application/json' } },
    );
  }

  // Allow user creation — return empty decision / continue
  return new Response(JSON.stringify({}), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
});
