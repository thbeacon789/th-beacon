#!/usr/bin/env bash
# th-beacon 錯誤事件回報（服務執行期錯誤）。CI 測試結果請改用 heartbeat-to-beacon.sh。
# 用法：BEACON_URL=https://th-beacon.vercel.app/api/ingest \
#       BEACON_SERVICE=my-service BEACON_SECRET=xxx \
#       ./report-to-beacon.sh "payment provider request failed" "https://logs.example/req/42" payment_error "本輪出現 3 次"
# 第 3 參數 errorType 省略時為 test_failure（相容舊用法）。message 要固定，變動值放 runUrl 或 summary。
# 第 4 參數 summary 選填，寫入 metadata.summary（Discord 通知顯示為「失敗摘要」）。
set -euo pipefail

BEACON_URL="${BEACON_URL:?BEACON_URL is required}"
BEACON_SERVICE="${BEACON_SERVICE:?BEACON_SERVICE is required}"
BEACON_SECRET="${BEACON_SECRET:?BEACON_SECRET is required}"
MESSAGE="${1:?usage: report-to-beacon.sh <message> [runUrl] [errorType] [summary]}"
RUN_URL="${2:-}"
ERROR_TYPE="${3:-test_failure}"
SUMMARY="${4:-}"

TS="$(date +%s)"
BODY="$(jq -cn --arg m "$MESSAGE" --arg u "$RUN_URL" --arg t "$ERROR_TYPE" --arg s "$SUMMARY" \
  '{message:$m, errorType:$t, level:"error", metadata:((if $u == "" then {} else {runUrl:$u} end) + (if $s == "" then {} else {summary:$s} end))}')"
# 金鑰經環境變數交給 perl，不放在命令列參數（命令列參數會被同一台機器的其他帳號用 ps 看到）。
SIG="$(printf '%s.%s' "$TS" "$BODY" | BEACON_SECRET="$BEACON_SECRET" perl -MDigest::SHA=hmac_sha256_hex -0777 -ne 'BEGIN{binmode STDIN} print hmac_sha256_hex($_, $ENV{BEACON_SECRET})')"

curl -sS --fail-with-body -X POST "$BEACON_URL" \
  -H "Content-Type: application/json" \
  -H "X-Beacon-Service: $BEACON_SERVICE" \
  -H "X-Beacon-Timestamp: $TS" \
  -H "X-Beacon-Signature: sha256=$SIG" \
  -d "$BODY"
