import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8').replace(/\r\n/g, '\n')

const migration = read('supabase/migrations/074_edit_approved_leave_dates.sql')
const hardening = read('supabase/migrations/075_harden_approved_leave_date_edit.sql')
for (const marker of [
  'create or replace function public.edit_approved_leave_dates(',
  "role in ('owner', 'admin')",
  "v_request.status <> 'approved'",
  'Payroll has already been processed for part of this leave period',
  'daterange(v_request.start_date, v_request.end_date',
  'daterange(p_start_date, p_end_date',
  'Leave cannot begin before the employee joining date',
  "v_request.leave_type = 'annual_leave'",
  'delete from public.attendance attendance_row',
  'requested_days = cardinality(v_dates)',
  "set_config('fixops.allow_leave_attendance_write', 'true', true)",
  'grant execute on function public.edit_approved_leave_dates',
]) {
  assert.ok(migration.includes(marker), `approved leave date edit migration missing: ${marker}`)
}
for (const marker of [
  'create or replace function public.edit_approved_leave_dates(',
  'daterange(v_request.start_date, v_request.end_date',
  'daterange(p_start_date, p_end_date',
  'Leave cannot begin before the employee joining date',
  "reviewed_by = case when nullif(btrim(p_review_note), '') is not null",
  'grant execute on function public.edit_approved_leave_dates',
]) {
  assert.ok(hardening.includes(marker), `approved leave hardening missing: ${marker}`)
}

const route = read('src/app/api/leave-applications/[id]/route.ts')
for (const marker of [
  "body.action !== 'cancel' && body.action !== 'edit_dates'",
  "admin.rpc('edit_approved_leave_dates'",
  'p_start_date: startDate',
  'p_end_date: endDate',
  'Only an owner or admin can edit approved leave dates',
  "error.code === '23P01'",
  'The new dates overlap another pending or approved leave application',
  "parsed.toISOString().slice(0, 10) === value",
]) {
  assert.ok(route.includes(marker), `approved leave date edit route missing: ${marker}`)
}

const list = read('src/app/(dashboard)/leave-applications/LeaveApplicationsList.tsx')
for (const marker of [
  'Change Dates',
  'Change Approved Leave Dates',
  "action: 'edit_dates'",
  'Save New Dates',
  'text-slate-900 [color-scheme:light]',
]) {
  assert.ok(list.includes(marker), `approved leave date edit UI missing: ${marker}`)
}

console.log('approved leave date edit assertions passed')
