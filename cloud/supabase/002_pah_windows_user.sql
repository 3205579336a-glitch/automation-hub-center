begin;

-- Legacy events stay unattributed. The ingestion API binds new events to a
-- vetted enrollment; no employee identifier is accepted in the event body.
alter table public.pah_usage_events add column if not exists windows_user_id text
  check (windows_user_id is null or (windows_user_id ~ '^[A-Z][A-Z0-9]{3,19}$' and windows_user_id ~ '[0-9]'));

create index if not exists pah_usage_windows_user_idx on public.pah_usage_events (windows_user_id, completed_at)
  where windows_user_id is not null;

create or replace view public.pah_usage_scored with (security_invoker = true) as
select (completed_at at time zone 'Asia/Shanghai')::date as report_day,
  windows_user_id, operation, action, app_version, status, duration_ms,
  succeeded, failed, skipped, saved_date_fields, error_code,
  case when status in ('Success', 'Partial') and succeeded > 0
       and error_code is distinct from 'SAP_SAVE_UNVERIFIED' then
    case
      when operation = 'create-rfq' then succeeded::bigint * 2100000
      when operation in ('me12-batch', 'me01-source-list', 'apqp-plan-closure', 'mpp-cancel') then succeeded::bigint * 300000
      when operation = 'apqp-date-management' and action = 'update'
           and saved_date_fields between succeeded and succeeded * 4 then saved_date_fields::bigint * 60000
      else 0
    end
  else 0 end as manual_ms
from public.pah_usage_events;

create or replace view public.pah_usage_daily with (security_invoker = true) as
select report_day, operation, action, app_version,
  count(*) as runs,
  count(*) filter (where status = 'Failed') as failed_runs,
  count(*) filter (where status = 'Partial') as partial_runs,
  count(*) filter (where status = 'Cancelled') as cancelled_runs,
  sum(succeeded) as succeeded_units, sum(failed) as failed_units, sum(skipped) as skipped_units,
  sum(saved_date_fields) as saved_date_fields, sum(manual_ms) as estimated_manual_ms,
  sum(case when manual_ms > 0 then duration_ms else 0 end) as included_automation_ms
from public.pah_usage_scored
group by 1, 2, 3, 4;

create or replace view public.pah_usage_by_user_daily with (security_invoker = true) as
select report_day, windows_user_id, operation, action, app_version,
  count(*) as runs,
  count(*) filter (where status = 'Failed') as failed_runs,
  count(*) filter (where status = 'Partial') as partial_runs,
  count(*) filter (where status = 'Cancelled') as cancelled_runs,
  sum(succeeded) as succeeded_units, sum(failed) as failed_units, sum(skipped) as skipped_units,
  sum(saved_date_fields) as saved_date_fields, sum(manual_ms) as estimated_manual_ms,
  sum(case when manual_ms > 0 then duration_ms else 0 end) as included_automation_ms
from public.pah_usage_scored
where windows_user_id is not null
group by 1, 2, 3, 4, 5;

create or replace view public.pah_usage_user_errors_daily with (security_invoker = true) as
select report_day, windows_user_id, operation, action, app_version, error_code,
  count(*) as affected_runs, sum(failed) as failed_units
from public.pah_usage_scored
where windows_user_id is not null and error_code is not null
group by 1, 2, 3, 4, 5, 6;

revoke all on table public.pah_usage_scored, public.pah_usage_daily, public.pah_usage_by_user_daily,
  public.pah_usage_user_errors_daily from public, anon, authenticated, service_role;

commit;
