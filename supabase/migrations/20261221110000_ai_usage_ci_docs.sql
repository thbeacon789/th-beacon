-- ai_usage.source 新增 ci_docs（docs-refresh 每週文件更新的花費）。
alter table public.ai_usage drop constraint ai_usage_source_check;
alter table public.ai_usage
  add constraint ai_usage_source_check
  check (source in ('server_triage','ci_diagnosis','ci_pr','ci_security','ci_docs'));
