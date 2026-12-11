/**
 * PII-safe structured logger for Edge Functions (DPDP §8 / CERT-In).
 * Prefer safeLog / safeError over raw console.* for any user or vehicle data.
 */

const SENSITIVE_KEY =
  /^(chassis_number|chassisnumber|chassis_last_5|chassislast5|chassissubmitted|engine_number|enginenumber|engine_last_5|owner_name|ownername|father_name|fathername|permanent_address|permanentaddress|present_address|presentaddress|mobile_number|mobilenumber|phone|phone_number|phonenumber|email|authorization|x-api-key|xapikey|api_key|apikey|token|secret|password|otp|reg_number|regnumber|razorpay_signature|providersignature)$/i;

function scrubString(value: string): string {
  return value
    .replace(/(Bearer\s+)[^\s'"]+/gi, '$1[REDACTED]')
    .replace(
      /(Authorization["']?\s*[:=]\s*["']?)[^"',}\s]+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /(api[_-]?key|x-api-key|token|secret|password)(["']?\s*[:=]\s*["']?)[^"',}\s]+/gi,
      '$1$2[REDACTED]',
    )
    .replace(
      /\b[A-Z]{2}[ -]?[0-9]{1,2}[ -]?[A-Z]{0,3}[ -]?[0-9]{4}\b/gi,
      '[PLATE]',
    )
    .replace(/\b[0-9]{2}BH[0-9]{4}[A-Z]{1,2}\b/gi, '[PLATE]')
    .replace(/\+?91[6-9]\d{9}\b/g, '[PHONE]')
    .replace(/\b[6-9]\d{9}\b/g, '[PHONE]')
    .replace(
      /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi,
      '[EMAIL]',
    );
}

/** Deep-redact objects/strings before logging. */
export function redactForLog(value: unknown): unknown {
  if (typeof value === 'string') return scrubString(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value == null) {
    return value;
  }
  if (Array.isArray(value)) return value.map(redactForLog);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const norm = k.toLowerCase().replace(/[^a-z0-9_]/g, '');
      if (
        SENSITIVE_KEY.test(norm) ||
        /chassis|engine|owner|father|address|mobile|phone|email|authorization|apikey|xapikey|secret|password|otp|token|signature/i
          .test(k)
      ) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactForLog(v);
      }
    }
    return out;
  }
  return String(value);
}

export function safeLog(message: string, meta?: unknown): void {
  if (meta === undefined) {
    console.log(scrubString(message));
    return;
  }
  console.log(scrubString(message), redactForLog(meta));
}

export function safeError(message: string, meta?: unknown): void {
  if (meta === undefined) {
    console.error(scrubString(message));
    return;
  }
  console.error(scrubString(message), redactForLog(meta));
}

export function safeWarn(message: string, meta?: unknown): void {
  if (meta === undefined) {
    console.warn(scrubString(message));
    return;
  }
  console.warn(scrubString(message), redactForLog(meta));
}
