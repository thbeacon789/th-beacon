#!/usr/bin/env bash
# th-beacon 文件更新 PR 審核請求：PR 開出後呼叫，伺服器會在 Discord 告警頻道 tag 該服務的負責人。
# 回報失敗絕不能弄壞 job：除了參數個數錯誤（exit 2）之外，任何問題都只印一行說明並 exit 0。
# 用法：BEACON_URL=https://th-beacon.vercel.app/api/docs-pr \
#       BEACON_SERVICE=my-service BEACON_SECRET=xxx \
#       ./docs-pr-to-beacon.sh <prUrl> [runUrl]
# prUrl 須為 https://github.com/<owner>/<repo>/pull/<數字>（與 /api/docs-pr 的限制一致）。
set -uo pipefail

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "用法：docs-pr-to-beacon.sh <prUrl> [runUrl]" >&2
  exit 2
fi
PR_URL="$1"
RUN_URL="${2:-}"

skip() { echo "docs-pr：略過回報（$1）" >&2; exit 0; }

[ -n "${BEACON_URL:-}" ] || skip "缺 BEACON_URL"
[ -n "${BEACON_SERVICE:-}" ] || skip "缺 BEACON_SERVICE"
[ -n "${BEACON_SECRET:-}" ] || skip "缺 BEACON_SECRET"
[[ "$PR_URL" =~ ^https://github\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/pull/[0-9]+$ ]] || skip "prUrl 格式不合"

TS="$(date +%s)"
BODY="$(jq -cn --arg p "$PR_URL" --arg r "$RUN_URL" '{prUrl:$p} + (if $r == "" then {} else {runUrl:$r} end)')" || skip "無法組 payload"
# 金鑰走環境變數給 perl，不進 argv
SIG="$(printf '%s.%s' "$TS" "$BODY" | perl -MDigest::SHA=hmac_sha256_hex -0777 -ne 'BEGIN{binmode STDIN} print hmac_sha256_hex($_, $ENV{BEACON_SECRET})' 2>/dev/null)" || SIG=""
[ -n "$SIG" ] || skip "無法簽章"

# 只認 2xx：端點尚未部署時 proxy 會回 307（轉往登入頁），curl 不把 3xx 當失敗，須自行檢查狀態碼
CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 -X POST "$BEACON_URL" \
  -H "Content-Type: application/json" \
  -H "X-Beacon-Service: $BEACON_SERVICE" \
  -H "X-Beacon-Timestamp: $TS" \
  -H "X-Beacon-Signature: sha256=$SIG" \
  -d "$BODY" 2>/dev/null)" || CODE=""
case "$CODE" in
  2[0-9][0-9]) echo "docs-pr：已送出審核請求（HTTP $CODE）" >&2 ;;
  "") skip "送出失敗" ;;
  *) skip "伺服器回 HTTP $CODE" ;;
esac
exit 0
