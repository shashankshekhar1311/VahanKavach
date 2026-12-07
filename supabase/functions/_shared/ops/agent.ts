/**
 * Founder ops agent — slash shortcuts + optional LLM tool router.
 */

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

import {
  buildDigestReport,
  fetchOpsCredits,
  fetchOpsLogins,
  fetchOpsMonthly,
  fetchOpsProviderBalances,
  fetchOpsProviderUsage,
  fetchOpsSummary,
  formatBalances,
  formatCredits,
  formatLogins,
  formatMonthly,
  formatProviderUsage,
  formatSummaryCard,
  resolveDateRange,
} from './metrics.ts';

const HELP_TEXT = [
  'VahanKavach ops (founder)',
  '• /ops or ops today — today summary',
  '• /ops week | yesterday | month',
  '• /credits — scan credit wallets',
  '• /providers — upstream call counts',
  '• /balances — Surepass/Deepvue balances',
  '• /month — monthly matrix',
  '• /logins — daily login series',
  'Or ask in plain English.',
].join('\n');

type ToolName =
  | 'ops_summary'
  | 'ops_logins_daily'
  | 'ops_credits_snapshot'
  | 'ops_provider_usage'
  | 'ops_monthly_matrix'
  | 'ops_provider_balances';

async function runTool(
  admin: SupabaseClient,
  name: ToolName,
  args: Record<string, unknown>,
): Promise<unknown> {
  const range = resolveDateRange(String(args.range ?? args.period ?? 'today'));
  switch (name) {
    case 'ops_summary':
      return fetchOpsSummary(
        admin,
        String(args.from ?? range.from),
        String(args.to ?? range.to),
      );
    case 'ops_logins_daily':
      return fetchOpsLogins(
        admin,
        String(args.from ?? range.from),
        String(args.to ?? range.to),
      );
    case 'ops_credits_snapshot':
      return fetchOpsCredits(admin);
    case 'ops_provider_usage':
      return fetchOpsProviderUsage(
        admin,
        String(args.from ?? range.from),
        String(args.to ?? range.to),
      );
    case 'ops_monthly_matrix':
      return fetchOpsMonthly(admin, Number(args.months ?? 3));
    case 'ops_provider_balances':
      return fetchOpsProviderBalances(admin);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function formatToolResult(name: ToolName, data: unknown): string {
  switch (name) {
    case 'ops_summary':
      return formatSummaryCard(data as Parameters<typeof formatSummaryCard>[0]);
    case 'ops_logins_daily':
      return formatLogins(data);
    case 'ops_credits_snapshot':
      return formatCredits((data ?? {}) as Record<string, unknown>);
    case 'ops_provider_usage':
      return formatProviderUsage((data ?? {}) as Record<string, unknown>);
    case 'ops_monthly_matrix':
      return formatMonthly(data);
    case 'ops_provider_balances':
      return formatBalances(data);
    default:
      return JSON.stringify(data);
  }
}

/** Deterministic slash / keyword path (works without LLM). */
export async function handleOpsSlash(
  admin: SupabaseClient,
  rawText: string,
): Promise<string | null> {
  const text = rawText.trim();
  const lower = text.toLowerCase();
  const cmd = lower.replace(/^\/+/, '').trim();

  if (
    cmd === 'help' ||
    cmd === 'ops help' ||
    lower === 'help' ||
    lower === '?'
  ) {
    return HELP_TEXT;
  }

  if (
    cmd === 'ops' ||
    cmd.startsWith('ops ') ||
    cmd === 'today' ||
    lower === 'ops today' ||
    /^summary\b/.test(cmd)
  ) {
    const range = resolveDateRange(text);
    const summary = await fetchOpsSummary(admin, range.from, range.to);
    return formatSummaryCard(summary);
  }

  if (cmd === 'credits' || cmd.startsWith('credits ') || /\bcredit/.test(lower)) {
    return formatCredits(await fetchOpsCredits(admin));
  }

  if (
    cmd === 'providers' ||
    cmd.startsWith('providers ') ||
    cmd === 'provider'
  ) {
    const range = resolveDateRange(text);
    return formatProviderUsage(
      await fetchOpsProviderUsage(admin, range.from, range.to),
    );
  }

  if (cmd === 'balances' || cmd === 'balance' || /\bbalance/.test(lower)) {
    return formatBalances(await fetchOpsProviderBalances(admin));
  }

  if (cmd === 'month' || cmd === 'monthly' || cmd.startsWith('month ')) {
    const monthsMatch = cmd.match(/(\d+)/);
    const months = monthsMatch ? Number(monthsMatch[1]) : 3;
    return formatMonthly(await fetchOpsMonthly(admin, months));
  }

  if (cmd === 'logins' || cmd.startsWith('logins ') || /\blogins?\b/.test(lower)) {
    const range = resolveDateRange(text.includes('week') ? 'week' : text);
    return formatLogins(await fetchOpsLogins(admin, range.from, range.to));
  }

  if (cmd === 'digest') {
    const digest = await buildDigestReport(admin);
    return digest.text;
  }

  // Explicit slash unknown → help; free text falls through to LLM.
  if (text.startsWith('/')) {
    return HELP_TEXT;
  }

  return null;
}

async function handleOpsWithLlm(
  admin: SupabaseClient,
  text: string,
): Promise<string | null> {
  const apiKey = Deno.env.get('OPS_AGENT_LLM_API_KEY')?.trim();
  if (!apiKey) return null;

  // Fail closed: never default to a foreign LLM host — require explicit base URL.
  const configuredBase = Deno.env.get('OPS_AGENT_LLM_BASE_URL')?.trim();
  if (!configuredBase) {
    console.error(
      'OPS_AGENT_LLM_API_KEY set but OPS_AGENT_LLM_BASE_URL missing — refusing LLM egress',
    );
    return null;
  }
  const baseUrl = configuredBase.replace(/\/+$/, '');
  const model =
    Deno.env.get('OPS_AGENT_LLM_MODEL')?.trim() || 'gpt-4o-mini';

  const tools = [
    {
      type: 'function',
      function: {
        name: 'ops_summary',
        description: 'Aggregate product metrics between two IST dates',
        parameters: {
          type: 'object',
          properties: {
            from: { type: 'string', description: 'YYYY-MM-DD' },
            to: { type: 'string', description: 'YYYY-MM-DD' },
            range: {
              type: 'string',
              description: 'today|yesterday|week|month shortcut',
            },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ops_logins_daily',
        description: 'Daily login / new-user series',
        parameters: {
          type: 'object',
          properties: {
            from: { type: 'string' },
            to: { type: 'string' },
            range: { type: 'string' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ops_credits_snapshot',
        description: 'Scan credit wallet balances and 7d burn/grant',
        parameters: { type: 'object', properties: {} },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ops_provider_usage',
        description: 'Surepass/Deepvue/Mock call counts',
        parameters: {
          type: 'object',
          properties: {
            from: { type: 'string' },
            to: { type: 'string' },
            range: { type: 'string' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ops_monthly_matrix',
        description: 'Monthly growth / protect / GMV matrix',
        parameters: {
          type: 'object',
          properties: {
            months: { type: 'integer', minimum: 1, maximum: 24 },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ops_provider_balances',
        description: 'Upstream provider wallet balances',
        parameters: { type: 'object', properties: {} },
      },
    },
  ];

  const messages: Array<Record<string, unknown>> = [
    {
      role: 'system',
      content:
        'You are the VahanKavach founder ops assistant. Use tools for numbers. ' +
        'Reply in short plain text bullets suitable for WhatsApp/Telegram. ' +
        'Use Asia/Kolkata dates. Never invent metrics. No PII dumps.',
    },
    { role: 'user', content: text },
  ];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);

  try {
    for (let round = 0; round < 3; round++) {
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages,
          tools,
          tool_choice: 'auto',
          temperature: 0.2,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        console.error('ops LLM HTTP', res.status, body.slice(0, 200));
        return null;
      }

      const json = (await res.json()) as {
        choices?: Array<{
          message?: {
            role?: string;
            content?: string | null;
            tool_calls?: Array<{
              id: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
        }>;
      };

      const msg = json.choices?.[0]?.message;
      if (!msg) return null;

      const toolCalls = msg.tool_calls ?? [];
      if (toolCalls.length === 0) {
        const content = (msg.content ?? '').trim();
        return content || null;
      }

      messages.push({
        role: 'assistant',
        content: msg.content ?? null,
        tool_calls: toolCalls,
      });

      const chunks: string[] = [];
      for (const call of toolCalls) {
        const name = (call.function?.name ?? '') as ToolName;
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call.function?.arguments || '{}') as Record<
            string,
            unknown
          >;
        } catch {
          args = {};
        }
        try {
          const data = await runTool(admin, name, args);
          chunks.push(formatToolResult(name, data));
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: JSON.stringify(data),
          });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: JSON.stringify({ error: errMsg }),
          });
        }
      }

      // Prefer formatted tool cards over a second LLM pass when we already have numbers.
      if (chunks.length > 0) {
        return chunks.join('\n\n');
      }
    }
  } catch (err) {
    console.error(
      'ops LLM failed',
      err instanceof Error ? err.message : String(err),
    );
    return null;
  } finally {
    clearTimeout(timer);
  }

  return null;
}

/**
 * Answer a founder ops question. Slash path first; LLM optional; then today summary.
 */
export async function handleOpsQuery(
  admin: SupabaseClient,
  rawText: string,
): Promise<string> {
  const text = rawText.trim();
  if (!text) return HELP_TEXT;

  try {
    const slash = await handleOpsSlash(admin, text);
    if (slash !== null) return slash;

    const llm = await handleOpsWithLlm(admin, text);
    if (llm) return llm;

    // NL without LLM → best-effort summary for the inferred range.
    const range = resolveDateRange(text);
    const summary = await fetchOpsSummary(admin, range.from, range.to);
    return `${formatSummaryCard(summary)}\n\n(Tip: set OPS_AGENT_LLM_API_KEY for richer NL. /help for commands.)`;
  } catch (err) {
    console.error(
      'handleOpsQuery failed',
      err instanceof Error ? err.message : String(err),
    );
    return 'Ops agent hit an error loading metrics. Try /ops again in a minute.';
  }
}

export { HELP_TEXT, buildDigestReport };
