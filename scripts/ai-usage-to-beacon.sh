#!/usr/bin/env bash
# th-beacon AI 用量回報（只帶金額）。CI 在 if: always() 下呼叫；回報失敗絕不能弄壞 job，
# 因此除了參數個數錯誤（exit 2）之外，任何問題都只印一行說明並 exit 0。
# 用法：BEACON_URL=https://th-beacon.vercel.app/api/ai-usage \
#       BEACON_SERVICE=my-service BEACON_SECRET=xxx \
#       ./ai-usage-to-beacon.sh <source> <costUsd>
# source 例：ci_docs；costUsd 須為 0 <= x < 1000000 的數字（與 /api/ai-usage 的限制一致）。
set -uo pipefail

if [ "$#" -ne 2 ]; then
  echo "用法：ai-usage-to-beacon.sh <source> <costUsd>" >&2
  exit 2
fi
SOURCE="$1"
COST="$2"

skip() { echo "ai-usage：略過回報（$1）" >&2; exit 0; }

[ -n "${BEACON_URL:-}" ] || skip "缺 BEACON_URL"
[ -n "${BEACON_SERVICE:-}" ] || skip "缺 BEACON_SERVICE"
[ -n "${BEACON_SECRET:-}" ] || skip "缺 BEACON_SECRET"
[[ "$SOURCE" =~ ^[a-z_]+$ ]] || skip "source 格式不合"
[[ "$COST" =~ ^[0-9]+(\.[0-9]+)?$ ]] || skip "costUsd 不是非負數字"
awk -v v="$COST" 'BEGIN { exit (v + 0 < 1000000) ? 0 : 1 }' || skip "costUsd 超過上限"

TS="$(date +%s)"
BODY="$(jq -cn --arg s "$SOURCE" --arg c "$COST" '{source:$s, costUsd:($c|tonumber)}')" || skip "無法組 payload"
# 金鑰走環境變數給 perl，不進 argv
SIG="$(printf '%s.%s' "$TS" "$BODY" | perl -MDigest::SHA=hmac_sha256_hex -0777 -ne 'BEGIN{binmode STDIN} print hmac_sha256_hex($_, $ENV{BEACON_SECRET})' 2>/dev/null)" || SIG=""
[ -n "$SIG" ] || skip "無法簽章"

if ! curl -sS --fail-with-body --max-time 10 -X POST "$BEACON_URL" \
  -H "Content-Type: application/json" \
  -H "X-Beacon-Service: $BEACON_SERVICE" \
  -H "X-Beacon-Timestamp: $TS" \
  -H "X-Beacon-Signature: sha256=$SIG" \
  -d "$BODY" >/dev/null 2>&1; then
  skip "送出失敗"
fi
exit 0
