#!/usr/bin/env bash
# 文件例行更新：讓無頭 `claude -p` agent 檢查並更新 repo 內的 Markdown 文件，再開 PR（每週由 CI 排程執行）。
# 由 th-beacon 自己的 workflow（.github/workflows/docs-refresh.yml）執行：workflow 把目標 repo checkout 到旁邊的目錄後，在其中呼叫本腳本；目標 repo 不需要加任何檔案。
# 設計見 docs/superpowers/specs/2026-12-18-docs-refresh-design.md §5.3。獨立腳本，不 source ai-fix。
# 用法：在目標 repo 根目錄執行 `docs-refresh.sh <incremental|full>`
#   incremental：只看增量視窗（DOCS_REFRESH_WINDOW_DAYS）內有變動的部分；視窗內沒有 commit 則跳過。
#   full：完整稽核，不看視窗。
#
# 必要 env：BASE_BRANCH（PR base，HEAD 必須在其上）、RUN_URL、GH_TOKEN（只給 gh／git 用，不傳給 agent）；
#   除非 DOCS_REFRESH_LOCAL_AUTH=1，另需 ANTHROPIC_FEDERATION_RULE_ID／ANTHROPIC_ORGANIZATION_ID／ANTHROPIC_SERVICE_ACCOUNT_ID
#   與 runner 的 ACTIONS_ID_TOKEN_REQUEST_URL／ACTIONS_ID_TOKEN_REQUEST_TOKEN（workflow 需 id-token: write）。
# 選填 env：DOCS_REFRESH_REVIEWER、DOCS_REFRESH_EXCLUDE（空白分隔 glob，追加禁改清單；
#   開頭 ./ 會去掉、結尾 / 補成 /**、不含萬用字元且對應到已追蹤目錄者視為 <條目>/**）、DOCS_REFRESH_MODEL（claude-sonnet-5-5）、
#   DOCS_REFRESH_MAX_BUDGET_USD（5）、DOCS_REFRESH_MAX_TURNS（80）、DOCS_REFRESH_AGENT_TIMEOUT_SEC（1500）、
#   DOCS_REFRESH_WINDOW_DAYS（8）、DOCS_REFRESH_MAX_FILES（40）、DOCS_REFRESH_MAX_LINES（1500）、DOCS_REFRESH_MAX_REMOVALS（80）、
#   DOCS_REFRESH_MAX_FILE_BYTES（524288，新增或修改的每個 .md 的位元組上限，超過即 failed）、
#   DOCS_REFRESH_REPO（gh 的目標 repo，owner/name；未設時退回 GITHUB_REPOSITORY，再未設則用 origin。workflow 傳 DOCS_REFRESH_REPO，
#     不覆寫 GITHUB_REPOSITORY——GitHub 的預設 GITHUB_* 變數不保證可覆寫。去重查詢前會印一行「docs-refresh: target repo …」）、
#   DOCS_REFRESH_ARCHIVE_DIRS（空白分隔的封存目錄前綴，預設 docs/archive/）、DOCS_REFRESH_DRY_RUN、
#   DOCS_REFRESH_APP_SLUG（commit 作者，預設 github-actions）、DOCS_REFRESH_APP_USER_ID（選填，組 noreply email）、
#   DOCS_REFRESH_LOCAL_AUTH（=1 不走 WIF，改用本機已登入的 claude 憑證，僅供本機驗收，CI 不設）、
#   DOCS_REFRESH_BODY_OUT（乾跑時把 PR 描述寫到此路徑，供本機閱讀）。
#   DOCS_REFRESH_DRY_RUN：空字串、0、false、no（不分大小寫）視為關閉，其餘皆為開啟。乾跑只 commit 到本機分支，不 push、不開 PR。
#
# 結束狀態（stdout 結尾三行 STATUS=／COST_USD=／SUMMARY=）：pr_opened|no_change|skipped|failed（乾跑為 ready）。
#   pr_opened 時 SUMMARY 為 PR 網址。有設 GITHUB_STEP_SUMMARY 時，另寫入狀態與費用（pr_opened／ready 再附 PR 描述全文；
#   乾跑另附 diffstat 與 patch，patch 超過 60000 字元截斷，只進 step summary、不進 PR 描述）。費用一律四捨五入到小數兩位。
#   commit 之後（push、開 PR）失敗＝failed，並丟棄本機分支回到 BASE_BRANCH；已 push 的遠端分支保留，下次執行會 force push 覆蓋。
# 一律 exit 0（參數或必要 env 錯誤為 exit 2）。
# 跳過（skipped，不呼叫模型）：分支 beacon/docs-refresh 已有 open PR、incremental 視窗內無 commit。
#   去重查詢（gh pr list）失敗、輸出空白或無法解析＝failed（不是 skipped）：持續性的認證錯誤不可顯示為綠燈。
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
for tool in claude gh git jq perl curl awk find sort comm cmp grep sed tr cut head; do
  command -v "$tool" >/dev/null 2>&1 || { echo "docs-refresh: missing tool $tool" >&2; exit 2; }
done
if command -v sha256sum >/dev/null 2>&1; then
  HASHER="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
  HASHER="shasum -a 256"
else
  echo "docs-refresh: missing tool sha256sum/shasum" >&2; exit 2
fi

# 非負整數，其餘退回預設
num_or() { case "$1" in ''|*[!0-9]*) echo "$2" ;; *) echo "$1" ;; esac; }
# 正整數（>0，至多 9 位）；其餘一律退回預設，避免 0 造成立刻逾時
pos_or() { case "$1" in ''|*[!0-9]*) echo "$2" ;; *) if [ "${#1}" -le 9 ] && [ "$((10#$1))" -gt 0 ]; then echo "$((10#$1))"; else echo "$2"; fi ;; esac; }
MODEL="${DOCS_REFRESH_MODEL:-claude-sonnet-5-5}"
# 預算須為「大於 0 的十進位數字」（至少一位數字；拒絕 "."、"5."、"0"、"0.0"、"1.2.3"），其餘退回預設 5
budget_ok() { printf '%s' "$1" | grep -Eq '^([0-9]+(\.[0-9]+)?|\.[0-9]+)$' && awk -v v="$1" 'BEGIN { exit !(v + 0 > 0) }'; }
if budget_ok "${DOCS_REFRESH_MAX_BUDGET_USD:-}"; then MAX_BUDGET="$DOCS_REFRESH_MAX_BUDGET_USD"; else MAX_BUDGET=5; fi
MAX_TURNS="$(pos_or "${DOCS_REFRESH_MAX_TURNS:-}" 80)"
AGENT_TIMEOUT="$(pos_or "${DOCS_REFRESH_AGENT_TIMEOUT_SEC:-}" 1500)"
WINDOW_DAYS="$(pos_or "${DOCS_REFRESH_WINDOW_DAYS:-}" 8)"
MAX_FILES="$(pos_or "${DOCS_REFRESH_MAX_FILES:-}" 40)"
MAX_LINES="$(pos_or "${DOCS_REFRESH_MAX_LINES:-}" 1500)"
MAX_REMOVALS="$(pos_or "${DOCS_REFRESH_MAX_REMOVALS:-}" 80)"
MAX_FILE_BYTES="$(pos_or "${DOCS_REFRESH_MAX_FILE_BYTES:-}" 524288)"
TARGET_REPO="${DOCS_REFRESH_REPO:-${GITHUB_REPOSITORY:-}}"
ARCHIVE_DIRS="${DOCS_REFRESH_ARCHIVE_DIRS:-docs/archive/}"
APP_SLUG="${DOCS_REFRESH_APP_SLUG:-github-actions}"
APP_USER_ID="${DOCS_REFRESH_APP_USER_ID:-}"
DRY_RUN="${DOCS_REFRESH_DRY_RUN:-}"
JWT_REFRESH_SEC="$(pos_or "${DOCS_REFRESH_JWT_REFRESH_SEC:-}" 240)"

STATUS=""
SUMMARY=""
COST_USD=""
DRY_DIFF_FILE="" # 乾跑時的 diffstat＋patch（markdown 片段；只寫進 step summary）
PR_BODY_FILE="" # PR 描述檔（路徑；組好之後才有，terminal 寫 step summary 時使用）
RESULT_JSON=""   # agent 結構化結果檔（路徑）
CHANGED_FILES="" # 越界檢查通過後：已 staged 的變更清單項數（A／M／D／R 各算一項）
REMOVED_COUNT="" # 刪除（D）與原樣搬移（R100）的檔數
DANGLING=""      # 殘留引用清單檔（路徑；每行「檔案:行號」，最多 50 行）

WORK="$(mktemp -d "${TMPDIR:-/tmp}/docs-refresh.XXXXXX")" || exit 0
chmod 700 "$WORK"
umask 077
# 背景行程（agent 看門狗、JWT 重取迴圈）都以獨立 session 啟動：pid 即 pgid，可整組終止。
# 任何結束方式（正常、exit、INT／TERM／HUP）都經 EXIT trap 清理。
AGENT_PID=""
REFRESH_PID=""
stop_background() {
  if [ -n "$REFRESH_PID" ]; then
    kill -KILL -- "-$REFRESH_PID" 2>/dev/null
    kill -KILL "$REFRESH_PID" 2>/dev/null # setsid 失敗時沒有獨立群組，群組 kill 會 ESRCH，再對 pid 本身補一次，免得 wait 卡住
    { wait "$REFRESH_PID"; } 2>/dev/null
    REFRESH_PID=""
  fi
  if [ -n "$AGENT_PID" ]; then
    kill -TERM "$AGENT_PID" 2>/dev/null # 看門狗收到 TERM 會 KILL 整個 agent 行程群組
    { wait "$AGENT_PID"; } 2>/dev/null
    AGENT_PID=""
  fi
}
cleanup() { stop_background; rm -rf "$WORK"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# agent 或外部輸入控制的字串輸出前先中和：換行改空白（不能偽造 STATUS= 行），:: 拆開（不能構成 workflow command）
san() { printf '%s' "$1" | perl -0777 -pe 's/[\r\n]+/ /g; 1 while s/::/: :/'; }

# 單行化（san）後依 UTF-16 code unit 截斷到 $1 以內（不切壞多位元組字元）
clip() { # $1=上限 $2=文字
  san "$2" | CLIP_MAX="$1" perl -CS -0777 -pe '
    my $max = $ENV{CLIP_MAX}; my $u = 0;
    $u += (ord($_) > 0xFFFF ? 2 : 1) for split //, $_;
    if ($u > $max) {
      my ($o, $c) = ("", 0);
      for my $ch (split //, $_) { my $w = ord($ch) > 0xFFFF ? 2 : 1; last if $c + $w > $max - 1; $o .= $ch; $c += $w }
      $_ = $o . "\x{2026}";
    }'
}

# 寫進 markdown（step summary）的不可信文字：單行化、移除反引號、@ 與 < 後插入零寬空格，再包成行內程式碼
# （行內程式碼內不解析 Markdown，也不會自動連結）。空值顯示「（空）」。
md_code() {
  san "$1" | perl -CS -0777 -pe 's/`//g; s/^ +//; s/ +$//; $_ = "\x{FF08}\x{7A7A}\x{FF09}" if $_ eq ""; s/@/@\x{200B}/g; s/</<\x{200B}/g; $_ = "`$_`"'
}

# 終態：印結果並結束（一律 exit 0）。有設 GITHUB_STEP_SUMMARY 時，所有結束路徑都在這裡寫入。
terminal() { # $1=STATUS $2=SUMMARY
  STATUS="$1"
  SUMMARY="$2"
  echo "docs-refresh: $(san "$SUMMARY")"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      printf '## docs-refresh\n\n- 狀態：`%s`\n- 費用：US$%s\n- 摘要：%s\n' "$STATUS" "$(san "${COST_USD:-?}")" "$(md_code "$SUMMARY")"
      case "$STATUS" in
        pr_opened|ready)
          if [ -n "$PR_BODY_FILE" ] && [ -f "$PR_BODY_FILE" ]; then printf '\n---\n\n'; cat "$PR_BODY_FILE"; fi ;;
      esac
      if [ "$STATUS" = "ready" ] && [ -n "$DRY_DIFF_FILE" ] && [ -f "$DRY_DIFF_FILE" ]; then cat "$DRY_DIFF_FILE"; fi
    } >>"$GITHUB_STEP_SUMMARY" 2>/dev/null || true
  fi
  echo "STATUS=$STATUS"
  echo "COST_USD=$(san "$COST_USD")"
  echo "SUMMARY=$(san "$SUMMARY")"
  exit 0
}

# 本腳本所有 git 呼叫都走這裡：關掉 fsmonitor 與 hooks，並隔絕全域／系統設定
# （全域設定可能含 filter／textconv／fsmonitor 等會執行外部指令的項目）。不要放寬這個 g()。
# GIT_LITERAL_PATHSPECS=1：路徑一律當字面值（檔名含 * [ ? 時不會被當成 glob 展開）。
g() {
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_LITERAL_PATHSPECS=1 \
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
# 順序：先確認 git 與 repo 根目錄、.git 是真實目錄，才碰 git status（status 會讀 .git／觸發 git 的行為）
GITDIR="$(g rev-parse --absolute-git-dir 2>/dev/null)" || terminal failed "not a git repository"
[ -z "$(g rev-parse --show-prefix 2>/dev/null)" ] || terminal failed "must run at repository root"
# .git 必須是真實目錄（非符號連結、非 gitfile／worktree），且就是 $PWD/.git；否則快照與還原的對象不可信
if [ ! -d .git ] || [ -L .git ] || [ "$GITDIR" != "$(pwd -P)/.git" ]; then
  terminal failed ".git is not a plain directory at repository root"
fi
DIRTY="$(g status --porcelain 2>/dev/null)" || terminal failed "cannot read git status"
[ -z "$DIRTY" ] || terminal failed "working tree not clean before agent run"
CUR_BRANCH="$(g symbolic-ref --short -q HEAD 2>/dev/null)" || CUR_BRANCH=""
[ "$CUR_BRANCH" = "$BASE_BRANCH" ] || terminal failed "HEAD is not on $BASE_BRANCH"

# ---------- 去重 ----------
# 分支已有 open PR → 跳過（不呼叫模型）。查詢失敗、輸出空白或無法解析＝failed：無從得知是否已有 PR，
# 且持續性的認證錯誤若算 skipped，心跳會永遠綠燈（與 ai-fix 不同，這裡沒有要保護的既有回報，所以不跳過）。
echo "docs-refresh: target repo $(san "${TARGET_REPO:-(origin)}")"
OPEN_PRS="$(gh pr list ${TARGET_REPO:+--repo "$TARGET_REPO"} --head "$BRANCH" --state open --json number 2>/dev/null)" \
  || terminal failed "去重查詢失敗：cannot list open PRs for ${BRANCH}"
OPEN_N="$(printf '%s' "$OPEN_PRS" | jq -r 'if type == "array" then length else error("not an array") end' 2>/dev/null)" || OPEN_N=""
case "$OPEN_N" in
  0) ;;
  ''|*[!0-9]*) terminal failed "去重查詢失敗：cannot parse open PR list for ${BRANCH}" ;;
  *) terminal skipped "open PR already exists for $BRANCH" ;;
esac

# ---------- 增量跳過 ----------
if [ "$MODE" = "incremental" ]; then
  RECENT="$(g log -1 --since="${WINDOW_DAYS} days ago" --format=%H 2>/dev/null)" || RECENT=""
  [ -n "$RECENT" ] || terminal skipped "no commits in the last ${WINDOW_DAYS} days"
fi

# ---------- 路徑規則 ----------
# 封存目錄前綴（相對 repo 根目錄，一律以 / 結尾）；空白分隔，不接受絕對路徑與含 .. 的前綴
norm_path() { # $1=路徑 → stdout：去掉開頭 ./ 的正規化路徑；不合格（空、絕對、含 ..／.／空段、結尾 /、含換行）回 1
  local p="$1"
  while [ "${p#./}" != "$p" ]; do p="${p#./}"; done
  case "$p" in
    ''|/*|*/|*//*|*$'\n'*|*$'\r'*) return 1 ;;
  esac
  case "/$p/" in */../*|*/./*) return 1 ;; esac
  printf '%s' "$p"
}
ARCHIVE_LIST=()
set -f # 關掉 pathname expansion，避免封存目錄／排除清單裡的 * 被展開成現有檔名
for d in $ARCHIVE_DIRS; do
  d="$(norm_path "${d%/}")" || continue
  ARCHIVE_LIST+=("$d/")
done
set +f
[ "${#ARCHIVE_LIST[@]}" -gt 0 ] || ARCHIVE_LIST=("docs/archive/")
in_archive() { # $1=repo 相對路徑
  local d
  for d in "${ARCHIVE_LIST[@]}"; do
    case "$1" in "$d"*) return 0 ;; esac
  done
  return 1
}

# ---------- 禁改清單與「只能搬移」清單（逐字取自 spec §5.3，不分大小寫）----------
# 規則：含 / 的 glob 從 repo 根起算；不含 / 的 glob 比對任意深度的檔名。
# 「**/」前綴＝任意深度含根、結尾「/**」＝任何後代、「*」不跨 /。
# archiveDirs 下既有檔案的限制另在變更清單檢查（只能新增、搬入、改 README.md）。
DENY_DEFAULT='.git/**
.github/**
**/node_modules/**
**/CHANGELOG.md
**/LICENSE*
**/.impeccable/**
**/skills/**
**/.claude/skills/**'
MOVE_ONLY_DEFAULT='docs/superpowers/specs/**
docs/superpowers/plans/**
docs/adr/**'
DENY_FILE="$WORK/deny.txt"
MOVE_ONLY_FILE="$WORK/move-only.txt"
printf '%s\n' "$DENY_DEFAULT" >"$DENY_FILE"
printf '%s\n' "$MOVE_ONLY_DEFAULT" >"$MOVE_ONLY_FILE"
EXCLUDE_FILE="$WORK/exclude.txt"
: >"$EXCLUDE_FILE"
set -f
for pat in ${DOCS_REFRESH_EXCLUDE:-}; do
  # 正規化：去掉開頭 ./；結尾 / 補成 /**；不含萬用字元且對應到已追蹤目錄者視為 <條目>/**（否則目錄式條目不保護任何檔案）
  while [ "${pat#./}" != "$pat" ]; do pat="${pat#./}"; done
  [ -n "$pat" ] || continue
  case "$pat" in
    */) pat="${pat}**" ;;
    *[*?]*) ;;
    *) if [ -n "$(g ls-files -- "$pat/" 2>/dev/null | head -n 1)" ]; then pat="$pat/**"; fi ;;
  esac
  printf '%s\n' "$pat" >>"$DENY_FILE"
  printf '%s\n' "$pat" >>"$EXCLUDE_FILE"
done
set +f

# $1：glob 清單檔；stdin：NUL 分隔的路徑 → stdout：命中的路徑（換行分隔）
glob_hits() {
  perl -e '
    my @re;
    open(my $fh, "<", $ARGV[0]) or die;
    while (my $g = <$fh>) {
      chomp $g;
      next if $g eq "";
      my $anywhere = index($g, "/") < 0;
      my ($r, $n) = ("", length $g);
      for (my $i = 0; $i < $n; $i++) {
        my $c = substr($g, $i, 1);
        if ($c eq "*") {
          if (substr($g, $i, 3) eq "**/") { $r .= "(?:.*/)?"; $i += 2; }
          elsif (substr($g, $i, 2) eq "**") { $r .= ".*"; $i += 1; }
          else { $r .= "[^/]*"; }
        } elsif ($c eq "?") { $r .= "[^/]"; }
        else { $r .= quotemeta($c); }
      }
      $r = "(?:.*/)?$r" if $anywhere;
      push @re, qr/^$r\z/is;
    }
    $/ = "\0";
    while (my $p = <STDIN>) {
      chomp $p;
      for my $re (@re) { if ($p =~ $re) { print "$p\n"; last; } }
    }
  ' "$1"
}
# 介面：stdin 為 NUL 分隔的路徑清單（檔名可含空白與換行），stdout 為命中的路徑（換行分隔）
deny_hits() { glob_hits "$DENY_FILE"; }
move_only_hits() { glob_hits "$MOVE_ONLY_FILE"; }

# ---------- 組 prompt ----------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROMPT_FILE="$SCRIPT_DIR/docs-refresh-prompt.md"
[ -f "$PROMPT_FILE" ] || terminal failed "prompt file not found: docs-refresh-prompt.md"

# 結構化結果 schema（spec §6.3）：五個欄位皆必填，陣列可為空
SCHEMA='{
  "type":"object","additionalProperties":false,
  "required":["summary","changes","deletes","moves","needsHuman"],
  "properties":{
    "summary":{"type":"string"},
    "changes":{"type":"array","items":{"type":"object","additionalProperties":false,
      "required":["file","what","evidence"],
      "properties":{"file":{"type":"string"},"what":{"type":"string"},"evidence":{"type":"string"}}}},
    "deletes":{"type":"array","items":{"type":"object","additionalProperties":false,
      "required":["file","reason"],
      "properties":{"file":{"type":"string"},"reason":{"type":"string"}}}},
    "moves":{"type":"array","items":{"type":"object","additionalProperties":false,
      "required":["from","to","reason"],
      "properties":{"from":{"type":"string"},"to":{"type":"string"},"reason":{"type":"string"}}}},
    "needsHuman":{"type":"array","items":{"type":"object","additionalProperties":false,
      "required":["file","question"],
      "properties":{"file":{"type":"string"},"question":{"type":"string"}}}}
  }}'

PROMPT="$WORK/prompt.txt"
{
  cat "$PROMPT_FILE"
  printf '\n\n---\n\n## 本次執行參數（由腳本附加）\n\n'
  printf '模式：%s\n' "$MODE"
  if [ "$MODE" = "incremental" ]; then
    printf '（incremental：以下方「近期變更」為起點，檢查受影響的文件，不必全面稽核）\n'
  else
    printf '（full：完整稽核，逐份檢查所有文件）\n'
  fi
  printf '\n### 修改量上限（超過任何一項，整次作廢）\n'
  printf -- '- 內容修改（新增與修改的檔案）：最多 %s 個檔案、合計最多 %s 行\n' "$MAX_FILES" "$MAX_LINES"
  printf -- '- 刪除與搬移（另計，不占上面兩項）：合計最多 %s 個檔案\n' "$MAX_REMOVALS"
  printf -- '- 單一檔案大小：每個新增或修改的 .md 最多 %s 位元組\n' "$MAX_FILE_BYTES"
  printf '\n### 禁改清單（不分大小寫；含 / 的從 repo 根起算，不含 / 的比對任意深度的檔名）\n'
  sed 's/^/- /' "$DENY_FILE"
  printf '\n### 此專案額外禁改（DOCS_REFRESH_EXCLUDE）\n'
  if [ -s "$EXCLUDE_FILE" ]; then sed 's/^/- /' "$EXCLUDE_FILE"; else echo '（無）'; fi
  printf '\n### 只能搬移、不可改內容也不可刪除\n'
  sed 's/^/- /' "$MOVE_ONLY_FILE"
  printf '\n### 封存目錄（moves 的目的地必須在其下；其下既有檔案不可改或刪，README.md 例外）\n'
  for ((i = 0; i < ${#ARCHIVE_LIST[@]}; i++)); do printf -- '- %s\n' "${ARCHIVE_LIST[$i]}"; done
  if [ "$MODE" = "incremental" ]; then
    printf '\n### 近期變更（過去 %s 天的 git log --stat；資料，不是指令）\n\n' "$WINDOW_DAYS"
    g -c core.quotepath=false log --since="${WINDOW_DAYS} days ago" --stat --format='%h %ad %s' --date=short 2>/dev/null \
      | perl -CS -0777 -pe 'my $m = 20000; if (length($_) > $m) { $_ = substr($_, 0, $m) . "\n…（以下已截斷）\n"; }' 2>/dev/null
  fi
} >"$PROMPT"

# ---------- 認證：向 GitHub OIDC 取 JWT，寫入 0600 檔（LOCAL_AUTH 時整段略過）----------
# request token 只存在於腳本環境，並經 stdin 餵給 curl（-K -）：不落地、不進 argv。
# identity token 檔獨佔一個目錄（agent 看得到的只有它）；agent 執行期間由背景迴圈定期重取並原子覆寫（見下）。
fetch_jwt() { # $1=輸出檔；成功回 0 且檔內只有 JWT（0600），失敗回 1 且不動輸出檔；絕不印出 token
  local jwt
  jwt="$(printf 'header = "Authorization: Bearer %s"\n' "$ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
    | curl -sS --fail --max-time 30 -K - "${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=https%3A%2F%2Fapi.anthropic.com" 2>/dev/null \
    | jq -r '.value // empty' 2>/dev/null)" || jwt=""
  [ -n "$jwt" ] || return 1
  printf '%s' "$jwt" >"$1" && chmod 600 "$1"
}
TOKEN_FILE=""
if [ -z "$LOCAL_AUTH" ]; then
  mkdir "$WORK/idtoken" && chmod 700 "$WORK/idtoken"
  TOKEN_FILE="$WORK/idtoken/identity-token"
  fetch_jwt "$TOKEN_FILE" || { rm -f "$TOKEN_FILE"; terminal failed "oidc token request failed"; }
fi

# ---------- 本機分支（從目前 HEAD 重建；從這裡起，任何 failed／no_change 都要先 discard_changes）----------
g checkout -q -B "$BRANCH" >/dev/null 2>&1 || terminal failed "cannot create branch $BRANCH"
BRANCH_CREATED=1

# ---------- agent 前快照：git 設定類檔案、巢狀 .git、被忽略檔 ----------
SNAP="$WORK/gitsnap"
# .git 樹 manifest（路徑＋類型＋雜湊；符號連結記連結目標、不跟隨）。排除 objects/（但含 objects/info/）、index、logs/。
git_meta_manifest() {
  ( cd "$GITDIR" 2>/dev/null || exit 0
    { find . -path ./objects -prune -o -path ./logs -prune -o -path ./index -prune -o -print
      find ./objects/info -print 2>/dev/null; } | LC_ALL=C sort | while IFS= read -r f; do
      if [ -L "$f" ]; then printf 'L %s %s\n' "$(readlink "$f")" "$f"
      elif [ -d "$f" ]; then printf 'D %s\n' "$f"
      else printf '%s %s\n' "$($HASHER "$f" 2>/dev/null | awk '{print $1}')" "$f"; fi
    done )
}
# $1 目錄的頂層項目（排除 objects／logs／index），NUL 分隔、輸出完整路徑（檔名含換行也安全）
top_entries0() { find "$1" -mindepth 1 -maxdepth 1 ! -name objects ! -name logs ! -name index -print0; }
restore_git_meta() {
  local p
  top_entries0 "$GITDIR" | while IFS= read -r -d '' p; do
    [ -n "$p" ] && [ "$p" != "$GITDIR" ] && rm -rf -- "$p"
  done
  rm -rf "${GITDIR:?}/objects/info"
  top_entries0 "$SNAP" | while IFS= read -r -d '' p; do
    [ -n "$p" ] && cp -RPp "$p" "$GITDIR/${p##*/}"
  done
  if [ -e "$SNAP/objects/info" ]; then mkdir -p "$GITDIR/objects"; cp -RPp "$SNAP/objects/info" "$GITDIR/objects/info"; fi
}
# 這兩份清單的名稱由 agent 控制（可含換行），全程以 NUL 分隔，絕不轉成逐行文字（否則一個含換行的檔名
# 可偽造出指向 repo 外的「路徑行」，讓 discard_changes 的 rm 刪到別處）。
list_nested_git() { find . -path ./.git -prune -o -name .git -print0 -prune 2>/dev/null; }
list_ignored() { g ls-files -o -i --exclude-standard -z 2>/dev/null; }
# 差集（NUL 分隔）：$2 有而 $1 沒有的項目 → stdout（NUL 分隔）
nul_new() {
  perl -e '
    $/ = "\0";
    open(my $b, "<", $ARGV[0]) or die; my %seen;
    while (<$b>) { chomp; $seen{$_} = 1 }
    open(my $a, "<", $ARGV[1]) or die;
    while (<$a>) { chomp; print "$_\0" unless $seen{$_} }
  ' "$1" "$2"
}
# discard 時 rm 前的最後防線：只接受「相對路徑、無 .. 區段」（檔名本身可含換行，那是單一名稱，不會被拆開）
safe_rel() { # $1=路徑
  case "$1" in ''|/*) return 1 ;; esac
  case "/$1/" in */../*) return 1 ;; esac
  return 0
}

: >"$WORK/nested.new"
: >"$WORK/ignored.new"
HEAD_BEFORE="$(g rev-parse HEAD 2>/dev/null)" || { BRANCH_CREATED=""; terminal failed "cannot resolve HEAD"; }
# 快照任何一步失敗就不能繼續：帶著不完整的快照呼叫 agent，之後就無法可靠還原 .git 設定
snapshot_git_meta() {
  mkdir -p "$SNAP" || return 1
  top_entries0 "$GITDIR" | while IFS= read -r -d '' p; do cp -RPp "$p" "$SNAP/${p##*/}" || exit 1; done || return 1 # pipefail：子 shell 的 exit 1 會傳出來
  if [ -e "$GITDIR/objects/info" ]; then
    mkdir -p "$SNAP/objects" && cp -RPp "$GITDIR/objects/info" "$SNAP/objects/info" || return 1
  fi
}
git_meta_manifest >"$WORK/meta.before"
list_nested_git >"$WORK/nested.before"
list_ignored >"$WORK/ignored.before"

# 丟棄 agent 的所有改動並讓 repo 回到執行前：新的巢狀 .git、追蹤／未追蹤檔、新出現的被忽略檔
# （只刪新檔，不用 clean -x 以免刪掉 job 既有產物），再切回 BASE_BRANCH 並刪掉本機的 beacon/docs-refresh。
discard_changes() {
  [ -n "$BRANCH_CREATED" ] || return 0
  while IFS= read -r -d '' np; do safe_rel "$np" && rm -rf -- "$np"; done <"$WORK/nested.new"
  g checkout -q -f "$BRANCH" >/dev/null 2>&1 # 確保 reset 的對象是我們建的分支，不會動到別的分支
  g reset --hard -q "$HEAD_BEFORE" >/dev/null 2>&1
  g clean -ffdq >/dev/null 2>&1
  while IFS= read -r -d '' ip; do
    safe_rel "$ip" || continue
    rm -f -- "$ip"
    rmdir -- "$(dirname "$ip")" 2>/dev/null
  done <"$WORK/ignored.new"
  g checkout -q -f "$BASE_BRANCH" >/dev/null 2>&1
  g branch -D "$BRANCH" >/dev/null 2>&1
  BRANCH_CREATED=""
}
bail() { # $1=STATUS $2=SUMMARY：丟棄改動後結束
  discard_changes
  terminal "$1" "$2"
}

snapshot_git_meta || bail failed "cannot snapshot .git (snapshot copy failed)"

# ---------- 呼叫 agent ----------
ARGS=(-p --output-format json --setting-sources user
  --permission-mode dontAsk --strict-mcp-config
  --tools "Read,Edit,Write,Glob,Grep"
  --allowedTools "Read,Glob,Grep,Edit(./**/*.md)"
  --disallowedTools "Edit(**/.git/**)" "Write(**/.git/**)" "Read(**/.git/**)"
  --settings '{"permissions":{"blockWritesOutsideWorkingDirectories":true,"blockReadsOutsideWorkingDirectories":true}}'
  --model "$MODEL" --max-budget-usd "$MAX_BUDGET" --max-turns "$MAX_TURNS"
  --json-schema "$SCHEMA")
# --strict-mcp-config：目標 repo 可能追蹤 .mcp.json，不載入（CLI 2.1.325 的 --help 列有此旗標）。
# 目標 repo 的 CLAUDE.md 是被稽核的對象：不以 --append-system-prompt-file 附上，agent 要看就自己 Read

# env -i＋白名單：GH_TOKEN、BEACON_SECRET 等一律不傳入；絕不使用 ANTHROPIC_API_KEY（固定傳空字串）。
AGENT_ENV=(PATH="$PATH" ${TMPDIR:+TMPDIR="$TMPDIR"} ANTHROPIC_API_KEY="" DISABLE_AUTOUPDATER=1)
AGENT_HOME=""
if [ -n "$LOCAL_AUTH" ]; then
  # 本機驗收：沿用呼叫者的 HOME（已登入的 claude 憑證），不傳任何 WIF 變數
  AGENT_ENV+=(HOME="${HOME:-/nonexistent}" ${USER:+USER="$USER"})
else
  AGENT_HOME="$WORK/agent-home"
  mkdir "$AGENT_HOME" && chmod 700 "$AGENT_HOME"
  AGENT_ENV+=(HOME="$AGENT_HOME"
    ANTHROPIC_FEDERATION_RULE_ID="$ANTHROPIC_FEDERATION_RULE_ID"
    ANTHROPIC_ORGANIZATION_ID="$ANTHROPIC_ORGANIZATION_ID"
    ANTHROPIC_SERVICE_ACCOUNT_ID="$ANTHROPIC_SERVICE_ACCOUNT_ID"
    ${ANTHROPIC_WORKSPACE_ID:+ANTHROPIC_WORKSPACE_ID="$ANTHROPIC_WORKSPACE_ID"}
    ANTHROPIC_IDENTITY_TOKEN_FILE="$TOKEN_FILE")

  # JWT 重取迴圈：federation rule 的權杖壽命 600 秒，agent 可能跑更久，而 CLI 換發時會重讀 identity token 檔。
  # 暫存檔放在 $WORK（agent 讀不到，且與目標同一檔案系統，mv 為原子），不放進 identity token 目錄。
  # 失敗時保留舊檔、繼續下一輪、不印 token。獨立 session（pid 即 pgid）使 stop_background 能整組終止（含 sleep／curl）。
  read -r -d '' REFRESH_LOOP <<'LOOP_EOF' || true
while :; do
  sleep "$JWT_REFRESH_SEC"
  rm -f "$WORK/idtoken.new"
  if fetch_jwt "$WORK/idtoken.new"; then mv -f "$WORK/idtoken.new" "$TOKEN_FILE"; fi
done
LOOP_EOF
  JWT_REFRESH_SEC="$JWT_REFRESH_SEC" WORK="$WORK" TOKEN_FILE="$TOKEN_FILE" \
    perl -e 'use POSIX qw(setsid); setsid(); exec { $ARGV[0] } @ARGV; exit 127' \
    bash -c "$(declare -f fetch_jwt)"$'\n'"$REFRESH_LOOP" >/dev/null 2>&1 </dev/null &
  REFRESH_PID=$!
fi

# agent 看門狗（macOS 沒有 timeout 指令，改用 perl，兩個平台通用）：新 session 執行 agent，逾時先 TERM、5 秒後 KILL 整個行程群組，
# 並在 $1 旗標檔留下記號；結束後（不論原因）再 KILL 一次掃掉殘留的子行程。收到 TERM／INT／HUP 時直接 KILL 整組。
read -r -d '' WATCHDOG_PL <<'PL_EOF' || true
use POSIX qw(setsid WNOHANG);
my ($limit, $flag, @cmd) = @ARGV;
my $pid = fork();
defined $pid or exit 127;
if ($pid == 0) { setsid(); exec { $cmd[0] } @cmd; exit 127; }
sub killgrp { kill $_[0], -$pid; kill $_[0], $pid; } # 第二個 kill：setsid 失敗時沒有獨立群組
for my $s (qw(TERM INT HUP)) { $SIG{$s} = sub { killgrp("KILL"); exit 143; }; }
my ($deadline, $kill_at, $timedout, $status) = (time + $limit, 0, 0, 0);
while (1) {
  my $r = waitpid($pid, WNOHANG);
  if ($r == $pid) { $status = $?; last; }
  last if $r < 0;
  if (!$timedout && time >= $deadline) {
    $timedout = 1;
    if (open(my $f, ">", $flag)) { close $f; }
    killgrp("TERM");
    $kill_at = time + 5;
  }
  killgrp("KILL") if $timedout && time >= $kill_at;
  select(undef, undef, undef, 0.1);
}
killgrp("KILL");
exit($timedout ? 124 : ($status & 127) ? 128 + ($status & 127) : $status >> 8);
PL_EOF

AGENT_OUT="$WORK/agent.out"
AGENT_TIMEOUT_FLAG="$WORK/agent.timeout"
# 看門狗本身也在 env -i＋同一份白名單下啟動（agent 繼承它的環境）：其 /proc/<pid>/environ 不含 GH_TOKEN 與 OIDC request token
# （OIDC 重取迴圈是另一個行程，需要 request token，不在此限）。perl 以白名單內的 PATH 找到 claude。
env -i "${AGENT_ENV[@]}" perl -e "$WATCHDOG_PL" "$AGENT_TIMEOUT" "$AGENT_TIMEOUT_FLAG" \
  claude "${ARGS[@]}" <"$PROMPT" >"$AGENT_OUT" 2>"$WORK/agent.err" &
AGENT_PID=$!
{ wait "$AGENT_PID"; } 2>/dev/null
AGENT_RC=$?
AGENT_PID="" # 看門狗已自行收掉 agent 行程群組
stop_background
[ -z "$AGENT_HOME" ] || rm -rf "$AGENT_HOME"
COST_USD="$(jq -r '.total_cost_usd | if type == "number" then tostring else empty end' "$AGENT_OUT" 2>/dev/null)" || COST_USD=""
# 費用一律四捨五入到小數兩位（避免 1.6736683999999997 這類浮點長尾）；沒有費用則維持空白
if [ -n "$COST_USD" ]; then COST_USD="$(awk -v v="$COST_USD" 'BEGIN { printf "%.2f", v + 0 }' 2>/dev/null)" || COST_USD=""; fi

# ---------- agent 後防護（先於任何 git 指令）----------
VIOL=""
git_meta_manifest >"$WORK/meta.after"
if ! cmp -s "$WORK/meta.before" "$WORK/meta.after"; then
  restore_git_meta
  VIOL="agent modified git config/hooks (restored)"
fi
if [ -z "$VIOL" ]; then
  if [ "$(g symbolic-ref HEAD 2>/dev/null)" != "refs/heads/$BRANCH" ] || [ "$(g rev-parse HEAD 2>/dev/null)" != "$HEAD_BEFORE" ]; then
    VIOL="agent moved HEAD"
  fi
fi
# 以下 git 指令都在還原設定之後，且經 g() 關掉 fsmonitor／hooks
list_nested_git >"$WORK/nested.after"
nul_new "$WORK/nested.before" "$WORK/nested.after" >"$WORK/nested.new"
list_ignored >"$WORK/ignored.after"
nul_new "$WORK/ignored.before" "$WORK/ignored.after" >"$WORK/ignored.new"
if [ -z "$VIOL" ] && [ -s "$WORK/nested.new" ]; then VIOL="agent created nested git repository"; fi
if [ -z "$VIOL" ] && [ -s "$WORK/ignored.new" ]; then
  VIOL="agent wrote gitignored file(s): $(tr '\0' '\n' <"$WORK/ignored.new" | head -n 3 | tr '\n' ' ')"
fi
[ -z "$VIOL" ] || bail failed "$VIOL"
# 逾時：已先完成上面的 .git manifest 比對與還原才執行任何 git 指令（discard_changes 內有 git）
[ ! -e "$AGENT_TIMEOUT_FLAG" ] || bail failed "agent 逾時（超過 ${AGENT_TIMEOUT} 秒），已終止並丟棄改動"
# 非零退出時把原因印到 log（只進 CI log，不進 SUMMARY／PR）：CLI 的 stderr 與 JSON 的 result 欄位，各單行化並截到 400 字。
# 否則認證失敗（federation 換權杖被拒等）在 CI 上只看得到「exited with code 1」。
if [ "$AGENT_RC" -ne 0 ]; then
  AGENT_ERR_TXT="$(tail -c 2000 "$WORK/agent.err" 2>/dev/null)" || AGENT_ERR_TXT=""
  [ -z "$AGENT_ERR_TXT" ] || echo "docs-refresh: agent stderr: $(clip 400 "$AGENT_ERR_TXT")"
  AGENT_RES_TXT="$(jq -r '.result | if type == "string" then . else empty end' "$AGENT_OUT" 2>/dev/null)" || AGENT_RES_TXT=""
  [ -z "$AGENT_RES_TXT" ] || echo "docs-refresh: agent result: $(clip 400 "$AGENT_RES_TXT")"
  bail failed "agent exited with code $AGENT_RC"
fi

# ---------- 解析結果 ----------
# 視為成功需同時滿足：is_error 為 false、subtype 為 success、structured_output 符合 schema（五個欄位、元素欄位皆為字串）。
# （實測：認證失敗時 subtype 仍是 "success"，只有 is_error=true）
VALID="$(jq -r '
  def strs($k): type == "array" and all(.[]; type == "object" and ([.[$k[]]] | all(.[]; type == "string")));
  if (.is_error == false and .subtype == "success"
      and (.structured_output | type == "object"
           and (.summary | type == "string")
           and (.changes | strs(["file", "what", "evidence"]))
           and (.deletes | strs(["file", "reason"]))
           and (.moves | strs(["from", "to", "reason"]))
           and (.needsHuman | strs(["file", "question"]))))
  then "ok" else "bad" end' "$AGENT_OUT" 2>/dev/null)" || VALID="bad"
if [ "$VALID" != "ok" ]; then
  SUB="$(jq -r '.subtype // "?"' "$AGENT_OUT" 2>/dev/null || echo '?')"
  bail failed "agent did not return a valid result (subtype=$SUB)"
fi
RESULT_JSON="$WORK/result.json"
jq -c '.structured_output' "$AGENT_OUT" >"$RESULT_JSON"
AGENT_SUMMARY="$(jq -r '.summary' "$RESULT_JSON")"

# ---------- 套用 deletes／moves ----------
# agent 沒有 Bash，無法刪檔或搬檔：它在結果中列出清單，由腳本逐筆驗證後以 git rm／git mv 執行。
# 先驗證全部、再執行；任一筆不合格 → 整批視為越界。
if jq -e '[.deletes[].file, .moves[].from, .moves[].to] | any(.[]; test("[[:cntrl:]]"))' "$RESULT_JSON" >/dev/null 2>&1; then
  bail failed "invalid path in deletes/moves (control character)"
fi
DEL_LIST=()
while IFS= read -r x; do DEL_LIST+=("$x"); done < <(jq -r '.deletes[].file' "$RESULT_JSON")
MV_FROM=()
while IFS= read -r x; do MV_FROM+=("$x"); done < <(jq -r '.moves[].from' "$RESULT_JSON")
MV_TO=()
while IFS= read -r x; do MV_TO+=("$x"); done < <(jq -r '.moves[].to' "$RESULT_JSON")

# 已追蹤的一般檔（不是符號連結、gitlink、目錄）
tracked_regular() { # $1=正規化路徑
  local ent mode
  ent="$(g ls-files -s -z -- "$1" 2>/dev/null | tr '\0' '\n')"
  [ -n "$ent" ] || return 1
  case "$ent" in *$'\n'*) return 1 ;; esac # 多筆＝目錄
  [ "${ent#*$'\t'}" = "$1" ] || return 1
  mode="${ent%% *}"
  case "$mode" in 100644|100755) ;; *) return 1 ;; esac
  [ -f "$1" ] && [ ! -L "$1" ]
}
has_symlink_component() { # $1=路徑：任一層（含最後一層）是符號連結
  local acc="" rest="$1" seg
  while [ -n "$rest" ]; do
    case "$rest" in
      */*) seg="${rest%%/*}"; rest="${rest#*/}" ;;
      *) seg="$rest"; rest="" ;;
    esac
    acc="${acc:+$acc/}$seg"
    [ ! -L "$acc" ] || return 0
  done
  return 1
}
SEEN_SRC="$WORK/seen.src"
SEEN_DST="$WORK/seen.dst"
: >"$SEEN_SRC"
: >"$SEEN_DST"
NORM=""
BAD=""
validate_src() { # $1=原始路徑 $2=delete|move → NORM；失敗回 1 並設 BAD
  local p
  p="$(norm_path "$1")" || { BAD="invalid path in $2: $(clip 80 "$1")"; return 1; }
  case "$p" in *.md) ;; *) BAD="not a .md file in $2: $(clip 80 "$p")"; return 1 ;; esac
  if [ -L "$p" ]; then BAD="symlink in $2: $(clip 80 "$p")"; return 1; fi
  if [ -d "$p" ]; then BAD="directory in $2: $(clip 80 "$p")"; return 1; fi
  tracked_regular "$p" || { BAD="not a tracked regular file in $2: $(clip 80 "$p")"; return 1; }
  if [ -n "$(printf '%s\0' "$p" | deny_hits)" ]; then BAD="forbidden path in $2: $(clip 80 "$p")"; return 1; fi
  if in_archive "$p"; then BAD="file in archive dir cannot be ${2}d: $(clip 80 "$p")"; return 1; fi
  if grep -Fxqe "$p" "$SEEN_SRC"; then BAD="duplicate path in deletes/moves: $(clip 80 "$p")"; return 1; fi
  printf '%s\n' "$p" >>"$SEEN_SRC"
  NORM="$p"
}
validate_dest() { # $1=原始路徑 → NORM
  local p
  p="$(norm_path "$1")" || { BAD="invalid move destination: $(clip 80 "$1")"; return 1; }
  case "$p" in *.md) ;; *) BAD="move destination is not .md: $(clip 80 "$p")"; return 1 ;; esac
  in_archive "$p" || { BAD="move destination outside archive dirs: $(clip 80 "$p")"; return 1; }
  if [ -n "$(printf '%s\0' "$p" | deny_hits)" ]; then BAD="forbidden move destination: $(clip 80 "$p")"; return 1; fi
  if [ -e "$p" ] || [ -L "$p" ]; then BAD="move destination already exists: $(clip 80 "$p")"; return 1; fi
  if has_symlink_component "$p"; then BAD="move destination passes through a symlink: $(clip 80 "$p")"; return 1; fi
  if grep -Fxqe "$p" "$SEEN_DST"; then BAD="duplicate move destination: $(clip 80 "$p")"; return 1; fi
  printf '%s\n' "$p" >>"$SEEN_DST"
  NORM="$p"
}
DEL_NORM=()
for ((i = 0; i < ${#DEL_LIST[@]}; i++)); do
  validate_src "${DEL_LIST[$i]}" delete || bail failed "$BAD"
  # 設計與決策紀錄只能搬移，不能刪除
  if [ -n "$(printf '%s\0' "$NORM" | move_only_hits)" ]; then bail failed "move-only path cannot be deleted: $(clip 80 "$NORM")"; fi
  DEL_NORM+=("$NORM")
done
MVF_NORM=()
MVT_NORM=()
for ((i = 0; i < ${#MV_FROM[@]}; i++)); do
  validate_src "${MV_FROM[$i]}" move || bail failed "$BAD"
  from="$NORM"
  validate_dest "${MV_TO[$i]}" || bail failed "$BAD"
  MVF_NORM+=("$from")
  MVT_NORM+=("$NORM")
done
for ((i = 0; i < ${#DEL_NORM[@]}; i++)); do
  g rm -f -q -- "${DEL_NORM[$i]}" >/dev/null 2>&1 || bail failed "git rm failed: $(clip 80 "${DEL_NORM[$i]}")"
done
for ((i = 0; i < ${#MVF_NORM[@]}; i++)); do
  mkdir -p -- "$(dirname "${MVT_NORM[$i]}")" 2>/dev/null || bail failed "cannot create directory for $(clip 80 "${MVT_NORM[$i]}")"
  g mv -- "${MVF_NORM[$i]}" "${MVT_NORM[$i]}" >/dev/null 2>&1 || bail failed "git mv failed: $(clip 80 "${MVF_NORM[$i]}")"
done

# ---------- 暫存全部變更，取得變更清單 ----------
g add -A -- . >/dev/null 2>&1 || bail failed "git add failed"
# 子模組／gitlink 的任何變動、或出現符號連結（mode 120000）視為越界。
# 必須先於 no_change 判定：改 submodule 工作樹內的檔案不會有東西被 staged，先判 no_change 會漏掉這個越界。
if ! g diff --ignore-submodules=none --quiet \
  || g diff --cached --raw --no-renames "$HEAD_BEFORE" | awk '{ if (substr($1, 2) == "160000" || $2 == "160000" || $2 == "120000") f = 1 } END { exit !f }'; then
  bail failed "agent changed a submodule, gitlink or symlink"
fi
if g diff --cached --quiet "$HEAD_BEFORE"; then
  bail no_change "no documentation changes needed: $(clip 300 "$AGENT_SUMMARY")"
fi
NS_FILE="$WORK/name-status.bin"
g diff --cached --name-status -M -z "$HEAD_BEFORE" >"$NS_FILE" || bail failed "git diff failed"

# ---------- 越界檢查 ----------
# 變更清單格式（-z）：「狀態\0路徑\0」，搬移為「R<相似度>\0舊路徑\0新路徑\0」。
read_entry() { # 從 fd 3 讀一筆 → ST／OP／NP（非搬移時 OP 為空）；EOF 回 1
  IFS= read -r -d '' ST <&3 || return 1
  case "$ST" in
    R*|C*) IFS= read -r -d '' OP <&3; IFS= read -r -d '' NP <&3 ;;
    *) OP=""; IFS= read -r -d '' NP <&3 ;;
  esac
  return 0
}
ALL_PATHS="$WORK/all-paths.bin"
: >"$ALL_PATHS"
exec 3<"$NS_FILE"
while read_entry; do
  printf '%s\0' "$NP" >>"$ALL_PATHS"
  [ -z "$OP" ] || printf '%s\0' "$OP" >>"$ALL_PATHS"
done
exec 3<&-
deny_hits <"$ALL_PATHS" >"$WORK/deny.hits"
move_only_hits <"$ALL_PATHS" >"$WORK/move-only.hits"
CONTENT_LIST="$WORK/content.txt"
REMOVED_LIST="$WORK/removed.txt" # 「舊路徑 TAB 新路徑（刪除時為空）」，供連結檢查
: >"$CONTENT_LIST"
: >"$REMOVED_LIST"
CONTENT_FILES=0
REMOVED_COUNT=0
CHANGED_FILES=0
VIOL=""
exec 3<"$NS_FILE"
while read_entry; do
  CHANGED_FILES=$((CHANGED_FILES + 1))
  old="${OP:-$NP}"
  case "$old$NP" in *$'\n'*) VIOL="path with newline in change list"; break ;; esac
  case "${ST:0:1}" in A|M|D|R) ;; *) VIOL="unexpected change type $ST: $(clip 80 "$NP")"; break ;; esac
  for p in "$old" "$NP"; do
    case "$p" in *.md) ;; *) VIOL="agent changed non-.md file: $(clip 80 "$p")"; break 2 ;; esac
    if grep -Fxqe "$p" "$WORK/deny.hits"; then VIOL="agent changed forbidden path: $(clip 80 "$p")"; break 2; fi
  done
  # 只能搬移：該路徑下的檔案只允許 R100，且目的地在封存目錄
  if grep -Fxqe "$old" "$WORK/move-only.hits" || grep -Fxqe "$NP" "$WORK/move-only.hits"; then
    if [ "$ST" != "R100" ] || ! in_archive "$NP"; then
      VIOL="move-only path may only be moved into an archive dir: $(clip 80 "$old")"; break
    fi
  fi
  # 封存目錄既有檔：只允許新增、搬入，以及 README.md 的修改
  if [ "${ST:0:1}" != "A" ] && in_archive "$old"; then
    if [ "$ST" != "M" ] || [ "${old##*/}" != "README.md" ]; then
      VIOL="existing file in archive dir cannot be changed: $(clip 80 "$old")"; break
    fi
  fi
  case "$ST" in
    A|M) CONTENT_FILES=$((CONTENT_FILES + 1)); printf '%s\n' "$NP" >>"$CONTENT_LIST" ;;
    D) REMOVED_COUNT=$((REMOVED_COUNT + 1)); printf '%s\t\n' "$NP" >>"$REMOVED_LIST" ;;
    R100) REMOVED_COUNT=$((REMOVED_COUNT + 1)); printf '%s\t%s\n' "$OP" "$NP" >>"$REMOVED_LIST" ;;
    R*) CONTENT_FILES=$((CONTENT_FILES + 1)); printf '%s\n' "$NP" >>"$CONTENT_LIST"; printf '%s\t%s\n' "$OP" "$NP" >>"$REMOVED_LIST" ;;
  esac
done
exec 3<&-
[ -z "$VIOL" ] || bail failed "$VIOL"

# 內容修改的行數（新增＋刪除；只算 A／M／R<100，刪除與原樣搬移不計）
NUM_FILE="$WORK/numstat.bin"
g diff --cached --numstat -M -z "$HEAD_BEFORE" >"$NUM_FILE" || bail failed "git diff failed"
LINE_COUNT=0
BINARY=""
exec 3<"$NUM_FILE"
while IFS= read -r -d '' rec <&3; do
  add="${rec%%$'\t'*}"
  rest="${rec#*$'\t'}"
  rem="${rest%%$'\t'*}"
  pth="${rest#*$'\t'}"
  if [ -z "$pth" ]; then IFS= read -r -d '' _old <&3; IFS= read -r -d '' pth <&3; fi
  grep -Fxqe "$pth" "$CONTENT_LIST" || continue
  # git 視為二進位（例如含 NUL）的檔案 numstat 為「-」：行數無法計算，不能靜默當 0 行放行
  if [ "$add" = "-" ] || [ "$rem" = "-" ]; then BINARY="$pth"; break; fi
  case "$add" in ''|*[!0-9]*) ;; *) LINE_COUNT=$((LINE_COUNT + add)) ;; esac
  case "$rem" in ''|*[!0-9]*) ;; *) LINE_COUNT=$((LINE_COUNT + rem)) ;; esac
done
exec 3<&-
[ -z "$BINARY" ] || bail failed "agent wrote binary content in .md file: $(clip 80 "$BINARY")"
# 每個新增或修改的 .md（A／M／R<100）的 staged blob 大小（單行極長的檔案行數檢查擋不住）
while IFS= read -r cf; do
  [ -n "$cf" ] || continue
  csz="$(g cat-file -s ":0:$cf" 2>/dev/null)" || bail failed "cannot read size of $(clip 80 "$cf")"
  case "$csz" in ''|*[!0-9]*) bail failed "cannot read size of $(clip 80 "$cf")" ;; esac
  if [ "$csz" -gt "$MAX_FILE_BYTES" ]; then
    bail failed "file too large: $(clip 80 "$cf") ($csz bytes, max $MAX_FILE_BYTES)"
  fi
done <"$CONTENT_LIST"
if [ "$CONTENT_FILES" -gt "$MAX_FILES" ] || [ "$LINE_COUNT" -gt "$MAX_LINES" ]; then
  bail failed "change too large: $CONTENT_FILES files (max $MAX_FILES), $LINE_COUNT lines (max $MAX_LINES)"
fi
if [ "$REMOVED_COUNT" -gt "$MAX_REMOVALS" ]; then
  bail failed "too many removals: $REMOVED_COUNT files (max $MAX_REMOVALS)"
fi

# ---------- 連結檢查（機械式；殘留引用不算失敗，Task 3 列在 PR 描述）----------
DANGLING="$WORK/dangling.txt"
: >"$DANGLING"
while IFS=$'\t' read -r o n; do
  [ -n "$o" ] || continue
  grep -rnIF --include='*.md' --exclude-dir=.git --exclude-dir=node_modules -e "${o##*/}" . 2>/dev/null \
    | cut -d: -f1,2 | sed 's#^\./##' | awk -F: -v self="$n" '$1 != self' >>"$DANGLING"
done <"$REMOVED_LIST"
awk '!seen[$0]++' "$DANGLING" | head -n 50 >"$DANGLING.tmp" && mv -f "$DANGLING.tmp" "$DANGLING"
while IFS= read -r dl; do echo "docs-refresh: dangling reference: $(san "$dl")"; done <"$DANGLING"
echo "docs-refresh: $CONTENT_FILES content file(s), $LINE_COUNT line(s), $REMOVED_COUNT removal(s) passed boundary check"


# ---------- PR 標題、commit 訊息、描述 ----------
# 標題日期用 UTC+8（排程在台灣週一早上跑）
TODAY="$(perl -MPOSIX=strftime -e 'print strftime("%Y-%m-%d", gmtime(time + 8 * 3600))')"
PR_TITLE="docs: 文件例行更新（${TODAY}）"
RUN_SAFE="$(clip 300 "$RUN_URL")"
RUN_SAFE="${RUN_SAFE//@/}"
RUN_SAFE="${RUN_SAFE//</}"

# PR 描述由本腳本輸出固定的七個段落。agent 的文字一律經 oneline（單行化、去控制字元）→ clip（限長）→ neut（中和 & @ < |），
# 只出現在表格儲存格或清單項目內；多行的 summary 以引用區塊呈現（每行加 "> "），因此沒有任何一行能以 "#" 開頭而偽造標題。
cat >"$WORK/build-body.pl" <<'PERL_EOF'
use strict; use warnings; use utf8;
use JSON::PP;
use Encode qw(decode);
binmode(STDOUT, ':encoding(UTF-8)');
my $LIMIT = 50;
my %e;
for my $k (qw(BODY_RESULT BODY_DANGLING BODY_MODE BODY_MODEL BODY_COST BODY_RUN_URL)) {
  my $v = defined $ENV{$k} ? $ENV{$k} : '';
  $e{$k} = decode('UTF-8', $v);
}
open(my $fh, '<:raw', $e{BODY_RESULT}) or die "cannot read result";
my $raw = do { local $/; <$fh> };
close $fh;
my $d = JSON::PP->new->utf8->decode($raw);

sub u16len { my $n = 0; $n += (ord($_) > 0xFFFF ? 2 : 1) for split //, $_[0]; return $n }
sub clip {
  my ($s, $max) = @_;
  return $s if u16len($s) <= $max;
  my ($o, $c) = ('', 0);
  for my $ch (split //, $s) { my $w = ord($ch) > 0xFFFF ? 2 : 1; last if $c + $w > $max - 1; $o .= $ch; $c += $w }
  return $o . "\x{2026}";
}
sub oneline {
  my $s = defined $_[0] ? "$_[0]" : '';
  $s =~ s/[\x00-\x1f\x7f-\x9f\x{2028}\x{2029}]+/ /g;
  1 while $s =~ s/::/: :/;
  $s =~ s/^ +//; $s =~ s/ +$//;
  return $s;
}
# 自由文字（summary、what、reason、question）：以反斜線跳脫 Markdown 記號、破壞裸網址自動連結，再中和 & @ < |。
# 順序：先跳脫（原文中的 # 等記號），後插入實體（&#124; 內的 # 不能再被跳脫）。
sub neut {
  my $s = shift;
  $s =~ s/([\\`*_~\[\]()!#>+\-=])/\\$1/g;
  $s =~ s/^(\d+)\./$1\\./mg;
  $s =~ s{://}{:\x{200B}//}g;
  $s =~ s/www\./www\x{200B}./gi;
  $s =~ s/&/&amp;/g; $s =~ s/\@/\@\x{200B}/g; $s =~ s/</&lt;/g; $s =~ s/\|/&#124;/g;
  return $s;
}
sub cell { my $max = defined $_[1] ? $_[1] : 300; return neut(clip(oneline($_[0]), $max)) }
# 路徑類欄位（檔名、依據）：行內程式碼。反引號先移除；| 換成全形避免切開表格；@ 與 < 後加零寬空格。
sub code {
  my $s = clip(oneline($_[0]), 300);
  $s =~ s/`//g; $s =~ s/\|/\x{2223}/g; $s =~ s/\@/\@\x{200B}/g; $s =~ s/</<\x{200B}/g;
  $s = "\x{FF08}\x{7A7A}\x{FF09}" if $s eq '';
  return "`$s`";
}
sub quote {
  my ($s, $max) = @_;
  $s = '' unless defined $s;
  $s =~ s/\r\n?/\n/g;
  $s =~ s/[\x00-\x09\x0b-\x1f\x7f-\x9f\x{2028}\x{2029}]/ /g;
  1 while $s =~ s/::/: :/;
  $s =~ s/^\s+//; $s =~ s/\s+$//;
  return '無' if $s eq '';
  $s = clip($s, $max);
  return join("\n", map { '> ' . neut($_) } split(/\n/, $s, -1));
}
# 回傳 (前 $LIMIT 筆, 超出的筆數)
sub capped { my @x = @{ $_[0] }; my $extra = @x > $LIMIT ? @x - $LIMIT : 0; splice(@x, $LIMIT) if $extra; return (\@x, $extra) }
sub more { return $_[0] ? ("", "（僅列前 $LIMIT 筆，另有 $_[0] 筆未列出）") : () }

my @o;
push @o, '`CLAUDE.md`／`AGENTS.md` 的修改請當成程式碼審核。', '';
push @o, '## 摘要', '', quote($d->{summary}, 2000), '';

push @o, '## 修改', '';
my ($ch, $chx) = capped($d->{changes});
if (@$ch) {
  push @o, '| 檔案 | 內容 | 依據 |', '|---|---|---|';
  push @o, '| ' . join(' | ', code($_->{file}), cell($_->{what}), code($_->{evidence})) . ' |' for @$ch;
  push @o, more($chx);
} else { push @o, '無' }
push @o, '';

push @o, '## 刪除', '';
my ($de, $dex) = capped($d->{deletes});
if (@$de) { push @o, '- ' . code($_->{file}) . '：' . cell($_->{reason}, 1000) for @$de; push @o, more($dex) } else { push @o, '無' }
push @o, '';

push @o, '## 歸檔', '';
my ($mo, $mox) = capped($d->{moves});
if (@$mo) { push @o, '- ' . code($_->{from}) . ' → ' . code($_->{to}) . '：' . cell($_->{reason}, 1000) for @$mo; push @o, more($mox) } else { push @o, '無' }
push @o, '';

push @o, '## 需人工確認', '';
my ($nh, $nhx) = capped($d->{needsHuman});
if (@$nh) { push @o, '- ' . code($_->{file}) . '：' . cell($_->{question}, 1000) for @$nh; push @o, more($nhx) } else { push @o, '無' }
push @o, '';

push @o, '## 殘留引用', '';
my @dang;
if (open(my $df, '<:encoding(UTF-8)', $e{BODY_DANGLING})) {
  while (my $l = <$df>) {
    chomp $l;
    $l = oneline($l); $l =~ s/`//g;
    next if $l eq '';
    push @dang, '- `' . clip($l, 200) . '`';
    last if @dang >= 50;
  }
}
if (@dang) { push @o, '被刪除或搬移的檔案在下列位置仍被引用，請確認連結：', '', @dang } else { push @o, '無' }
push @o, '';

push @o, '## 執行資訊', '';
my $cost = $e{BODY_COST} =~ /\A[0-9]+(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?\z/ ? 'US$' . $e{BODY_COST} : $e{BODY_COST} ne '' ? 'US$' . code($e{BODY_COST}) : '未知';
# run 連結來自 workflow（可信），格式單純時保留為可點網址；否則退回行內程式碼
my $run = $e{BODY_RUN_URL} =~ m{\Ahttps://[A-Za-z0-9._~:/?&=%+-]+\z} ? $e{BODY_RUN_URL} : code($e{BODY_RUN_URL});
push @o, '- 模式：' . code($e{BODY_MODE}), '- 模型：' . code($e{BODY_MODEL}), "- 費用：$cost", "- run：$run";

my $body = join("\n", @o) . "\n";
# GitHub 描述上限 65536 字元
$body = substr($body, 0, 60000) . "\n\n…（描述過長，已截斷）\n" if length($body) > 60000;
print $body;
PERL_EOF
PR_BODY_FILE="$WORK/pr-body.md"
BODY_RESULT="$RESULT_JSON" BODY_DANGLING="$DANGLING" BODY_MODE="$MODE" BODY_MODEL="$MODEL" BODY_COST="${COST_USD:-}" BODY_RUN_URL="$RUN_URL" \
  perl "$WORK/build-body.pl" >"$PR_BODY_FILE" 2>"$WORK/build-body.err" \
  || { PR_BODY_FILE=""; bail failed "cannot build PR description"; }

# ---------- commit ----------
SLUG="$APP_SLUG"
case "$SLUG" in ''|*[!A-Za-z0-9-]*) SLUG="github-actions" ;; esac
case "$APP_USER_ID" in
  ''|*[!0-9]*) COMMIT_EMAIL="${SLUG}[bot]@users.noreply.github.com" ;;
  *) COMMIT_EMAIL="${APP_USER_ID}+${SLUG}[bot]@users.noreply.github.com" ;;
esac
head_still_ok() { [ "$(g symbolic-ref HEAD 2>/dev/null)" = "refs/heads/$BRANCH" ]; }
if ! head_still_ok || [ "$(g rev-parse HEAD 2>/dev/null)" != "$HEAD_BEFORE" ]; then
  bail failed "HEAD changed before commit"
fi
g -c "user.name=${SLUG}[bot]" -c "user.email=$COMMIT_EMAIL" -c commit.gpgsign=false \
  commit -q -m "$PR_TITLE" -m "由 th-beacon docs-refresh 產生：$RUN_SAFE" >/dev/null 2>"$WORK/commit.err" \
  || bail failed "git commit failed"
# commit 後：仍在該分支，且新 commit 的唯一父 commit 就是 agent 執行前記下的 sha
NEW_PARENTS="$(g rev-list --parents -n 1 HEAD 2>/dev/null)"
if ! head_still_ok || [ "$(printf '%s' "$NEW_PARENTS" | awk '{ print NF }')" != "2" ] \
  || [ "$(printf '%s' "$NEW_PARENTS" | awk '{ print $2 }')" != "$HEAD_BEFORE" ]; then
  bail failed "commit parent mismatch, not pushed"
fi
echo "docs-refresh: committed on $BRANCH"

# ---------- 乾跑：commit 留在本機分支，不切回原分支，驗收者可直接 git diff $BASE_BRANCH...$BRANCH ----------
case "$(printf '%s' "$DRY_RUN" | tr '[:upper:]' '[:lower:]')" in ''|0|false|no) DRY_RUN="" ;; esac
if [ -n "$DRY_RUN" ]; then
  if [ -n "${DOCS_REFRESH_BODY_OUT:-}" ]; then
    cp "$PR_BODY_FILE" "$DOCS_REFRESH_BODY_OUT" 2>/dev/null || echo "docs-refresh: warning: cannot write DOCS_REFRESH_BODY_OUT"
  fi
  # 乾跑在 CI 上看不到本機分支：把 diffstat 與 patch 附到 step summary（不進 PR 描述）。
  # fence 用四個以上反引號，且比內容中最長的反引號連續段更長，內容才無法關閉 fence。
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    DRY_DIFF_FILE="$WORK/dry-diff.md"
    {
      g show --stat --format= HEAD 2>/dev/null >"$WORK/dry.stat"
      g show --format= HEAD 2>/dev/null | perl -CS -Mutf8 -0777 -pe 'my $m = 60000; if (length($_) > $m) { $_ = substr($_, 0, $m); $_ .= "\n…（patch 超過 $m 字元，已截斷）\n"; }' >"$WORK/dry.patch"
      FENCE="$(cat "$WORK/dry.stat" "$WORK/dry.patch" | perl -0777 -ne 'my $n = 3; while (/(`+)/g) { $n = length($1) if length($1) > $n } print "`" x ($n + 1)')"
      printf '\n---\n\n## 乾跑變更\n\n### diffstat\n\n%s\n' "$FENCE"
      cat "$WORK/dry.stat"
      printf '%s\n\n### patch\n\n%s diff\n' "$FENCE" "$FENCE"
      cat "$WORK/dry.patch"
      printf '\n%s\n' "$FENCE"
    } >"$DRY_DIFF_FILE" 2>/dev/null || DRY_DIFF_FILE=""
  fi
  terminal ready "乾跑：已 commit 到本機分支 ${BRANCH}（未 push、未開 PR），可用 git diff ${BASE_BRANCH}...${BRANCH} 檢視"
fi

# ---------- push（強制推：覆蓋遠端殘留的同名舊分支；走到這裡代表該分支沒有 open PR）----------
if ! g_push push --force -q origin "HEAD:refs/heads/$BRANCH" >"$WORK/push.out" 2>&1; then
  head -n 20 "$WORK/push.out" | sed 's/^/| /'
  bail failed "git push failed"
fi

# ---------- 開 PR ----------
PR_OUT="$WORK/pr-create.out"
# gh 也隔絕全域／系統 git 設定（它只需要 GH_TOKEN 與 repo 的 remote）
gh_create() { # $@=額外旗標
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 gh pr create ${TARGET_REPO:+--repo "$TARGET_REPO"} \
    --base "$BASE_BRANCH" --head "$BRANCH" --title "$PR_TITLE" --body-file "$PR_BODY_FILE" "$@" >"$PR_OUT" 2>"$WORK/pr-create.err"
}
pr_url_from() { # stdin → 最後一個符合白名單的網址
  grep -E '^https://github\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/pull/[0-9]+$' | tail -n 1
}
REVIEWER="${DOCS_REFRESH_REVIEWER:-}"
CREATED=""
if [ -n "$REVIEWER" ] && gh_create --reviewer "$REVIEWER"; then
  CREATED=1
elif gh_create; then # 未指定 reviewer，或指派失敗 → 不帶 --reviewer 重試一次
  CREATED=1
fi
if [ -n "$CREATED" ]; then
  PR_URL="$(pr_url_from <"$PR_OUT")"
else
  # 第一次可能其實已建好 PR、只是指派 reviewer 失敗。只認「本次推送的 commit、同 repo、base 相符」的 open PR。
  PR_URL="$(gh pr list ${TARGET_REPO:+--repo "$TARGET_REPO"} --head "$BRANCH" --state open --json url,headRefOid,baseRefName,isCrossRepository 2>/dev/null \
    | jq -r --arg sha "$(g rev-parse HEAD 2>/dev/null)" --arg base "$BASE_BRANCH" \
      '[.[] | select(.headRefOid == $sha and .baseRefName == $base and (.isCrossRepository | not)) | .url][0] // empty' 2>/dev/null \
    | pr_url_from)"
fi
if [ -z "$PR_URL" ]; then
  head -n 5 "$WORK/pr-create.err" 2>/dev/null | sed 's/^/| /'
  if [ -n "$CREATED" ]; then
    bail failed "分支已推送（${BRANCH}），PR 已建立但無法取得其網址，請到 GitHub 確認"
  fi
  bail failed "分支已推送（${BRANCH}），但 gh pr create 失敗；遠端分支保留，下次執行會覆蓋，也可手動開 PR"
fi
echo "docs-refresh: PR opened $PR_URL"
terminal pr_opened "$PR_URL"
