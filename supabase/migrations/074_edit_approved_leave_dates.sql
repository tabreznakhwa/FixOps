-- Owner/Admin may correct dates on an approved leave application before payroll
-- is processed. Rebuild the managed attendance atomically so payroll inputs and
-- requested_days always match the corrected range.

create or replace function public.edit_approved_leave_dates(
  p_application_id uuid,
  p_org_id uuid,
  p_editor_id uuid,
  p_start_date date,
  p_end_date date,
  p_review_note text default null
)
returns public.leave_applications
language plpgsql
security definer
set search_path = public
as $$
declare
  v_request public.leave_applications%rowtype;
  v_joining_date date;
  v_date date;
  v_dates date[];
  v_status text;
  v_existing public.attendance%rowtype;
  v_conflicts text[] := array[]::text[];
  v_previous_bypass text := coalesce(
    current_setting('fixops.allow_leave_attendance_write', true),
    ''
  );
begin
  if p_application_id is null or p_org_id is null or p_editor_id is null then
    raise exception 'Unauthorized';
  end if;
  if p_start_date is null or p_end_date is null or p_end_date < p_start_date then
    raise exception 'Enter a valid leave date range';
  end if;
  if p_end_date - p_start_date > 365 then
    raise exception 'A leave application cannot span more than 366 calendar days';
  end if;
  if p_review_note is not null and char_length(p_review_note) > 1000 then
    raise exception 'Review note must be 1,000 characters or fewer';
  end if;
  if not exists (
    select 1 from public.users
    where id = p_editor_id
      and organization_id = p_org_id
      and status = 'active'
      and role in ('owner', 'admin')
  ) then
    raise exception 'Only an owner or admin can edit approved leave dates';
  end if;

  -- Lock every month touched by either the current or replacement range before
  -- taking attendance/staff locks, matching all leave/payroll lock ordering.
  select * into v_request
  from public.leave_applications application
  where application.id = p_application_id
    and application.organization_id = p_org_id;
  if not found then raise exception 'Leave application not found'; end if;

  perform public.lock_leave_payroll_months(
    p_org_id,
    least(v_request.start_date, p_start_date),
    greatest(v_request.end_date, p_end_date)
  );
  lock table public.attendance in share row exclusive mode;

  select * into v_request
  from public.leave_applications application
  where application.id = p_application_id
    and application.organization_id = p_org_id
  for update;

  if not found then raise exception 'Leave application not found'; end if;
  if v_request.status <> 'approved' then
    raise exception 'Only approved leave dates can be edited';
  end if;

  -- Only payroll months touched by the old or replacement leave ranges block
  -- correction; an untouched intervening month is irrelevant.
  if exists (
    select 1 from public.salary_runs run
    where run.organization_id = p_org_id
      and (
        daterange(
          make_date(run.salary_year, run.salary_month, 1),
          (make_date(run.salary_year, run.salary_month, 1) + interval '1 month - 1 day')::date,
          '[]'
        ) && daterange(v_request.start_date, v_request.end_date, '[]')
        or daterange(
          make_date(run.salary_year, run.salary_month, 1),
          (make_date(run.salary_year, run.salary_month, 1) + interval '1 month - 1 day')::date,
          '[]'
        ) && daterange(p_start_date, p_end_date, '[]')
      )
  ) then
    raise exception 'Payroll has already been processed for part of this leave period';
  end if;

  select staff.joining_date into v_joining_date
  from public.staff staff
  where staff.id = v_request.staff_id
    and staff.organization_id = p_org_id
    and staff.employment_status = 'active'
  for update;
  if not found then raise exception 'Employee not found in this organization'; end if;
  if p_start_date < v_joining_date then
    raise exception 'Leave cannot begin before the employee joining date (%)', v_joining_date;
  end if;

  select coalesce(array_agg(day::date order by day), array[]::date[])
  into v_dates
  from generate_series(p_start_date, p_end_date, interval '1 day') as day
  where (
      v_request.leave_type = 'annual_leave'
      or extract(isodow from day) <> 5
    )
    and not exists (
      select 1 from public.attendance holiday
      where holiday.organization_id = p_org_id
        and holiday.date = day::date
        and holiday.is_public_holiday
    );

  if cardinality(v_dates) < 1 then
    raise exception 'The selected range contains no leave days';
  end if;

  foreach v_date in array v_dates loop
    select * into v_existing
    from public.attendance attendance_row
    where attendance_row.organization_id = p_org_id
      and attendance_row.staff_id = v_request.staff_id
      and attendance_row.date = v_date
    for update;

    if found
       and v_existing.leave_application_id is distinct from v_request.id
       and not (
         v_existing.status = 'absent'
         and v_existing.notes = 'Auto-marked absent — no clock-in recorded'
         and v_existing.check_in is null
         and v_existing.check_out is null
         and coalesce(v_existing.hours_worked, 0) = 0
         and coalesce(v_existing.overtime_hours, 0) = 0
       ) then
      v_conflicts := array_append(v_conflicts, v_date::text);
    end if;
  end loop;

  if coalesce(cardinality(v_conflicts), 0) > 0 then
    raise exception 'Attendance already exists for: %', array_to_string(v_conflicts, ', ')
      using errcode = 'P0001';
  end if;

  v_status := case v_request.leave_type
    when 'annual_leave' then 'unpaid_leave'
    when 'sick_leave' then 'sick_leave'
    else 'leave'
  end;

  begin
    perform set_config('fixops.allow_leave_attendance_write', 'true', true);

    delete from public.attendance attendance_row
    where attendance_row.organization_id = p_org_id
      and attendance_row.staff_id = v_request.staff_id
      and attendance_row.leave_application_id = v_request.id;

    update public.leave_applications application
    set start_date = p_start_date,
        end_date = p_end_date,
        requested_days = cardinality(v_dates),
        reviewed_by = case when nullif(btrim(p_review_note), '') is not null then p_editor_id else application.reviewed_by end,
        reviewed_at = case when nullif(btrim(p_review_note), '') is not null then now() else application.reviewed_at end,
        review_note = coalesce(nullif(btrim(p_review_note), ''), application.review_note),
        updated_at = now()
    where application.id = v_request.id
      and application.organization_id = p_org_id
    returning * into v_request;

    foreach v_date in array v_dates loop
      insert into public.attendance (
        organization_id, staff_id, date, check_in, check_out,
        hours_worked, overtime_hours, status, notes,
        is_public_holiday, friday_ot_amount, created_by,
        leave_application_id, annual_leave_paid_snapshot
      ) values (
        p_org_id, v_request.staff_id, v_date, null, null,
        0, 0, v_status,
        case v_request.leave_type
          when 'annual_leave' then 'Approved annual leave'
          when 'sick_leave' then 'Approved sick leave'
          else 'Approved compensation leave'
        end,
        false, 0, p_editor_id, v_request.id, false
      )
      on conflict (organization_id, staff_id, date) do update
      set check_in = null,
          check_out = null,
          hours_worked = 0,
          overtime_hours = 0,
          status = excluded.status,
          notes = excluded.notes,
          is_public_holiday = false,
          friday_ot_amount = 0,
          created_by = p_editor_id,
          leave_application_id = v_request.id,
          annual_leave_paid_snapshot = false
      where attendance.status = 'absent'
        and attendance.notes = 'Auto-marked absent — no clock-in recorded'
        and attendance.check_in is null
        and attendance.check_out is null
        and coalesce(attendance.hours_worked, 0) = 0
        and coalesce(attendance.overtime_hours, 0) = 0;
    end loop;

    if (
      select count(*)
      from public.attendance attendance_row
      where attendance_row.organization_id = p_org_id
        and attendance_row.staff_id = v_request.staff_id
        and attendance_row.leave_application_id = v_request.id
    ) <> cardinality(v_dates) then
      raise exception 'Attendance changed while editing approved leave dates';
    end if;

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

  return v_request;
end;
$$;

revoke all on function public.edit_approved_leave_dates(
  uuid, uuid, uuid, date, date, text
) from public, anon, authenticated;
grant execute on function public.edit_approved_leave_dates(
  uuid, uuid, uuid, date, date, text
) to service_role;
