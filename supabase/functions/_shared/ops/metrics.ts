/**
 * Fixed metrics tools + WhatsApp/Telegram-friendly formatters.
 */

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

export type OpsSummary = {
  from: string;
  to: string;
  new_users: number;
  active_users_1d: number;
  vehicles_added: number;
  protects_ok: number;
  protects_fail: number;
  negative_rc_hits: number;
  credits_consumed: number;
  credits_granted: number;
  credits_balance_sum: number;
  orders_count: number;
  gmv_paise: number;
  surepass_calls: number;
  deepvue_calls: number;
  mock_calls: number;
  provider_errors: number;
};

function istToday(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

export function resolveDateRange(
  text: string,
): { from: string; to: string; label: string } {
  const today = istToday();
  const lower = text.toLowerCase();

  if (/\byesterday\b/.test(lower)) {
    const y = addDaysIso(today, -1);
    return { from: y, to: y, label: y };
  }
  if (/\bmonth\b|\bmonthly\b/.test(lower) && !/\bmonths\b/.test(lower)) {
    const from = `${today.slice(0, 8)}01`;
    return { from, to: today, label: `${from} → ${today}` };
  }
  if (/\bweek\b|\b7\s*d/.test(lower)) {
    const from = addDaysIso(today, -6);
    return { from, to: today, label: `${from} → ${today}` };
  }
  // default: today
  return { from: today, to: today, label: today };
}

function inrFromPaise(paise: number): string {
  const rupees = (Number(paise) || 0) / 100;
  return `₹${rupees.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
}

export function formatSummaryCard(
  summary: OpsSummary,
  title?: string,
): string {
  const head = title ?? `VahanKavach — ${summary.from}${
    summary.from === summary.to ? '' : ` → ${summary.to}`
  } (IST)`;
  return [
    head,
    `• Logins: ${summary.active_users_1d} · New users: ${summary.new_users}`,
    `• Vehicles added: ${summary.vehicles_added}`,
    `• Protects: ${summary.protects_ok} ok / ${summary.protects_fail} fail`,
    `• Credits burned: ${summary.credits_consumed} · granted: ${summary.credits_granted} · wallet sum: ${summary.credits_balance_sum}`,
    `• Surepass: ${summary.surepass_calls} · Deepvue: ${summary.deepvue_calls} · Mock: ${summary.mock_calls}`,
    `• Orders: ${summary.orders_count} · GMV: ${inrFromPaise(summary.gmv_paise)}`,
  ].join('\n');
}

export async function fetchOpsSummary(
  admin: SupabaseClient,
  from: string,
  to: string,
): Promise<OpsSummary> {
  const { data, error } = await admin.rpc('ops_summary', {
    p_from: from,
    p_to: to,
  });
  if (error) throw new Error(error.message);
  return data as OpsSummary;
}

export async function fetchOpsLogins(
  admin: SupabaseClient,
  from: string,
  to: string,
): Promise<unknown> {
  const { data, error } = await admin.rpc('ops_logins_daily', {
    p_from: from,
    p_to: to,
  });
  if (error) throw new Error(error.message);
  return data;
}

export async function fetchOpsCredits(
  admin: SupabaseClient,
): Promise<Record<string, unknown>> {
  const { data, error } = await admin.rpc('ops_credits_snapshot');
  if (error) throw new Error(error.message);
  return (data ?? {}) as Record<string, unknown>;
}

export async function fetchOpsProviderUsage(
  admin: SupabaseClient,
  from: string,
  to: string,
): Promise<Record<string, unknown>> {
  const { data, error } = await admin.rpc('ops_provider_usage', {
    p_from: from,
    p_to: to,
  });
  if (error) throw new Error(error.message);
  return (data ?? {}) as Record<string, unknown>;
}

export async function fetchOpsMonthly(
  admin: SupabaseClient,
  months = 3,
): Promise<unknown> {
  const { data, error } = await admin.rpc('ops_monthly_matrix', {
    p_months: months,
  });
  if (error) throw new Error(error.message);
  return data;
}

export async function fetchOpsProviderBalances(
  admin: SupabaseClient,
): Promise<unknown> {
  const { data, error } = await admin.rpc('ops_provider_balances');
  if (error) throw new Error(error.message);
  return data;
}

export function formatCredits(snapshot: Record<string, unknown>): string {
  return [
    'VahanKavach — scan credits',
    `• Users with credits: ${snapshot.users_with_credits ?? 0}`,
    `• Wallet sum: ${snapshot.credits_balance_sum ?? 0}`,
    `• Consumed (7d): ${snapshot.consumed_7d ?? 0}`,
    `• Granted (7d): ${snapshot.granted_7d ?? 0}`,
  ].join('\n');
}

export function formatProviderUsage(
  usage: Record<string, unknown>,
): string {
  return [
    `VahanKavach — providers (${usage.from ?? '?'} → ${usage.to ?? '?'})`,
    `• Surepass calls: ${usage.surepass_calls ?? 0}`,
    `• Deepvue calls: ${usage.deepvue_calls ?? 0}`,
    `• Mock calls: ${usage.mock_calls ?? 0}`,
    `• Provider errors: ${usage.provider_errors ?? 0}`,
    `• Protects: ${usage.protects_ok ?? 0} ok / ${usage.protects_fail ?? 0} fail`,
  ].join('\n');
}

export function formatBalances(balances: unknown): string {
  if (!Array.isArray(balances) || balances.length === 0) {
    return [
      'VahanKavach — provider balances',
      '• No balances recorded yet.',
      '• Upsert into ops_provider_balances (surepass / deepvue).',
    ].join('\n');
  }
  const lines = ['VahanKavach — provider balances'];
  for (const row of balances as Array<Record<string, unknown>>) {
    lines.push(
      `• ${row.provider}: ${row.balance_units ?? '—'} ${row.currency ?? ''}`.trim(),
    );
  }
  return lines.join('\n');
}

export function formatMonthly(matrix: unknown): string {
  if (!Array.isArray(matrix) || matrix.length === 0) {
    return 'VahanKavach — monthly matrix\n• No rollup rows yet. Metrics appear after Protect/payment traffic + rollup.';
  }
  const lines = ['VahanKavach — monthly matrix'];
  for (const row of matrix as Array<Record<string, unknown>>) {
    lines.push(
      `• ${row.month}: users ${row.new_users}/${row.active_users} · protects ${row.protects_ok}/${row.protects_fail} · GMV ${inrFromPaise(Number(row.gmv_paise) || 0)}`,
    );
  }
  return lines.join('\n');
}

export function formatLogins(rows: unknown): string {
  if (!Array.isArray(rows) || rows.length === 0) {
    return 'VahanKavach — daily logins\n• No data in range.';
  }
  const lines = ['VahanKavach — daily logins (IST)'];
  for (const row of rows as Array<Record<string, unknown>>) {
    lines.push(
      `• ${row.day}: ${row.active_users_1d ?? 0} logins · ${row.new_users ?? 0} new`,
    );
  }
  return lines.join('\n');
}

export async function buildDigestReport(admin: SupabaseClient): Promise<{
  text: string;
  alertLowBalance: boolean;
  alertHighErrors: boolean;
}> {
  const today = istToday();
  const yesterday = addDaysIso(today, -1);
  const ySummary = await fetchOpsSummary(admin, yesterday, yesterday);
  const credits = await fetchOpsCredits(admin);
  const balances = await fetchOpsProviderBalances(admin);

  const failRate =
    ySummary.protects_ok + ySummary.protects_fail > 0
      ? ySummary.protects_fail /
        (ySummary.protects_ok + ySummary.protects_fail)
      : 0;
  const alertHighErrors =
    ySummary.protects_fail >= 5 || failRate >= 0.35;

  let alertLowBalance = false;
  const threshold = Number(Deno.env.get('OPS_PROVIDER_BALANCE_ALERT') ?? '1000');
  if (Array.isArray(balances)) {
    for (const row of balances as Array<Record<string, unknown>>) {
      const bal = Number(row.balance_units);
      if (Number.isFinite(bal) && bal < threshold) {
        alertLowBalance = true;
        break;
      }
    }
  }

  const alerts: string[] = [];
  if (alertHighErrors) {
    alerts.push(
      `⚠ Protect error spike yesterday (${ySummary.protects_fail} fails).`,
    );
  }
  if (alertLowBalance) {
    alerts.push(`⚠ Provider balance below ${threshold}.`);
  }

  const text = [
    formatSummaryCard(ySummary, `VahanKavach digest — ${yesterday} (IST)`),
    '',
    formatCredits(credits),
    '',
    formatBalances(balances),
    ...(alerts.length ? ['', ...alerts] : []),
  ].join('\n');

  return { text, alertLowBalance, alertHighErrors };
}
