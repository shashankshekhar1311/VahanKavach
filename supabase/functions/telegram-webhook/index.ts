/**
 * telegram-webhook — Telegram Bot API inbound handler
 *
 * Commands:
 *   /start <token>  — 1-click account linking via profiles.telegram_link_token
 *   /status         — fleet PUC + unpaid challan summary for the linked chat
 *
 * Secrets:
 *   TELEGRAM_BOT_TOKEN
 *   TELEGRAM_WEBHOOK_SECRET  — optional; when set, require X-Telegram-Bot-Api-Secret-Token
 *   APP_BASE_URL             — onboarding deep-link (optional)
 *
 * Auto-injected: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 *
 * Deploy note: verify_jwt = false (Telegram cannot send a Supabase JWT).
 *
 * ---------------------------------------------------------------------------
 * curl examples (local: http://127.0.0.1:54321)
 * ---------------------------------------------------------------------------
 *
 * curl -s -X POST 'http://127.0.0.1:54321/functions/v1/telegram-webhook' \
 *   -H 'Content-Type: application/json' \
 *   -d '{"message":{"message_id":1,"chat":{"id":12345,"type":"private"},"from":{"id":12345},"text":"/start abc123token"}}'
 */

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

import {
  escapeHtml,
  formatDateInIst,
  PUC_LEGAL_WARNING_PLAIN,
} from '../_shared/notifications/types.ts';
import {
  telegramSendText,
  TelegramProviderError,
} from '../_shared/notifications/telegram.provider.ts';
import { handleOpsQuery } from '../_shared/ops/agent.ts';
import { isOpsAdminTelegram } from '../_shared/ops/allowlist.ts';

/** Supabase Edge Runtime background-task API. */
declare const EdgeRuntime: {
  waitUntil(promise: Promise<unknown>): void;
};

interface TelegramChat {
  id: number | string;
  type?: string;
}

interface TelegramMessage {
  message_id: number;
  chat: TelegramChat;
  from?: { id: number | string; first_name?: string; username?: string };
  text?: string;
}

interface TelegramUpdate {
  update_id?: number;
  message?: TelegramMessage;
}

interface ProfileRow {
  id: string;
  full_name: string | null;
  phone_number: string | null;
  telegram_chat_id: string | null;
  telegram_username?: string | null;
  preferred_channel: string | null;
}

interface VehicleRow {
  id: string;
  reg_number: string;
  maker_model: string | null;
  puc_expiry_date: string | null;
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'GET') {
    return new Response('VahanKavach Telegram webhook OK', { status: 200 });
  }

  if (req.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  const expectedSecret = Deno.env.get('TELEGRAM_WEBHOOK_SECRET')?.trim();
  const envName = (Deno.env.get('ENVIRONMENT') ?? '').toLowerCase();
  const isHosted = envName === 'production' || envName === 'prod' || envName === 'staging';
  if (isHosted && !expectedSecret) {
    console.error('TELEGRAM_WEBHOOK_SECRET unset — refusing hosted webhook');
    return new Response('Webhook misconfigured', { status: 503 });
  }
  if (expectedSecret) {
    const provided = req.headers.get('X-Telegram-Bot-Api-Secret-Token')?.trim() ?? '';
    if (provided.length !== expectedSecret.length) {
      return new Response('Forbidden', { status: 403 });
    }
    let mismatch = 0;
    for (let i = 0; i < expectedSecret.length; i++) {
      mismatch |= expectedSecret.charCodeAt(i) ^ provided.charCodeAt(i);
    }
    if (mismatch !== 0) {
      console.warn('Rejected Telegram webhook: invalid secret token');
      return new Response('Forbidden', { status: 403 });
    }
  }

  let update: TelegramUpdate;
  try {
    update = (await req.json()) as TelegramUpdate;
  } catch {
    return new Response('Bad Request', { status: 400 });
  }

  // Acknowledge immediately; process in background when EdgeRuntime is available.
  const work = handleUpdate(update).catch((err) => {
    console.error('telegram-webhook background error', err);
  });

  if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime?.waitUntil) {
    EdgeRuntime.waitUntil(work);
  } else {
    await work;
  }

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
});

async function handleUpdate(update: TelegramUpdate): Promise<void> {
  const message = update.message;
  if (!message?.text || message.chat?.id === undefined) {
    return;
  }

  const chatId = String(message.chat.id);
  const text = message.text.trim();
  const supabase = createServiceClient();
  const telegramUsername = normalizeTelegramUsername(message.from?.username);

  // Founder ops agent — allowlisted Telegram chats get ops mode first.
  // Keep /start and /status available for linked customer accounts on the same bot.
  const isOpsAdmin = await isOpsAdminTelegram(supabase, chatId);
  if (isOpsAdmin) {
    const startMatchOps = text.match(/^\/start(?:@\w+)?(?:\s+(.+))?$/i);
    if (startMatchOps && (startMatchOps[1] ?? '').trim()) {
      // Still allow account linking via deep-link token when present.
      await handleStart(
        supabase,
        chatId,
        (startMatchOps[1] ?? '').trim(),
        message.from?.first_name,
        telegramUsername,
      );
      return;
    }
    if (text === '/status' || text.startsWith('/status ')) {
      await handleStatus(supabase, chatId);
      return;
    }
    try {
      const reply = await handleOpsQuery(supabase, text);
      await telegramSendText(
        chatId,
        reply
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;'),
      );
    } catch (err) {
      console.error('ops agent telegram failed', err);
      await telegramSendText(chatId, 'Ops agent error. Try /ops or /help.');
    }
    return;
  }

  // Deep-link payloads arrive as `/start <token>` or `/start@BotName <token>`.
  const startMatch = text.match(/^\/start(?:@\w+)?(?:\s+(.+))?$/i);
  if (startMatch) {
    const token = (startMatch[1] ?? '').trim();
    await handleStart(
      supabase,
      chatId,
      token,
      message.from?.first_name,
      telegramUsername,
    );
    return;
  }

  if (text === '/status' || text.startsWith('/status ')) {
    await handleStatus(supabase, chatId);
    return;
  }

  // Soft help for unknown commands / free text.
  if (text.startsWith('/')) {
    await telegramSendText(
      chatId,
      [
        '<b>VahanKavach</b> commands:',
        '',
        '/start &lt;token&gt; — link your account (use Connect Telegram in the app)',
        '/status — fleet PUC &amp; challan summary',
      ].join('\n'),
    );
  }
}

async function handleStart(
  supabase: SupabaseClient,
  chatId: string,
  token: string,
  firstName?: string,
  telegramUsername?: string | null,
): Promise<void> {
  if (!token) {
    const existing = await findProfileByChatId(supabase, chatId);
    if (existing) {
      // Refresh username if the chat is already linked.
      if (telegramUsername) {
        await supabase
          .from('profiles')
          .update({
            telegram_username: telegramUsername,
            updated_at: new Date().toISOString(),
          })
          .eq('id', existing.id);
      }
      await telegramSendText(
        chatId,
        [
          `✅ Already linked${existing.full_name ? `, <b>${escapeHtml(existing.full_name)}</b>` : ''}.`,
          '',
          'Send /status for your fleet compliance summary.',
        ].join('\n'),
      );
      return;
    }

    const base = (
      Deno.env.get('APP_BASE_URL')?.trim() ||
      'https://vahankavach.sunrisesoftwares.com'
    ).replace(/\/$/, '');
    await telegramSendText(
      chatId,
      [
        'Welcome to <b>VahanKavach</b> 🛡️',
        '',
        'Open the garage dashboard and tap <b>Connect Telegram</b> to get a one-click link,',
        'or send <code>/start &lt;your-token&gt;</code>.',
        '',
        `Dashboard: ${escapeHtml(base)}/dashboard`,
      ].join('\n'),
    );
    return;
  }

  // Map deep-link token → user via profiles.telegram_link_token (DB lookup, not JWT).
  const { data, error } = await supabase
    .from('profiles')
    .select(
      'id, full_name, phone_number, telegram_chat_id, telegram_username, preferred_channel',
    )
    .eq('telegram_link_token', token)
    .maybeSingle();

  if (error) {
    console.error('telegram link lookup failed', error);
    await telegramSendText(
      chatId,
      'Sorry — we could not verify that link right now. Please try again from the app.',
    );
    return;
  }

  const profile = data as ProfileRow | null;
  if (!profile) {
    await telegramSendText(
      chatId,
      '❌ That link token is invalid or already used. Generate a new one from Notification Preferences in the app.',
    );
    return;
  }

  // If this chat is already tied to another profile, refuse to steal it.
  const chatOwner = await findProfileByChatId(supabase, chatId);
  if (chatOwner && chatOwner.id !== profile.id) {
    await telegramSendText(
      chatId,
      'This Telegram account is already linked to another VahanKavach profile. Unlink it first from the other account.',
    );
    return;
  }

  const { error: updateError } = await supabase
    .from('profiles')
    .update({
      telegram_chat_id: chatId,
      telegram_username: telegramUsername ?? null,
      telegram_link_token: null,
      preferred_channel: 'TELEGRAM',
      updated_at: new Date().toISOString(),
    })
    .eq('id', profile.id);

  if (updateError) {
    console.error('telegram link update failed', updateError);
    await telegramSendText(
      chatId,
      'Linking failed due to a server error. Please try again shortly.',
    );
    return;
  }

  // Option C: ensure ALERTS_TELEGRAM is GRANTED after successful link
  // (UI grants before Connect; this is a belt-and-suspenders for deep-link only flows).
  try {
    const { grantPurposeForUser, PURPOSE_ALERTS_TELEGRAM } = await import(
      '../_shared/consent.ts'
    );
    await grantPurposeForUser(
      supabase,
      profile.id,
      PURPOSE_ALERTS_TELEGRAM,
      'TELEGRAM_LINK',
    );
  } catch (consentErr) {
    console.error(
      'telegram alerts consent grant failed',
      consentErr instanceof Error ? consentErr.message : consentErr,
    );
  }

  const name =
    profile.full_name?.trim() ||
    firstName?.trim() ||
    'there';

  const handleLine = telegramUsername
    ? `\nTelegram: @${escapeHtml(telegramUsername)}`
    : '';

  await telegramSendText(
    chatId,
    [
      `✅ Linked, <b>${escapeHtml(name)}</b>!${handleLine}`,
      '',
      'You will receive PUC &amp; compliance alerts here on Telegram.',
      'Send /status anytime for your fleet summary.',
    ].join('\n'),
  );
}

async function handleStatus(
  supabase: SupabaseClient,
  chatId: string,
): Promise<void> {
  const profile = await findProfileByChatId(supabase, chatId);
  if (!profile) {
    await telegramSendText(
      chatId,
      [
        'Your Telegram is not linked yet.',
        'Open the VahanKavach dashboard → Notification Preferences → Connect Telegram.',
      ].join('\n'),
    );
    return;
  }

  const { data: vehicles, error: vehicleError } = await supabase
    .from('vehicles')
    .select('id, reg_number, maker_model, puc_expiry_date')
    .eq('user_id', profile.id)
    .order('created_at', { ascending: true });

  if (vehicleError) {
    console.error('telegram status vehicles failed', vehicleError);
    await telegramSendText(chatId, 'Could not load your fleet right now. Try again shortly.');
    return;
  }

  const list = (vehicles ?? []) as VehicleRow[];
  if (list.length === 0) {
    const base = (
      Deno.env.get('APP_BASE_URL')?.trim() ||
      'https://vahankavach.sunrisesoftwares.com'
    ).replace(/\/$/, '');
    await telegramSendText(
      chatId,
      [
        `Hi <b>${escapeHtml(profile.full_name ?? 'there')}</b> — no vehicles linked yet.`,
        '',
        `Add one here: ${escapeHtml(base)}/dashboard`,
      ].join('\n'),
    );
    return;
  }

  const vehicleIds = list.map((v) => v.id);
  const { data: challanRows, error: challanError } = await supabase
    .from('challans')
    .select('vehicle_id, amount, status')
    .in('vehicle_id', vehicleIds)
    .eq('status', 'UNPAID');

  if (challanError) {
    console.error('telegram status challans failed', challanError);
  }

  const unpaidByVehicle = new Map<string, { count: number; total: number }>();
  for (const row of challanRows ?? []) {
    const r = row as { vehicle_id: string; amount: number | string };
    const prev = unpaidByVehicle.get(r.vehicle_id) ?? { count: 0, total: 0 };
    prev.count += 1;
    prev.total += Number(r.amount) || 0;
    unpaidByVehicle.set(r.vehicle_id, prev);
  }

  const lines: string[] = [
    `<b>Fleet status</b>${profile.full_name ? ` — ${escapeHtml(profile.full_name)}` : ''}`,
    '',
  ];
  let anyPucIssue = false;

  for (const v of list) {
    const puc = describePuc(v.puc_expiry_date);
    if (puc.issue) anyPucIssue = true;
    const model = v.maker_model ? ` (${escapeHtml(v.maker_model)})` : '';
    const unpaid = unpaidByVehicle.get(v.id);
    const challanLine = unpaid
      ? `🚨 ${unpaid.count} unpaid · ₹${formatAmount(unpaid.total)}`
      : '✅ No unpaid challans';

    lines.push(`${puc.indicator} <b>${escapeHtml(v.reg_number)}</b>${model}`);
    lines.push(`   PUC: ${escapeHtml(puc.label)}`);
    if (v.puc_expiry_date) {
      lines.push(`   Valid until: ${escapeHtml(formatDateInIst(v.puc_expiry_date))}`);
    }
    lines.push(`   ${challanLine}`);
    lines.push('');
  }

  if (anyPucIssue) {
    lines.push(`⚠️ ${escapeHtml(PUC_LEGAL_WARNING_PLAIN)}`);
  }

  try {
    await telegramSendText(chatId, lines.join('\n').slice(0, 4000));
  } catch (err) {
    if (err instanceof TelegramProviderError) {
      console.error('telegram /status send failed', err.status, err.details);
    }
    throw err;
  }
}

async function findProfileByChatId(
  supabase: SupabaseClient,
  chatId: string,
): Promise<ProfileRow | null> {
  const { data, error } = await supabase
    .from('profiles')
    .select('id, full_name, phone_number, telegram_chat_id, preferred_channel')
    .eq('telegram_chat_id', chatId)
    .maybeSingle();

  if (error) {
    console.error('findProfileByChatId failed', error);
    return null;
  }
  return (data as ProfileRow | null) ?? null;
}

function describePuc(pucExpiryDate: string | null): {
  indicator: string;
  label: string;
  issue: boolean;
} {
  if (!pucExpiryDate) {
    return { indicator: '⚪', label: 'Unknown', issue: true };
  }
  const end = new Date(`${pucExpiryDate}T23:59:59.999Z`).getTime();
  const days = Math.ceil((end - Date.now()) / (1000 * 60 * 60 * 24));
  if (days <= 0) {
    return { indicator: '🔴', label: 'Expired', issue: true };
  }
  if (days <= 7) {
    return {
      indicator: '🟠',
      label: `Expiring in ${days} day${days === 1 ? '' : 's'}`,
      issue: true,
    };
  }
  return {
    indicator: '🟢',
    label: `${days} days remaining`,
    issue: false,
  };
}

function formatAmount(amount: number): string {
  return amount.toLocaleString('en-IN', { maximumFractionDigits: 0 });
}

function normalizeTelegramUsername(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  const cleaned = String(raw).trim().replace(/^@+/, '');
  return cleaned.length > 0 ? cleaned : null;
}

function createServiceClient(): SupabaseClient {
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

  if (!supabaseUrl || !serviceKey) {
    throw new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing');
  }

  return createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
