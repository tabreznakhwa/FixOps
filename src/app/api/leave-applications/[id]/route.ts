import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient, createClient } from '@/lib/supabase/server'
import { logAudit } from '@/lib/audit'
import { ADMIN_LEAVE_ROLES } from '@/lib/leave'

export async function PATCH(request: NextRequest, context: RouteContext<'/api/leave-applications/[id]'>) {
  try {
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const { id } = await context.params
    const body = await request.json()
    if (body.action !== 'cancel' && body.action !== 'edit_dates') {
      return NextResponse.json({ error: 'Invalid action' }, { status: 400 })
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = createAdminClient() as any
    const { data: profile } = await admin
      .from('users')
      .select('organization_id, role, full_name, status')
      .eq('id', user.id)
      .single()

    if (!profile || profile.status !== 'active' || !profile.organization_id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
    if (body.action === 'edit_dates') {
      if (!ADMIN_LEAVE_ROLES.includes(profile.role)) {
        return NextResponse.json({ error: 'Only an owner or admin can edit approved leave dates' }, { status: 403 })
      }
      const startDate = typeof body.start_date === 'string' ? body.start_date : ''
      const endDate = typeof body.end_date === 'string' ? body.end_date : ''
      const reviewNote = typeof body.review_note === 'string' ? body.review_note.trim() : ''
      const isValidDate = (value: string) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
        const parsed = new Date(`${value}T00:00:00Z`)
        return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
      }
      if (!isValidDate(startDate) || !isValidDate(endDate) || endDate < startDate) {
        return NextResponse.json({ error: 'Enter a valid leave date range' }, { status: 400 })
      }
      if (reviewNote.length > 1000) {
        return NextResponse.json({ error: 'Review note must be 1,000 characters or fewer' }, { status: 400 })
      }

      const { data: existing } = await admin
        .from('leave_applications')
        .select('id, staff_id, start_date, end_date, status, staff:staff!leave_applications_org_staff_fkey(full_name)')
        .eq('id', id)
        .eq('organization_id', profile.organization_id)
        .maybeSingle()
      if (!existing) return NextResponse.json({ error: 'Leave application not found' }, { status: 404 })
      if (existing.status !== 'approved') {
        return NextResponse.json({ error: 'Only approved leave dates can be edited' }, { status: 409 })
      }

      const { data, error } = await admin.rpc('edit_approved_leave_dates', {
        p_application_id: id,
        p_org_id: profile.organization_id,
        p_editor_id: user.id,
        p_start_date: startDate,
        p_end_date: endDate,
        p_review_note: reviewNote || null,
      })
      if (error) {
        const rawMessage = error.message?.replace(/^Error:\s*/, '') ?? ''
        const knownMessage = [
          'Only an owner or admin can edit approved leave dates',
          'Leave application not found',
          'Only approved leave dates can be edited',
          'Enter a valid leave date range',
          'A leave application cannot span more than 366 calendar days',
          'The selected range contains no leave days',
          'Payroll has already been processed for part of this leave period',
          'Attendance already exists for:',
          'Attendance changed while editing approved leave dates',
          'Leave cannot begin before the employee joining date',
        ].find((message) => rawMessage.includes(message))
        const isOverlap = error.code === '23P01'
        if (!knownMessage && !isOverlap) {
          console.error('Edit approved leave dates RPC error:', error)
          return NextResponse.json({ error: 'Unable to edit approved leave dates' }, { status: 500 })
        }
        const message = isOverlap
          ? 'The new dates overlap another pending or approved leave application'
          : rawMessage
        return NextResponse.json({ error: message }, { status: knownMessage?.includes('not found') ? 404 : 409 })
      }

      const updated = Array.isArray(data) ? data[0] : data
      const staffName = Array.isArray(existing.staff) ? existing.staff[0]?.full_name : existing.staff?.full_name
      await logAudit({
        orgId: profile.organization_id,
        userId: user.id,
        userName: profile.full_name,
        action: 'update',
        entityType: 'leave_application',
        entityId: id,
        entityLabel: `${staffName ?? 'Employee'}: approved leave dates changed`,
        changes: {
          start_date: { before: existing.start_date, after: startDate },
          end_date: { before: existing.end_date, after: endDate },
        },
      })
      return NextResponse.json(updated)
    }

    const { data: staff } = await admin
      .from('staff')
      .select('id, organization_id, full_name')
      .eq('organization_id', profile.organization_id)
      .eq('user_id', user.id)
      .eq('employment_status', 'active')
      .maybeSingle()

    if (!staff) {
      return NextResponse.json({ error: 'Your login is not linked to an active staff profile' }, { status: 403 })
    }

    const { data: existing } = await admin
      .from('leave_applications')
      .select('*')
      .eq('id', id)
      .eq('organization_id', profile.organization_id)
      .eq('staff_id', staff.id)
      .maybeSingle()

    if (!existing) return NextResponse.json({ error: 'Leave application not found' }, { status: 404 })
    if (existing.status !== 'pending') {
      return NextResponse.json({ error: 'Only a pending leave application can be cancelled' }, { status: 409 })
    }

    const { data, error } = await admin
      .from('leave_applications')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('organization_id', profile.organization_id)
      .eq('staff_id', staff.id)
      .eq('status', 'pending')
      .select('*')
      .maybeSingle()

    if (error) return NextResponse.json({ error: error.message }, { status: 409 })
    if (!data) {
      return NextResponse.json({ error: 'This leave application is no longer pending' }, { status: 409 })
    }

    await logAudit({
      orgId: profile.organization_id,
      userId: user.id,
      userName: profile.full_name,
      action: 'status_change',
      entityType: 'leave_application',
      entityId: id,
      entityLabel: `${staff.full_name}: ${existing.start_date} to ${existing.end_date}`,
      changes: { status: { before: 'pending', after: 'cancelled' } },
    })

    return NextResponse.json(data)
  } catch (error: unknown) {
    console.error('Cancel leave application error:', error)
    return NextResponse.json({ error: 'Unable to cancel the leave application' }, { status: 500 })
  }
}
