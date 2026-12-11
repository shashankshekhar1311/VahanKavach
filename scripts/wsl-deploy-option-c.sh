#!/usr/bin/env bash
set -euo pipefail
cd /mnt/e/VahanKavach
REF=ssvkwqunozxrruyizvol
export PATH="/root/bin:$PATH"

echo "=== db push ==="
supabase db push --linked --yes || echo "DB_PUSH_FAILED:$?"

for fn in sync-vehicle delete-account create-order create-billing-checkout telegram-webhook send-puc-alert; do
  echo "=== deploy ${fn} ==="
  supabase functions deploy "${fn}" --project-ref "${REF}" --yes
done

echo "=== done ==="
