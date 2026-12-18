#!/usr/bin/env bash
# 文件例行更新：讓無頭 `claude -p` agent 檢查並更新 repo 內的 Markdown 文件，再開 PR（每週由 CI 排程執行）。
# canonical 在 th-beacon，各目標 repo 於 workflow 執行時 checkout th-beacon 的釘選 commit 使用，不複製。
# 設計見 docs/superpowers/specs/2026-12-18-docs-refresh-design.md §5.3。獨立腳本，不 source ai-fix。
# 用法：在目標 repo 根目錄執行 `docs-refresh.sh <incremental|full>`
#   incremental：只看增量視窗（DOCS_REFRESH_WINDOW_DAYS）內有變動的部分；視窗內沒有 commit 則跳過。
#   full：完整稽核，不看視窗。
#
# 必要 env：BASE_BRANCH（PR base，HEAD 必須在其上）、RUN_URL、GH_TOKEN（只給 gh／git 用，不傳給 agent）；
#   除非 DOCS_REFRESH_LOCAL_AUTH=1，另需 ANTHROPIC_FEDERATION_RULE_ID／ANTHROPIC_ORGANIZATION_ID／ANTHROPIC_SERVICE_ACCOUNT_ID
#   與 runner 的 ACTIONS_ID_TOKEN_REQUEST_URL／ACTIONS_ID_TOKEN_REQUEST_TOKEN（workflow 需 id-token: write）。
# 選填 env：DOCS_REFRESH_REVIEWER、DOCS_REFRESH_EXCLUDE（空白分隔 glob，追加禁改清單）、DOCS_REFRESH_MODEL（claude-sonnet-5-5）、
#   DOCS_REFRESH_MAX_BUDGET_USD（5）、DOCS_REFRESH_MAX_TURNS（80）、DOCS_REFRESH_AGENT_TIMEOUT_SEC（1500）、
#   DOCS_REFRESH_WINDOW_DAYS（8）、DOCS_REFRESH_MAX_FILES（40）、DOCS_REFRESH_MAX_LINES（1500）、DOCS_REFRESH_MAX_REMOVALS（80）、
#   DOCS_REFRESH_ARCHIVE_DIRS（空白分隔的封存目錄前綴，預設 docs/archive/）、DOCS_REFRESH_DRY_RUN、
#   DOCS_REFRESH_APP_SLUG（commit 作者，預設 github-actions）、DOCS_REFRESH_APP_USER_ID（選填，組 noreply email）、
#   DOCS_REFRESH_LOCAL_AUTH（=1 不走 WIF，改用本機已登入的 claude 憑證，僅供本機驗收，CI 不設）。
#
# 結束狀態（stdout 結尾三行 STATUS=／COST_USD=／SUMMARY=）：pr_opened|no_change|skipped|failed（乾跑為 ready）。
# 一律 exit 0（參數或必要 env 錯誤為 exit 2）。
# 跳過（skipped，不呼叫模型）：分支 beacon/docs-refresh 已有 open PR、查詢 PR 失敗、incremental 視窗內無 commit。
# 絕不使用 ANTHROPIC_API_KEY；GH_TOKEN 不傳給 agent。
# 所有 git 指令一律走 g()（關掉 fsmonitor 與 hooks、隔絕全域設定）。相容 bash 3.2（macOS）與 bash 5。
set -uo pipefail

BRANCH="beacon/docs-refresh"

# ---------- 參數與 env 驗證（錯誤一律 exit 2）----------
if [ "$#" -ne 1 ]; then
  echo "usage: docs-refresh.sh <incremental|full>" >&2
  exit 2
fi
MODE="$1"
case "$MODE" in
  incremental|full) ;;
  *) echo "docs-refresh: invalid mode '$MODE' (expected incremental or full)" >&2; exit 2 ;;
esac

LOCAL_AUTH="${DOCS_REFRESH_LOCAL_AUTH:-}"
[ "$LOCAL_AUTH" = "1" ] || LOCAL_AUTH=""
REQUIRED="BASE_BRANCH RUN_URL GH_TOKEN"
if [ -z "$LOCAL_AUTH" ]; then
  REQUIRED="$REQUIRED ANTHROPIC_FEDERATION_RULE_ID ANTHROPIC_ORGANIZATION_ID ANTHROPIC_SERVICE_ACCOUNT_ID ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN"
fi
for v in $REQUIRED; do
  if [ -z "${!v:-}" ]; then echo "docs-refresh: missing required env $v" >&2; exit 2; fi
done
for tool in claude gh git jq perl curl awk find sort comm cmp; do
  command -v "$tool" >/dev/null 2>&1 || { echo "docs-refresh: missing tool $tool" >&2; exit 2; }
done

# 非負整數，其餘退回預設
num_or() { case "$1" in ''|*[!0-9]*) echo "$2" ;; *) echo "$1" ;; esac; }
# 正整數（>0，至多 9 位）；其餘一律退回預設，避免 0 造成立刻逾時
pos_or() { case "$1" in ''|*[!0-9]*) echo "$2" ;; *) if [ "${#1}" -le 9 ] && [ "$((10#$1))" -gt 0 ]; then echo "$((10#$1))"; else echo "$2"; fi ;; esac; }
MODEL="${DOCS_REFRESH_MODEL:-claude-sonnet-5-5}"
case "${DOCS_REFRESH_MAX_BUDGET_USD:-}" in
  ''|*[!0-9.]*|*.*.*) MAX_BUDGET=5 ;;
  *) MAX_BUDGET="$DOCS_REFRESH_MAX_BUDGET_USD" ;;
esac
MAX_TURNS="$(pos_or "${DOCS_REFRESH_MAX_TURNS:-}" 80)"
AGENT_TIMEOUT="$(pos_or "${DOCS_REFRESH_AGENT_TIMEOUT_SEC:-}" 1500)"
WINDOW_DAYS="$(pos_or "${DOCS_REFRESH_WINDOW_DAYS:-}" 8)"
MAX_FILES="$(pos_or "${DOCS_REFRESH_MAX_FILES:-}" 40)"
MAX_LINES="$(pos_or "${DOCS_REFRESH_MAX_LINES:-}" 1500)"
MAX_REMOVALS="$(pos_or "${DOCS_REFRESH_MAX_REMOVALS:-}" 80)"
ARCHIVE_DIRS="${DOCS_REFRESH_ARCHIVE_DIRS:-docs/archive/}"
APP_SLUG="${DOCS_REFRESH_APP_SLUG:-github-actions}"
APP_USER_ID="${DOCS_REFRESH_APP_USER_ID:-}"
DRY_RUN="${DOCS_REFRESH_DRY_RUN:-}"

STATUS=""
SUMMARY=""
COST_USD=""

# agent 或外部輸入控制的字串輸出前先中和：換行改空白（不能偽造 STATUS= 行），:: 拆開（不能構成 workflow command）
san() { printf '%s' "$1" | perl -0777 -pe 's/[\r\n]+/ /g; 1 while s/::/: :/'; }

# 終態：印結果並結束（一律 exit 0）
terminal() { # $1=STATUS $2=SUMMARY
  STATUS="$1"
  SUMMARY="$2"
  echo "docs-refresh: $(san "$SUMMARY")"
  echo "STATUS=$STATUS"
  echo "COST_USD=$(san "$COST_USD")"
  echo "SUMMARY=$(san "$SUMMARY")"
  exit 0
}

# 本腳本所有 git 呼叫都走這裡：關掉 fsmonitor 與 hooks，並隔絕全域／系統設定
# （全域設定可能含 filter／textconv／fsmonitor 等會執行外部指令的項目）。不要放寬這個 g()。
g() {
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    git -c core.fsmonitor=false -c core.hooksPath=/dev/null "$@"
}
# 只給 push 用：先清空 helper 清單，再只對 GitHub 主機掛一個從環境變數 GH_TOKEN 取權杖的 helper。
# 單引號內的 ${GH_TOKEN} 由 git 啟動的 sh 在 helper 執行時才展開：權杖不進 argv、不寫入任何檔案。
GIT_SERVER="${GITHUB_SERVER_URL:-https://github.com}"
printf '%s' "$GIT_SERVER" | grep -Eq '^https://[A-Za-z0-9.-]+(:[0-9]+)?$' || GIT_SERVER="https://github.com"
g_push() {
  GIT_TERMINAL_PROMPT=0 g -c credential.helper= -c "http.${GIT_SERVER}/.extraheader=" \
    -c "credential.${GIT_SERVER}.helper=!f() { echo username=x-access-token; echo \"password=\${GH_TOKEN}\"; }; f" "$@"
}

# ---------- 前置檢查（不動任何檔案）----------
DIRTY="$(g status --porcelain 2>/dev/null)" || terminal failed "not a git repository"
[ -z "$DIRTY" ] || terminal failed "working tree not clean before agent run"
[ -z "$(g rev-parse --show-prefix 2>/dev/null)" ] || terminal failed "must run at repository root"
# .git 必須是真實目錄（非符號連結、非 gitfile／worktree），且就是 $PWD/.git；否則快照與還原的對象不可信
GITDIR="$(g rev-parse --absolute-git-dir 2>/dev/null)" || terminal failed "cannot locate git dir"
if [ ! -d .git ] || [ -L .git ] || [ "$GITDIR" != "$(pwd -P)/.git" ]; then
  terminal failed ".git is not a plain directory at repository root"
fi
CUR_BRANCH="$(g symbolic-ref --short -q HEAD 2>/dev/null)" || CUR_BRANCH=""
[ "$CUR_BRANCH" = "$BASE_BRANCH" ] || terminal failed "HEAD is not on $BASE_BRANCH"

# ---------- 去重 ----------
# 分支已有 open PR → 跳過（不呼叫模型）。查詢失敗或輸出無法解析時無從得知是否已有 PR，同樣跳過。
OPEN_PRS="$(gh pr list ${GITHUB_REPOSITORY:+--repo "$GITHUB_REPOSITORY"} --head "$BRANCH" --state open --json number 2>/dev/null)" \
  || terminal skipped "cannot list open PRs for $BRANCH"
OPEN_N="$(printf '%s' "$OPEN_PRS" | jq -r 'if type == "array" then length else error("not an array") end' 2>/dev/null)" || OPEN_N=""
case "$OPEN_N" in
  0) ;;
  ''|*[!0-9]*) terminal skipped "cannot parse open PR list for $BRANCH" ;;
  *) terminal skipped "open PR already exists for $BRANCH" ;;
esac

# ---------- 增量跳過 ----------
if [ "$MODE" = "incremental" ]; then
  RECENT="$(g log -1 --since="${WINDOW_DAYS} days ago" --format=%H 2>/dev/null)" || RECENT=""
  [ -n "$RECENT" ] || terminal skipped "no commits in the last ${WINDOW_DAYS} days"
fi

# ---------- agent 呼叫（Task 2 起實作）----------
terminal failed "not implemented"
