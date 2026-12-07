import { supabase } from "@/lib/supabase";

export async function recordSecurityEvent(input: {
  eventType: "AUTH_LOGIN" | "AUTH_FAIL" | "AGE_ATTEST";
  channel?: "email" | "phone" | "password" | "unknown";
  reason?: string;
}): Promise<void> {
  try {
    await supabase.functions.invoke("record-security-event", {
      body: {
        eventType: input.eventType,
        channel: input.channel ?? "unknown",
        reason: input.reason,
      },
    });
  } catch {
    /* never block UX on audit trail */
  }
}
