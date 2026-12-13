import { createClient, createAdminClient } from '@/lib/supabase/server'
import { Header } from '@/components/layout/Header'
import { formatCurrency } from '@/lib/utils'
import Link from 'next/link'
import { DocumentLink } from '@/components/ui/DocumentLink'
import { Printer } from 'lucide-react'
import { BackButton } from '@/components/ui/BackButton'
import { PayrollEntryForm } from './PayrollEntryForm'
import { PaySalariesButton } from './PaySalariesButton'
import { ResetRunButton } from './ResetRunButton'
import { OrgLetterhead } from '@/components/print/OrgLetterhead'
import { PrintActions } from '@/components/print/PrintActions'
import { redirect } from 'next/navigation'
import { currentPath, resolveBack, safeReturnTo, withReturnTo } from '@/lib/backNav'

export const metadata = { title: 'Payslips' }

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
]
const PAGE_SIZE = 1000
const IN_FILTER_BATCH_SIZE = 200

type PayrollStaff = {
  id: string
  staff_code: string
  full_name: string
  designation: string | null
  department: string | null
  basic_salary: number
  housing_allowance: number
  transport_allowance: number
  food_allowance: number | null
  other_allowance: number
  allowance_name: string | null
  fixed_overtime_monthly: number | null
  friday_ot_amount: number | null
  advance_balance: number | null
  overtime_eligible: boolean
  bank_name: string | null
  iban: string | null
}

type PayrollAttendance = {
  staff_id: string
  status: string
  overtime_hours: number
  friday_ot_amount: number
  date: string
  is_public_holiday: boolean
  leave_application_id: string | null
}

async function fetchAllPages<T>(
  loadPage: (from: number, to: number) => Promise<{
    data: T[] | null
    error: { message: string } | null
  }>
): Promise<T[]> {
  const rows: T[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await loadPage(from, from + PAGE_SIZE - 1)
    if (error) throw new Error(error.message)
    const page = data ?? []
    rows.push(...page)
    if (page.length < PAGE_SIZE) return rows
  }
}

export default async function PayrollProcessPage({
  searchParams,
}: {
  searchParams: Promise<{ month?: string; year?: string; return_to?: string | string[] }>
}) {
  const params = await searchParams
  const nowKuwait = new Date().toLocaleString('en-US', { timeZone: 'Asia/Kuwait' })
  const now = new Date(nowKuwait)
  const month = parseInt(params.month ?? String(now.getMonth() + 1))
  const year = parseInt(params.year ?? String(now.getFullYear()))
  const returnTo = safeReturnTo(params.return_to)
  const back = resolveBack(returnTo, '/payroll', 'Payroll')
  const processPath = currentPath('/payroll/process', {
    month: String(month),
    year: String(year),
    ...(returnTo ? { return_to: returnTo } : {}),
  })

  const supabase = await createClient()
  // Payroll and attendance still trail the generated Database type.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any

  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: profileRaw } = await admin
    .from('users')
    .select('organization_id, role, status')
    .eq('id', user.id)
    .single()
  const profile = profileRaw as {
    organization_id: string
    role: string
    status: string
  } | null
  if (!profile?.organization_id || profile.status !== 'active') redirect('/login')
  if (!['owner', 'admin', 'manager', 'accounts'].includes(profile.role)) {
    redirect('/dashboard?error=unauthorized')
  }

  const orgId = profile.organization_id
  const canProcessRun = ['owner', 'admin', 'manager'].includes(profile.role)
  const canResetRun = ['owner', 'admin'].includes(profile.role)

  // Check if a run exists for this month/year
  const { data: runRaw } = await admin
    .from('salary_runs')
    .select('id, status, total_basic, total_allowances, total_overtime, total_deductions, total_net, processed_at')
    .eq('organization_id', orgId)
    .eq('salary_month', month)
    .eq('salary_year', year)
    .maybeSingle()

  const run = runRaw as {
    id: string; status: string; total_basic: number; total_allowances: number
    total_overtime: number; total_deductions: number; total_net: number; processed_at: string
  } | null

  const startDate = `${year}-${String(month).padStart(2, '0')}-01`
  const lastDay = new Date(year, month, 0).getDate()
  const endDate = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`

  // Staff list — anyone who joined after this month ended was not an employee
  // yet, so they get no payslip for it at all.
  const staff = await fetchAllPages<PayrollStaff>((from, to) => admin
    .from('staff')
    .select('id, staff_code, full_name, designation, department, basic_salary, housing_allowance, transport_allowance, food_allowance, other_allowance, allowance_name, fixed_overtime_monthly, friday_ot_amount, advance_balance, overtime_eligible, bank_name, iban')
    .eq('organization_id', orgId)
    .eq('employment_status', 'active')
    .lte('joining_date', endDate)
    .order('full_name')
    .order('id')
    .range(from, to))

  // Page each bounded staff-ID batch independently. This avoids both
  // PostgREST's 1,000-row cap and oversized `in` URLs for larger organizations.
  const staffIds = staff.map(s => s.id)
  const attendance: PayrollAttendance[] = []
  for (let batchStart = 0; batchStart < staffIds.length; batchStart += IN_FILTER_BATCH_SIZE) {
    const batchIds = staffIds.slice(batchStart, batchStart + IN_FILTER_BATCH_SIZE)
    const batch = await fetchAllPages<PayrollAttendance>((from, to) => admin
      .from('attendance')
      .select('staff_id, status, overtime_hours, friday_ot_amount, date, is_public_holiday, leave_application_id')
      .eq('organization_id', orgId)
      .in('staff_id', batchIds)
      .gte('date', startDate)
      .lte('date', endDate)
      .order('date')
      .order('staff_id')
      .range(from, to))
    attendance.push(...batch)
  }

  // Resolve the approved annual-leave links so the preview uses the same
  // classification as process_payroll instead of trusting a status string alone.
  const leaveApplicationIds = Array.from(new Set(
    attendance
      .map(record => record.leave_application_id)
      .filter((id): id is string => Boolean(id))
  ))
  const approvedAnnualLeaveIds = new Set<string>()
  for (let batchStart = 0; batchStart < leaveApplicationIds.length; batchStart += IN_FILTER_BATCH_SIZE) {
    const batchIds = leaveApplicationIds.slice(batchStart, batchStart + IN_FILTER_BATCH_SIZE)
    const applications = await fetchAllPages<{ id: string }>((from, to) => admin
      .from('leave_applications')
      .select('id')
      .eq('organization_id', orgId)
      .eq('status', 'approved')
      .eq('leave_type', 'annual_leave')
      .in('id', batchIds)
      .order('id')
      .range(from, to))
    for (const application of applications) approvedAnnualLeaveIds.add(application.id)
  }

  // Build attendance maps per staff
  const absentDaysMap: Record<string, number> = {}
  const annualLeaveDaysMap: Record<string, number> = {}
  const normalOtPaidHoursMap: Record<string, number> = {}
  const fridayOtAmountMap: Record<string, number> = {}

  const staffRateMap = Object.fromEntries(staff.map(s => [s.id, s.friday_ot_amount ?? 0]))
  const eligibleMap = Object.fromEntries(staff.map(s => [s.id, s.overtime_eligible]))
  const attendanceStaffIds = new Set<string>()

  for (const rec of attendance) {
    attendanceStaffIds.add(rec.staff_id)
    if (rec.status === 'absent') {
      absentDaysMap[rec.staff_id] = (absentDaysMap[rec.staff_id] ?? 0) + 1
    } else if (rec.status === 'half_day') {
      absentDaysMap[rec.staff_id] = (absentDaysMap[rec.staff_id] ?? 0) + 0.5
    } else if (
      rec.status === 'unpaid_leave'
      && rec.leave_application_id
      && approvedAnnualLeaveIds.has(rec.leave_application_id)
    ) {
      annualLeaveDaysMap[rec.staff_id] = Math.min(30, (annualLeaveDaysMap[rec.staff_id] ?? 0) + 1)
    }
    const [y, m, d] = rec.date.split('-').map(Number)
    const isFridayOrHol = new Date(y, m - 1, d).getDay() === 5 || rec.is_public_holiday

    // Ordinary daily OT is only for overtime-eligible staff, but the hours beyond
    // the first 8 on a Friday/holiday are holiday overtime and are paid to everyone.
    if ((rec.overtime_hours ?? 0) > 0 && (isFridayOrHol || eligibleMap[rec.staff_id])) {
      normalOtPaidHoursMap[rec.staff_id] = (normalOtPaidHoursMap[rec.staff_id] ?? 0) + (rec.overtime_hours ?? 0)
    }
    // For Friday/holiday records: use stored amount if > 0, otherwise fall back to
    // the staff profile rate (handles records created before the rate was set)
    if (isFridayOrHol && (rec.status === 'present' || rec.status === 'half_day')) {
      const amount = (rec.friday_ot_amount ?? 0) > 0
        ? rec.friday_ot_amount
        : (staffRateMap[rec.staff_id] ?? 0)
      if (amount > 0) {
        fridayOtAmountMap[rec.staff_id] = (fridayOtAmountMap[rec.staff_id] ?? 0) + amount
      }
    }
  }

  const staffWithNoAttendance = staff.filter(s => !attendanceStaffIds.has(s.id))

  // If run exists, load slips
  let slips: Array<{
    id: string; staff_id: string; basic_salary: number; housing_allowance: number
    transport_allowance: number; other_allowance: number; overtime_amount: number
    gross_salary: number; deductions: number; advance_deduction: number; net_salary: number
    payment_status: string; normal_overtime: number | null; friday_overtime: number | null
    food_allowance: number | null; annual_leave_days: number | null
    annual_leave_deduction: number | null
  }> = []

  if (run) {
    slips = await fetchAllPages((from, to) => admin
      .from('salary_slips')
      .select('*')
      .eq('organization_id', orgId)
      .eq('salary_run_id', run.id)
      .order('staff_id')
      .range(from, to))
  }

  // Build per-employee pending slip details for the Pay modal
  const pendingSlips = slips
    .filter(sl => sl.payment_status === 'pending')
    .map(sl => {
      const s = staff.find(s => s.id === sl.staff_id)
      return {
        slipId: sl.id,
        staffName: s?.full_name ?? 'Former employee',
        netSalary: sl.net_salary,
        hasIban: Boolean(s?.iban),
      }
    })

  // Build preview rows. Once a run exists, use its immutable slip values rather
  // than mutable staff salary fields. Include former employees whose frozen slip
  // remains part of the run.
  const rows = run
    ? slips.map((slip) => {
        const currentStaff = staff.find((employee) => employee.id === slip.staff_id)
        const allowances = (slip.housing_allowance ?? 0)
          + (slip.transport_allowance ?? 0)
          + (slip.food_allowance ?? 0)
          + (slip.other_allowance ?? 0)
        const overtime = (slip.overtime_amount ?? 0)
          + (slip.normal_overtime ?? 0)
          + (slip.friday_overtime ?? 0)
        return {
          id: slip.staff_id,
          full_name: currentStaff?.full_name ?? 'Former employee',
          designation: currentStaff?.designation ?? null,
          department: currentStaff?.department ?? null,
          staff_code: currentStaff?.staff_code ?? '—',
          basic_salary: slip.basic_salary,
          slip,
          allowances,
          overtime,
          gross: slip.gross_salary,
          net: slip.net_salary,
        }
      })
    : staff.map((employee) => {
        const allowances = (employee.housing_allowance ?? 0)
          + (employee.transport_allowance ?? 0)
          + (employee.food_allowance ?? 0)
          + (employee.other_allowance ?? 0)
        const gross = (employee.basic_salary ?? 0) + allowances
        return {
          ...employee,
          slip: undefined,
          allowances,
          overtime: 0,
          gross,
          net: gross,
        }
      })

  const totalNet = rows.reduce((s, r) => s + r.net, 0)
  const years = Array.from({ length: 3 }, (_, i) => now.getFullYear() - i)

  return (
    <div className="animate-fade-in">
      <div className="hidden print:block px-8 pt-8">
        <OrgLetterhead title={`Payroll — ${MONTHS[month - 1]} ${year}`} subtitle="Salary Summary" />
      </div>
      {(() => {
        const pendingCount = slips.filter(s => s.payment_status === 'pending').length
        const totalNet = slips.filter(s => s.payment_status === 'pending').reduce((sum, s) => sum + s.net_salary, 0)
        return (
          <Header
            title="Payslips"
            subtitle={`${MONTHS[month - 1]} ${year}`}
            actions={
              <div className="flex items-center gap-2">
                {run && pendingCount > 0 && (
                  <PaySalariesButton runId={run.id} pendingCount={pendingCount} totalNet={totalNet} pendingSlips={pendingSlips} />
                )}
                {run && run.status !== 'paid' && canResetRun && (
                  <ResetRunButton runId={run.id} />
                )}
                {canProcessRun && (
                  <Link
                    href={withReturnTo('/payroll/leave-settlement', processPath)}
                    className="px-4 py-2 border border-slate-200 text-slate-700 text-sm font-semibold rounded-lg hover:bg-slate-50 transition"
                  >
                    Leave Settlement
                  </Link>
                )}
                <PrintActions label="Print Summary" />
                <BackButton href={back.href} label={back.label} />
              </div>
            }
          />
        )
      })()}

      <div className="p-6 space-y-5">
        {/* Month/Year selector */}
        <form method="get" className="flex items-center gap-3 flex-wrap bg-white border border-slate-200 rounded-xl p-4">
          {returnTo && <input type="hidden" name="return_to" value={returnTo} />}
          <select name="month" defaultValue={month}
            className="px-3 py-2 rounded-lg border border-slate-200 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500">
            {MONTHS.map((m, i) => <option key={i} value={i + 1}>{m}</option>)}
          </select>
          <select name="year" defaultValue={year}
            className="px-3 py-2 rounded-lg border border-slate-200 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500">
            {years.map((y) => <option key={y} value={y}>{y}</option>)}
          </select>
          <button type="submit" className="px-4 py-2 bg-slate-700 text-white text-sm font-semibold rounded-lg hover:bg-slate-800 transition-colors">
            Load
          </button>
          {run && (
            <span className={`ml-auto text-xs font-semibold px-3 py-1.5 rounded-full capitalize ${
              run.status === 'approved' ? 'bg-green-100 text-green-700' :
              run.status === 'paid' ? 'bg-blue-100 text-blue-700' : 'bg-amber-100 text-amber-700'
            }`}>
              {run.status} run
            </span>
          )}
        </form>

        {!run && canProcessRun && (
          <PayrollEntryForm
            month={month}
            year={year}
            staff={staff}
            absentDaysMap={absentDaysMap}
            annualLeaveDaysMap={annualLeaveDaysMap}
            normalOtPaidHoursMap={normalOtPaidHoursMap}
            fridayOtAmountMap={fridayOtAmountMap}
            staffWithNoAttendance={staffWithNoAttendance}
          />
        )}

        {!run && !canProcessRun && (
          <div className="rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-600">
            Payroll has not been processed for this month. An owner, admin or manager must process it before payment.
          </div>
        )}

        {run && (
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            {[
              { label: 'Basic Salary', value: run.total_basic },
              { label: 'Allowances', value: run.total_allowances },
              { label: 'Overtime', value: run.total_overtime },
              { label: 'Net Payable', value: run.total_net },
            ].map((s) => (
              <div key={s.label} className="bg-white rounded-xl border border-slate-200 p-4">
                <p className="text-xs text-slate-500 uppercase tracking-wider mb-1">{s.label}</p>
                <p className="text-lg font-bold text-slate-900">{formatCurrency(s.value)}</p>
              </div>
            ))}
          </div>
        )}

        {/* Staff payslip table */}
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
            <h3 className="font-semibold text-slate-900">Employee Payslips — {MONTHS[month - 1]} {year}</h3>
            <span className="text-xs text-slate-500">{rows.length} employees · Total {formatCurrency(totalNet)}</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px]">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-100">
                  <th className="text-left text-xs font-semibold text-slate-500 uppercase tracking-wider px-5 py-3">Employee</th>
                  <th className="text-right text-xs font-semibold text-slate-500 uppercase tracking-wider px-4 py-3">Basic</th>
                  <th className="text-right text-xs font-semibold text-slate-500 uppercase tracking-wider px-4 py-3">Allowances</th>
                  <th className="text-right text-xs font-semibold text-slate-500 uppercase tracking-wider px-4 py-3">OT</th>
                  <th className="text-right text-xs font-semibold text-slate-500 uppercase tracking-wider px-4 py-3">Deductions</th>
                  <th className="text-right text-xs font-semibold text-slate-500 uppercase tracking-wider px-4 py-3">Net</th>
                  <th className="text-center text-xs font-semibold text-slate-500 uppercase tracking-wider px-5 py-3">Payslip</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {rows.map((r) => (
                  <tr key={r.id} className="hover:bg-slate-50 transition-colors">
                    <td className="px-5 py-3.5">
                      <div className="flex items-center gap-3">
                        <div className="w-8 h-8 bg-gradient-to-br from-blue-500 to-indigo-600 rounded-full flex items-center justify-center text-white text-xs font-bold flex-shrink-0">
                          {r.full_name.slice(0, 2).toUpperCase()}
                        </div>
                        <div>
                          <p className="text-sm font-semibold text-slate-800">{r.full_name}</p>
                          <p className="text-xs text-slate-500">{r.designation ?? r.department ?? r.staff_code}</p>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3.5 text-right text-sm text-slate-700">{formatCurrency(r.basic_salary ?? 0)}</td>
                    <td className="px-4 py-3.5 text-right text-sm text-slate-600">{formatCurrency(r.allowances)}</td>
                    <td className="px-4 py-3.5 text-right text-sm text-amber-700">
                      {r.overtime > 0 ? formatCurrency(r.overtime) : '—'}
                    </td>
                    <td className="px-4 py-3.5 text-right text-sm text-red-600">
                      {(r.slip?.deductions ?? 0) + (r.slip?.advance_deduction ?? 0) > 0
                        ? formatCurrency((r.slip?.deductions ?? 0) + (r.slip?.advance_deduction ?? 0))
                        : '—'}
                    </td>
                    <td className="px-4 py-3.5 text-right text-sm font-bold text-slate-900">{formatCurrency(r.net)}</td>
                    <td className="px-5 py-3.5 text-center">
                      {run && r.slip ? (
                        <DocumentLink
                          href={withReturnTo(`/payroll/slips/${run.id}/${r.id}`, processPath)}
                          tabLabel="Payslip"
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-blue-600 hover:text-blue-700 hover:bg-blue-50 rounded-lg transition-colors"
                        >
                          <Printer className="w-3.5 h-3.5" /> Print
                        </DocumentLink>
                      ) : (
                        <span className="text-xs text-slate-300">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  )
}
