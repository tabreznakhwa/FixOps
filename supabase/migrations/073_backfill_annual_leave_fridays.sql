-- Migration 070 changes future approvals, but approved annual leave that already
-- existed kept its old Friday-excluding attendance rows and requested_days.
-- Backfill those missing Fridays for unprocessed payroll months only. Existing
-- worked Friday attendance, public holidays, and processed payroll snapshots are
-- never overwritten.

do $$
declare
  v_previous_bypass text := coalesce(
    current_setting('fixops.allow_leave_attendance_write', true),
    ''
  );
begin
  lock table public.salary_runs in share row exclusive mode;
  lock table public.leave_applications in share row exclusive mode;
  lock table public.attendance in share row exclusive mode;

  perform set_config('fixops.allow_leave_attendance_write', 'true', true);

  -- Fail rather than silently changing a partial subset if an approved annual-
  -- leave Friday already has unrelated attendance in an unprocessed month.
  if exists (
    select 1
    from public.leave_applications application
    cross join lateral generate_series(
      application.start_date,
      application.end_date,
      interval '1 day'
    ) as leave_day
    join public.attendance existing
      on existing.organization_id = application.organization_id
     and existing.staff_id = application.staff_id
     and existing.date = leave_day::date
    where application.status = 'approved'
      and application.leave_type = 'annual_leave'
      and extract(isodow from leave_day) = 5
      and existing.leave_application_id is distinct from application.id
      and not exists (
        select 1
        from public.attendance holiday
        where holiday.organization_id = application.organization_id
          and holiday.date = leave_day::date
          and holiday.is_public_holiday
      )
      and not exists (
        select 1
        from public.salary_runs run
        where run.organization_id = application.organization_id
          and run.salary_year = extract(year from leave_day)::integer
          and run.salary_month = extract(month from leave_day)::integer
      )
  ) then
    raise exception 'An approved annual-leave Friday has conflicting attendance; resolve it before backfill';
  end if;

  insert into public.attendance (
    organization_id,
    staff_id,
    date,
    check_in,
    check_out,
    hours_worked,
    overtime_hours,
    status,
    notes,
    is_public_holiday,
    friday_ot_amount,
    created_by,
    leave_application_id,
    annual_leave_paid_snapshot
  )
  select
    application.organization_id,
    application.staff_id,
    leave_day::date,
    null,
    null,
    0,
    0,
    'unpaid_leave',
    'Approved annual leave',
    false,
    0,
    application.reviewed_by,
    application.id,
    false
  from public.leave_applications application
  cross join lateral generate_series(
    application.start_date,
    application.end_date,
    interval '1 day'
  ) as leave_day
  where application.status = 'approved'
    and application.leave_type = 'annual_leave'
    and extract(isodow from leave_day) = 5
    and not exists (
      select 1
      from public.attendance holiday
      where holiday.organization_id = application.organization_id
        and holiday.date = leave_day::date
        and holiday.is_public_holiday
    )
    and not exists (
      select 1
      from public.salary_runs run
      where run.organization_id = application.organization_id
        and run.salary_year = extract(year from leave_day)::integer
        and run.salary_month = extract(month from leave_day)::integer
    )
    and not exists (
      select 1
      from public.attendance existing
      where existing.organization_id = application.organization_id
        and existing.staff_id = application.staff_id
        and existing.date = leave_day::date
    );

  update public.leave_applications application
  set requested_days = materialized.day_count,
      updated_at = now()
  from (
    select attendance_row.leave_application_id,
           count(*)::integer as day_count
    from public.attendance attendance_row
    join public.leave_applications approved
      on approved.id = attendance_row.leave_application_id
     and approved.organization_id = attendance_row.organization_id
     and approved.staff_id = attendance_row.staff_id
    where approved.status = 'approved'
      and approved.leave_type = 'annual_leave'
    group by attendance_row.leave_application_id
  ) materialized
  where application.id = materialized.leave_application_id
    and application.requested_days is distinct from materialized.day_count;

  perform set_config(
    'fixops.allow_leave_attendance_write',
    v_previous_bypass,
    true
  );
exception
  when others then
    perform set_config(
      'fixops.allow_leave_attendance_write',
      v_previous_bypass,
      true
    );
    raise;
end;
$$;
