import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

export async function isOpsAdminPhone(
  admin: SupabaseClient,
  phoneE164: string,
): Promise<boolean> {
  const { data, error } = await admin.rpc('ops_is_admin_phone', {
    p_phone: phoneE164,
  });
  if (error) {
    console.error('ops_is_admin_phone failed', error.message);
    return false;
  }
  return data === true;
}

export async function isOpsAdminTelegram(
  admin: SupabaseClient,
  chatId: string,
): Promise<boolean> {
  const { data, error } = await admin.rpc('ops_is_admin_telegram', {
    p_chat_id: String(chatId),
  });
  if (error) {
    console.error('ops_is_admin_telegram failed', error.message);
    return false;
  }
  return data === true;
}

export async function listOpsAdminTargets(admin: SupabaseClient): Promise<{
  phones: string[];
  telegramChatIds: string[];
}> {
  const { data, error } = await admin
    .from('ops_admin_allowlist')
    .select('phone_e164, telegram_chat_id')
    .eq('is_active', true);

  if (error) {
    console.error('ops_admin_allowlist list failed', error.message);
    return { phones: [], telegramChatIds: [] };
  }

  const phones: string[] = [];
  const telegramChatIds: string[] = [];
  for (const row of data ?? []) {
    if (row.phone_e164) phones.push(String(row.phone_e164));
    if (row.telegram_chat_id) telegramChatIds.push(String(row.telegram_chat_id));
  }
  return { phones, telegramChatIds };
}
