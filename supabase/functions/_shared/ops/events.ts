/**
 * Fire-and-forget ops event writer for founder metrics.
 */

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { redactAuditPayload } from '../security.ts';

export type OpsEventType =
  | 'protect_ok'
  | 'protect_fail'
  | 'credit_consumed'
  | 'credits_granted'
  | 'order_paid';

export async function recordOpsEvent(
  admin: SupabaseClient,
  input: {
    eventType: OpsEventType;
    userId?: string | null;
    provider?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  try {
    const { error } = await admin.from('ops_events').insert({
      event_type: input.eventType,
      user_id: input.userId ?? null,
      provider: input.provider ?? null,
      metadata: redactAuditPayload(input.metadata ?? {}),
    });
    if (error) {
      console.error('ops_events insert failed', error.message);
    }
  } catch (err) {
    console.error(
      'ops_events insert threw',
      err instanceof Error ? err.message : String(err),
    );
  }
}
