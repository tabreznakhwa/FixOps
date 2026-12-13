'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2, CalendarX, Info } from 'lucide-react'
import { formatCurrency } from '@/lib/utils'
import { isFixedOtMonth } from '@/lib/attendance'

interface StaffRow {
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
  advance_balance: number | null
  overtime_eligible: boolean
}

interface Props {
  month: number
  year: number
  staff: StaffRow[]
  absentDaysMap: Record<string, number>
  annualLeaveDaysMap: Record<string, number>
  normalOtPaidHoursMap: Record<string, number>
  fridayOtAmountMap: Record<string, number>  // sum of attendance.friday_ot_amount (KWD)
  staffWithNoAttendance?: { id: string; full_name: string }[]
}

interface EntryState {
  food_deduction: string
  advance_deduction: string
}

export function PayrollEntryForm({ month, year, staff, absentDaysMap, annualLeaveDaysMap, normalOtPaidHoursMap, fridayOtAmountMap, staffWithNoAttendance }: Props) {
  const router = useRouter()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  function defaultAdvanceDeduction(s: StaffRow) {
    const outstanding = s.advance_balance ?? 0
    if (outstanding <= 0) return ''
    const allowance = (s.housing_allowance ?? 0) + (s.transport_allowance ?? 0) + (s.other_allowance ?? 0)
    const food = s.food_allowance ?? 0
    const fixedOT = isFixedOtMonth(month) && s.overtime_eligible ? (s.fixed_overtime_monthly ?? 0) : 0
    const normalOT = calcNormalOT(s.basic_salary ?? 0, normalOtPaidHoursMap[s.id] ?? 0)
    const fridayOT = fridayOtAmountMap[s.id] ?? 0
    const gross = roundMoney((s.basic_salary ?? 0) + allowance + food + fixedOT + normalOT + fridayOT, 2)
    const absentDeduct = calcAbsentDeduction(s, absentDaysMap[s.id] ?? 0, fixedOT)
    const annualLeaveDeduct = calcAnnualLeaveDeduction(s, annualLeaveDaysMap[s.id] ?? 0, fixedOT)
    const available = Math.max(0, roundMoney(gross - absentDeduct - annualLeaveDeduct, 3))
    return available > 0 ? String(Math.min(outstanding, available)) : ''
  }

  const [entries, setEntries] = useState<Record<string, EntryState>>(
    Object.fromEntries(staff.map((s) => [s.id, {
      food_deduction: '',
      advance_deduction: defaultAdvanceDeduction(s),
    }]))
  )

  function setEntry(staffId: string, field: keyof EntryState, value: string) {
    setEntries((prev) => ({ ...prev, [staffId]: { ...prev[staffId], [field]: value } }))
  }

  function roundMoney(value: number, decimals: number) {
    const factor = 10 ** decimals
    return Math.round((value + Number.EPSILON) * factor) / factor
  }

  function parseManualDeduction(value: string, decimals = 2) {
    return roundMoney(parseFloat(value || '0') || 0, decimals)
  }

  // Normal OT: hourlyRate × normalOtPaidHours (no ×1.25 — attendance already applied it)
  function calcNormalOT(basic: number, paidHours: number) {
    return roundMoney((basic / 30 / 8) * paidHours, 2)
  }

  function calcAbsentDeduction(s: StaffRow, absentDays: number, fixedOT: number) {
    const allowance = (s.housing_allowance ?? 0) + (s.transport_allowance ?? 0) + (s.other_allowance ?? 0)
    return absentDays > 0
      ? roundMoney(((s.basic_salary ?? 0) + allowance + fixedOT) / 30 * absentDays, 2)
      : 0
  }

  function calcAnnualLeaveDeduction(s: StaffRow, annualLeaveDays: number, fixedOT: number) {
    const allowance = (s.housing_allowance ?? 0) + (s.transport_allowance ?? 0) + (s.other_allowance ?? 0)
    const food = s.food_allowance ?? 0
    const chargeableDays = Math.min(30, Math.max(0, annualLeaveDays))
    if (chargeableDays <= 0) return 0
    // Payroll always uses a 30-day salary base, so a 31-day calendar month can
    // never deduct more than one full monthly salary.
    const raw = ((s.basic_salary ?? 0) + allowance + food + fixedOT) / 30 * chargeableDays
    return roundMoney(raw, 3)
  }

  async function handleProcess() {
    setLoading(true)
    setError('')
    try {
      const entriesArray = staff.map((s) => {
        const allowance = (s.housing_allowance ?? 0) + (s.transport_allowance ?? 0) + (s.other_allowance ?? 0)
        const food = s.food_allowance ?? 0
        const fixedOT = isFixedOtMonth(month) && s.overtime_eligible ? (s.fixed_overtime_monthly ?? 0) : 0
        const normalOT = calcNormalOT(s.basic_salary ?? 0, normalOtPaidHoursMap[s.id] ?? 0)
        const fridayOT = fridayOtAmountMap[s.id] ?? 0
        const gross = roundMoney((s.basic_salary ?? 0) + allowance + food + fixedOT + normalOT + fridayOT, 2)
        const absentDeduct = calcAbsentDeduction(s, absentDaysMap[s.id] ?? 0, fixedOT)
        const annualLeaveDeduct = calcAnnualLeaveDeduction(s, annualLeaveDaysMap[s.id] ?? 0, fixedOT)
        const foodDeduct = parseManualDeduction(entries[s.id]?.food_deduction || '0')
        const nonAdvanceDeductions = Math.min(gross, roundMoney(absentDeduct + annualLeaveDeduct + foodDeduct, 3))
        const availableForAdvance = Math.max(0, roundMoney(gross - nonAdvanceDeductions, 3))
        const requestedAdvance = parseManualDeduction(entries[s.id]?.advance_deduction || '0', 3)
        return {
          staff_id: s.id,
          food_deduction: foodDeduct,
          advance_deduction: Math.min(requestedAdvance, s.advance_balance ?? 0, availableForAdvance),
        }
      })
      const res = await fetch('/api/payroll/process', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ month, year, entries: entriesArray }),
      })
      const data = await res.json()
      if (!res.ok) { setError(data.error ?? 'Failed to process payroll'); return }
      router.refresh()
    } catch {
      setError('Network error. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  const hasAdvances = staff.some(s => (s.advance_balance ?? 0) > 0)
  const hasAnyAbsent = Object.values(absentDaysMap).some(d => d > 0)
  const hasAnyAnnualLeave = Object.values(annualLeaveDaysMap).some(d => d > 0)
  const hasAnyOT = Object.values(normalOtPaidHoursMap).some(h => h > 0)
  const hasAnyFridayOT = Object.values(fridayOtAmountMap).some(a => a > 0)

  const missingAttendance = staffWithNoAttendance ?? []
  const blockedByMissing = missingAttendance.length > 0

  return (
    <div className="space-y-4">
      {error && (
        <div className="bg-red-50 border border-red-200 text-red-700 rounded-xl px-4 py-3 text-sm">{error}</div>
      )}

      {blockedByMissing && (
        <div className="bg-red-50 border border-red-300 text-red-800 rounded-xl px-4 py-4 text-sm">
          <p className="font-semibold mb-1">
            Cannot process payroll — {missingAttendance.length} employee(s) have no attendance records this month
          </p>
          <p className="text-red-700">
            Mark attendance (present / absent / leave) for:{' '}
            <strong>{missingAttendance.map(s => s.full_name).join(', ')}</strong>. Without a
            record they would be paid full salary as if they worked every day.
          </p>
        </div>
      )}

      <div className="flex gap-3 flex-wrap">
        {hasAnyAbsent && (
          <div className="flex items-center gap-2 bg-amber-50 border border-amber-200 text-amber-800 text-sm rounded-xl px-4 py-2.5">
            <CalendarX className="w-4 h-4 flex-shrink-0" />
            <span>Absent days detected from attendance. Basic + Allowance + Fixed OT deducted proportionally.</span>
          </div>
        )}
        {hasAnyAnnualLeave && (
          <div className="flex items-center gap-2 bg-red-50 border border-red-200 text-red-800 text-sm rounded-xl px-4 py-2.5">
            <CalendarX className="w-4 h-4 flex-shrink-0" />
            <span>Unpaid annual leave detected. Deducted as Basic + Allowance + Food + Fixed OT per day.</span>
          </div>
        )}
        {!hasAnyAbsent && !hasAnyAnnualLeave && !hasAnyOT && !blockedByMissing && (
          <div className="flex items-center gap-2 bg-slate-50 border border-slate-200 text-slate-600 text-sm rounded-xl px-4 py-2.5">
            <Info className="w-4 h-4 flex-shrink-0" />
            <span>No absences or overtime detected this month — all staff will be paid full salary.</span>
          </div>
        )}
        {hasAnyOT && (
          <div className="flex items-center gap-2 bg-blue-50 border border-blue-200 text-blue-800 text-sm rounded-xl px-4 py-2.5">
            <Info className="w-4 h-4 flex-shrink-0" />
            <span>Normal OT auto-calculated from attendance (formula: Basic ÷ 30 ÷ 8 × OT paid hours). Fixed OT from staff profile.</span>
          </div>
        )}
        {hasAnyFridayOT && (
          <div className="flex items-center gap-2 bg-purple-50 border border-purple-200 text-purple-800 text-sm rounded-xl px-4 py-2.5">
            <Info className="w-4 h-4 flex-shrink-0" />
            <span>Friday/Holiday OT auto-calculated from the staff profile daily rate × number of Fridays/holidays worked.</span>
          </div>
        )}
      </div>

      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-100 flex items-start justify-between gap-4">
          <div>
            <h3 className="font-semibold text-slate-900">Review Payroll — {staff.length} Employees</h3>
            <p className="text-xs text-slate-500 mt-0.5">
              All OT values are auto-calculated. Food Deduction is manual{hasAdvances ? '; Advance/Loan Recovery is prefilled from the outstanding balance and can be adjusted' : ''}.
            </p>
          </div>
          <button
            onClick={handleProcess}
            disabled={loading || blockedByMissing}
            className="flex items-center gap-2 px-5 py-2.5 bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold rounded-lg disabled:opacity-60 transition-colors whitespace-nowrap flex-shrink-0"
          >
            {loading ? <><Loader2 className="w-4 h-4 animate-spin" /> Processing…</> : `Process ${staff.length} Payslips`}
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[1400px]">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-100">
                <th className="text-left text-xs font-semibold text-slate-500 uppercase tracking-wider px-5 py-3">Employee</th>
                <th className="text-right text-xs font-semibold text-slate-500 uppercase tracking-wider px-3 py-3">Basic</th>
                <th className="text-right text-xs font-semibold text-slate-500 uppercase tracking-wider px-3 py-3">Allowance</th>
                <th className="text-right text-xs font-semibold text-slate-500 uppercase tracking-wider px-3 py-3">Food</th>
                <th className="text-right text-xs font-semibold text-slate-500 uppercase tracking-wider px-3 py-3">Fixed OT</th>
                <th className="text-right text-xs font-semibold text-blue-500 uppercase tracking-wider px-3 py-3">Normal OT</th>
                <th className="text-right text-xs font-semibold text-purple-500 uppercase tracking-wider px-3 py-3">Fri/Hol OT</th>
                <th className="text-right text-xs font-semibold text-red-400 uppercase tracking-wider px-3 py-3">Absent</th>
                <th className="text-right text-xs font-semibold text-red-400 uppercase tracking-wider px-3 py-3">Absent Deduct</th>
                <th className="text-right text-xs font-semibold text-orange-500 uppercase tracking-wider px-3 py-3">Unpaid AL</th>
                <th className="text-right text-xs font-semibold text-orange-500 uppercase tracking-wider px-3 py-3">AL Deduct</th>
                <th className="text-right text-xs font-semibold text-red-400 uppercase tracking-wider px-3 py-3">
                  Food Deduct <span className="text-blue-500 normal-case">✎</span>
                </th>
                {hasAdvances && (
                  <th className="text-right text-xs font-semibold text-slate-400 uppercase tracking-wider px-3 py-3">Adv. Bal.</th>
                )}
                {hasAdvances && (
                  <th className="text-right text-xs font-semibold text-red-400 uppercase tracking-wider px-3 py-3">
                    Adv. Deduct <span className="text-blue-500 normal-case">✎</span>
                  </th>
                )}
                <th className="text-right text-xs font-semibold text-slate-500 uppercase tracking-wider px-5 py-3">Net</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {staff.map((s) => {
                const allowance = (s.housing_allowance ?? 0) + (s.transport_allowance ?? 0) + (s.other_allowance ?? 0)
                const food = s.food_allowance ?? 0
                const normalOtPaidHours = normalOtPaidHoursMap[s.id] ?? 0
                // Hours are already filtered per day upstream — non-eligible staff
                // only carry Friday/holiday hours beyond the first 8.
                const normalOT = calcNormalOT(s.basic_salary ?? 0, normalOtPaidHours)
                const fridayOT = fridayOtAmountMap[s.id] ?? 0
                // Fixed OT = the employee's own monthly allowance from their staff
                // profile, paid Mar–Sep. Not tied to Friday work (that's fridayOT).
                const fixedOT = isFixedOtMonth(month) && s.overtime_eligible ? (s.fixed_overtime_monthly ?? 0) : 0

                const absentDays = absentDaysMap[s.id] ?? 0
                const absentDeduct = calcAbsentDeduction(s, absentDays, fixedOT)

                const annualLeaveDays = Math.min(30, annualLeaveDaysMap[s.id] ?? 0)
                const annualLeaveDeduct = calcAnnualLeaveDeduction(s, annualLeaveDays, fixedOT)

                const foodDeduct = parseManualDeduction(entries[s.id]?.food_deduction || '0')
                const advDeduct = parseManualDeduction(entries[s.id]?.advance_deduction || '0', 3)
                const advBalance = s.advance_balance ?? 0

                const totalAllowance = roundMoney(allowance + food, 2)
                const totalOT = roundMoney(fixedOT + normalOT + fridayOT, 2)
                const gross = roundMoney((s.basic_salary ?? 0) + totalAllowance + totalOT, 2)
                const nonAdvanceDeductions = Math.min(gross, roundMoney(absentDeduct + annualLeaveDeduct + foodDeduct, 3))
                const net = Math.max(0, roundMoney(gross - advDeduct - nonAdvanceDeductions, 3))
                const allowanceName = s.allowance_name ?? 'Allowance'

                return (
                  <tr key={s.id} className={`hover:bg-slate-50/50 transition-colors ${absentDays > 0 || annualLeaveDays > 0 ? 'bg-red-50/20' : ''}`}>
                    <td className="px-5 py-3">
                      <p className="text-sm font-semibold text-slate-800">{s.full_name}</p>
                      <p className="text-xs text-slate-500">{s.designation ?? s.department ?? s.staff_code}</p>
                    </td>
                    <td className="px-3 py-3 text-right text-sm text-slate-700">{formatCurrency(s.basic_salary ?? 0)}</td>
                    <td className="px-3 py-3 text-right text-sm">
                      {allowance > 0 ? (
                        <div>
                          <span className="text-slate-600">{formatCurrency(allowance)}</span>
                          {allowanceName !== 'Allowance' && <p className="text-xs text-slate-400">{allowanceName}</p>}
                        </div>
                      ) : <span className="text-slate-300">—</span>}
                    </td>
                    <td className="px-3 py-3 text-right text-sm text-slate-600">
                      {food > 0 ? formatCurrency(food) : <span className="text-slate-300">—</span>}
                    </td>
                    <td className="px-3 py-3 text-right text-sm text-slate-600">
                      {fixedOT > 0 ? formatCurrency(fixedOT) : <span className="text-slate-300">—</span>}
                    </td>
                    {/* Normal OT — auto from attendance */}
                    <td className="px-3 py-3 text-right">
                      {normalOT > 0 ? (
                        <div>
                          <span className="text-sm font-semibold text-blue-700">{formatCurrency(normalOT)}</span>
                          <p className="text-xs text-slate-400">{normalOtPaidHours.toFixed(2)}h paid</p>
                        </div>
                      ) : <span className="text-sm text-slate-300">—</span>}
                    </td>
                    {/* Friday/Holiday OT — auto from staff profile rate × days worked */}
                    <td className="px-3 py-3 text-right">
                      {fridayOT > 0 ? (
                        <span className="text-sm font-semibold text-purple-700">{formatCurrency(fridayOT)}</span>
                      ) : <span className="text-sm text-slate-300">—</span>}
                    </td>
                    {/* Absent days — read-only from attendance */}
                    <td className="px-3 py-3 text-right">
                      {absentDays > 0 ? (
                        <span className="text-sm font-semibold text-red-600">
                          {absentDays % 1 === 0 ? absentDays : absentDays.toFixed(1)} {absentDays === 0.5 ? 'half' : 'd'}
                        </span>
                      ) : <span className="text-sm text-slate-300">—</span>}
                    </td>
                    {/* Absent deduction — auto-calculated */}
                    <td className="px-3 py-3 text-right">
                      {absentDeduct > 0 ? (
                        <span className="text-sm font-semibold text-red-600">−{formatCurrency(absentDeduct)}</span>
                      ) : <span className="text-sm text-slate-300">—</span>}
                    </td>
                    {/* Unpaid annual leave days — read-only from attendance */}
                    <td className="px-3 py-3 text-right">
                      {annualLeaveDays > 0 ? (
                        <span className="text-sm font-semibold text-orange-600">
                          {annualLeaveDays % 1 === 0 ? annualLeaveDays : annualLeaveDays.toFixed(1)} d
                        </span>
                      ) : <span className="text-sm text-slate-300">—</span>}
                    </td>
                    {/* Unpaid annual leave deduction — auto-calculated, includes food */}
                    <td className="px-3 py-3 text-right">
                      {annualLeaveDeduct > 0 ? (
                        <span className="text-sm font-semibold text-orange-600">−{formatCurrency(annualLeaveDeduct)}</span>
                      ) : <span className="text-sm text-slate-300">—</span>}
                    </td>
                    {/* Food deduction — ONLY editable input for attendance-related deductions */}
                    <td className="px-3 py-3 text-right">
                      <input
                        type="number" min="0" step="0.01" placeholder="0.00"
                        value={entries[s.id]?.food_deduction}
                        onChange={(e) => setEntry(s.id, 'food_deduction', e.target.value)}
                        className={`w-24 text-right border rounded-lg px-2 py-1.5 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 ${
                          foodDeduct > 0 ? 'border-red-300 bg-red-50 text-red-700' : 'border-slate-200 bg-white'
                        }`}
                      />
                    </td>
                    {hasAdvances && (
                      <td className="px-3 py-3 text-right text-sm">
                        {advBalance > 0
                          ? <span className="font-semibold text-amber-600">{formatCurrency(advBalance)}</span>
                          : <span className="text-slate-300">—</span>}
                      </td>
                    )}
                    {hasAdvances && (
                      <td className="px-3 py-3 text-right">
                        <input
                          type="number" min="0" step="0.001" placeholder="0.000"
                          max={advBalance > 0 ? advBalance : undefined}
                          value={entries[s.id]?.advance_deduction}
                          onChange={(e) => setEntry(s.id, 'advance_deduction', e.target.value)}
                          className={`w-24 text-right border rounded-lg px-2 py-1.5 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 ${
                            advDeduct > 0 ? 'border-red-300 text-red-700 bg-red-50' : 'border-slate-200 bg-white'
                          }`}
                        />
                      </td>
                    )}
                    <td className="px-5 py-3 text-right">
                      <span className={`text-sm font-bold ${net < 0 ? 'text-red-600' : 'text-slate-900'}`}>
                        {formatCurrency(net)}
                      </span>
                      {nonAdvanceDeductions > 0 && (
                        <p className="text-xs text-red-400 mt-0.5">−{formatCurrency(nonAdvanceDeductions)} deducted</p>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}
