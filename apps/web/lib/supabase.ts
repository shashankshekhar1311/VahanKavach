import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/**
 * Prefer a custom India gateway / data-plane URL when configured
 * (e.g. https://api.vahankavach.sunrisesoftwares.com), else NEXT_PUBLIC_SUPABASE_URL.
 */
const supabaseUrl =
  process.env.NEXT_PUBLIC_DATA_PLANE_URL?.trim() ||
  process.env.NEXT_PUBLIC_API_GATEWAY_URL?.trim() ||
  process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error(
    "Missing NEXT_PUBLIC_SUPABASE_URL (or DATA_PLANE_URL / API_GATEWAY_URL) or NEXT_PUBLIC_SUPABASE_ANON_KEY. Copy apps/web/.env.example → .env.local.",
  );
}

/**
 * Browser Supabase client (singleton).
 * Persists the session in localStorage and refreshes tokens automatically.
 */
export const supabase: SupabaseClient = createClient(
  supabaseUrl,
  supabaseAnonKey,
  {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      storage:
        typeof window !== "undefined" ? window.localStorage : undefined,
    },
  },
);
