import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8').replace(/\r\n/g, '\n')

const invoices = read('src/app/(dashboard)/finance/invoices/page.tsx')
for (const marker of [
  "import { readPagedRows } from '@/lib/reportPaging'",
  "'invoice summary'",
  ".not('status', 'in', '(cancelled,written_off,draft)')",
  ".order('invoice_date', { ascending: true })",
  ".order('id', { ascending: true })",
  "invoiceType === 'credit_note' ? -1 : 1",
  '<strong>These figures are incomplete.</strong>',
]) {
  assert.ok(invoices.includes(marker), `invoice reconciliation missing: ${marker}`)
}

const reports = read('src/app/(dashboard)/reports/page.tsx')
assert.ok(reports.includes(".not('status', 'in', '(cancelled,written_off,draft)')"))
assert.ok(reports.includes("const postedInvoices = invoices.filter((invoice) => invoice.status !== 'draft')"))
assert.ok(reports.includes("invoiceType === 'credit_note' ? -1 : 1"))
assert.ok(reports.includes('invoiceSign(inv.invoice_type) * inv.total_amount'))

const exportRoute = read('src/app/api/reports/export/route.ts')
assert.ok(exportRoute.includes(".not('status', 'in', '(cancelled,written_off,draft)')"))

console.log('finance invoice reconciliation assertions passed')
