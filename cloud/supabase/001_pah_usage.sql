begin;

create table if not exists public.pah_usage_events (
  event_id uuid primary key,
  schema_version smallint not null check (schema_version = 1),
  app_version text not null,
  completed_at timestamptz not null,
  received_at timestamptz not null default now(),
  operation text not null,
  action text not null,
  status text not null check (status in ('Success', 'Partial', 'Failed', 'Cancelled')),
  duration_ms integer not null check (duration_ms between 0 and 604800000),
  succeeded integer not null check (succeeded between 0 and 100000),
  failed integer not null check (failed between 0 and 100000),
  skipped integer not null check (skipped between 0 and 100000),
  saved_date_fields integer not null check (saved_date_fields between 0 and 100000),
  error_code text
);

create index if not exists pah_usage_completed_idx on public.pah_usage_events (completed_at);
alter table public.pah_usage_events enable row level security;
revoke all on table public.pah_usage_events from public, anon, authenticated, service_role;
grant insert, select on table public.pah_usage_events to service_role;

-- Estimate only. Exclude unconfirmed, cancelled and failed runs, and subtract
-- the full time spent in each included batch, not time per successful row.
create or replace view public.pah_usage_daily with (security_invoker = true) as
with scored as (
  select *,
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
  from public.pah_usage_events
)
select (completed_at at time zone 'Asia/Shanghai')::date as report_day, operation, action, app_version,
  count(*) as runs,
  count(*) filter (where status = 'Failed') as failed_runs,
  count(*) filter (where status = 'Partial') as partial_runs,
  count(*) filter (where status = 'Cancelled') as cancelled_runs,
  sum(succeeded) as succeeded_units, sum(failed) as failed_units, sum(skipped) as skipped_units,
  sum(saved_date_fields) as saved_date_fields, sum(manual_ms) as estimated_manual_ms,
  sum(case when manual_ms > 0 then duration_ms else 0 end) as included_automation_ms
from scored
group by 1, 2, 3, 4;

create or replace view public.pah_usage_errors_daily with (security_invoker = true) as
select (completed_at at time zone 'Asia/Shanghai')::date as report_day, operation, action, app_version,
  error_code, count(*) as affected_runs, sum(failed) as failed_units
from public.pah_usage_events
where error_code is not null
group by 1, 2, 3, 4, 5;

revoke all on table public.pah_usage_daily, public.pah_usage_errors_daily from public, anon, authenticated, service_role;
commit;
