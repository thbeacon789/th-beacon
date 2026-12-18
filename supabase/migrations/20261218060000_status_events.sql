-- 狀態歷程：issue 與資安發現每一次狀態變更各記一列（從什麼到什麼、誰、何時）。
-- 由 trigger 寫入而非應用程式：dashboard、Discord 按鈕、輪詢／心跳自動恢復、錯誤復發重開、
-- 資安掃描的自動重開與自動解決，全部經同一個出口，且與狀態變更在同一筆交易內，不會漏記。
-- actor 為 null 代表系統自動轉換。

-- issues 原本只有 acknowledged_by／resolved_by，ignored 與人工重開沒有欄位可記。
-- transitionIssueStatus 每次轉換都會寫這一欄（系統轉換寫 null）。
alter table public.issues add column status_changed_by text;

create table public.issue_status_events (
  id uuid primary key default gen_random_uuid(),
  issue_id uuid not null references public.issues(id) on delete cascade,
  from_status text not null check (from_status in ('open','acknowledged','resolved','ignored')),
  to_status text not null check (to_status in ('open','acknowledged','resolved','ignored')),
  actor text,
  created_at timestamptz not null default now()
);
create index issue_status_events_issue_created_idx on public.issue_status_events (issue_id, created_at);
alter table public.issue_status_events enable row level security;

create table public.security_finding_status_events (
  id uuid primary key default gen_random_uuid(),
  finding_id uuid not null references public.security_findings(id) on delete cascade,
  from_status text not null check (from_status in ('open','resolved','ignored')),
  to_status text not null check (to_status in ('open','resolved','ignored')),
  actor text,
  created_at timestamptz not null default now()
);
create index security_finding_status_events_finding_created_idx on public.security_finding_status_events (finding_id, created_at);
alter table public.security_finding_status_events enable row level security;

-- BEFORE：錯誤復發（upsert_issue_with_event 把 resolved 改回 open）不經 transitionIssueStatus，
-- 不會寫 status_changed_by，欄位裡留著的是上一位操作者。復發是唯一會遞增 reopen_count 的路徑，
-- 以此辨識並把操作者清為 null（系統），避免把復發記到上次按 Close 的人頭上。
create function public.record_issue_status_event()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.reopen_count is distinct from old.reopen_count then
    new.status_changed_by := null;
  end if;
  insert into public.issue_status_events (issue_id, from_status, to_status, actor)
  values (new.id, old.status, new.status, new.status_changed_by);
  return new;
end;
$$;

create trigger issues_record_status_event
  before update of status on public.issues
  for each row
  when (old.status is distinct from new.status)
  execute function public.record_issue_status_event();

-- security_findings 每次狀態變更都同時寫 status_changed_by（系統寫 'system'）。
-- 時間用寫入當下（created_at 預設值）而非 status_changed_at：掃描的 status_changed_at 是掃描開始時間，
-- 掃描若晚於人工操作才送達，以它排序會讓歷程順序與實際發生順序相反。
create function public.record_security_finding_status_event()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  insert into public.security_finding_status_events (finding_id, from_status, to_status, actor)
  values (new.id, old.status, new.status, nullif(new.status_changed_by, 'system'));
  return null;
end;
$$;

create trigger security_findings_record_status_event
  after update of status on public.security_findings
  for each row
  when (old.status is distinct from new.status)
  execute function public.record_security_finding_status_event();

revoke execute on function public.record_issue_status_event() from public, anon, authenticated;
revoke execute on function public.record_security_finding_status_event() from public, anon, authenticated;
