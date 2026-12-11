/**
 * Zoho ZeptoMail — India data-center egress only.
 * Base URL is pinned; do not override to .com / foreign hosts.
 */

export const ZEPTOMAIL_INDIA_API_URL =
  'https://api.zeptomail.in/v1.1/email' as const;

export type ZeptoMailSendInput = {
  toEmail: string;
  toName?: string;
  subject: string;
  htmlBody: string;
  textBody?: string;
};

export class ZeptoMailConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZeptoMailConfigError';
  }
}

function resolveApiUrl(): string {
  const configured = Deno.env.get('ZEPTOMAIL_API_URL')?.trim();
  if (!configured) return ZEPTOMAIL_INDIA_API_URL;
  // Refuse foreign / non-India endpoints
  if (!configured.startsWith('https://api.zeptomail.in/')) {
    throw new ZeptoMailConfigError(
      'ZEPTOMAIL_API_URL must use https://api.zeptomail.in/ (India DC)',
    );
  }
  return configured;
}

/**
 * Send a transactional email via ZeptoMail India.
 * Requires ZEPTOMAIL_TOKEN (Zoho send mail token) + ZEPTOMAIL_FROM_ADDRESS.
 */
export async function sendZeptoMailIndia(
  input: ZeptoMailSendInput,
): Promise<{ messageId?: string }> {
  const token = Deno.env.get('ZEPTOMAIL_TOKEN')?.trim();
  const fromAddress = Deno.env.get('ZEPTOMAIL_FROM_ADDRESS')?.trim();
  const fromName =
    Deno.env.get('ZEPTOMAIL_FROM_NAME')?.trim() || 'VahanKavach';

  if (!token || !fromAddress) {
    throw new ZeptoMailConfigError(
      'ZEPTOMAIL_TOKEN and ZEPTOMAIL_FROM_ADDRESS are required',
    );
  }

  const url = resolveApiUrl();
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Zoho-enczapikey ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: { address: fromAddress, name: fromName },
      to: [
        {
          email_address: {
            address: input.toEmail,
            name: input.toName ?? undefined,
          },
        },
      ],
      subject: input.subject,
      htmlbody: input.htmlBody,
      textbody: input.textBody,
    }),
  });

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    throw new Error(
      `ZeptoMail India send failed HTTP ${res.status}: ${raw.slice(0, 200)}`,
    );
  }

  const json = (await res.json().catch(() => ({}))) as {
    data?: Array<{ message_id?: string }>;
  };
  return { messageId: json.data?.[0]?.message_id };
}
