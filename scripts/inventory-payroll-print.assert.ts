import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8').replace(/\r\n/g, '\n')

const inventory = read('src/app/(dashboard)/inventory/page.tsx')
for (const marker of [
  "import { OrgLetterhead } from '@/components/print/OrgLetterhead'",
  "import { PrintActions } from '@/components/print/PrintActions'",
  '<OrgLetterhead title="Inventory Report"',
  '<PrintActions label="Print Report" />',
  'flex flex-wrap gap-3 items-center print:hidden',
  'px-4 py-3 print:hidden',
  'px-4 py-3.5 text-right print:hidden',
  'print-report bg-white rounded-xl',
  'hidden lg:table-cell print:table-cell',
  '>Purchase Price</th>',
  '>Selling Price</th>',
]) {
  assert.ok(inventory.includes(marker), `inventory print report missing: ${marker}`)
}

const payroll = read('src/app/(dashboard)/payroll/page.tsx')
for (const marker of [
  "import { OrgLetterhead } from '@/components/print/OrgLetterhead'",
  "import { PrintActions } from '@/components/print/PrintActions'",
  '<OrgLetterhead title="Payroll Report"',
  '<PrintActions label="Print Report" />',
  'print-report bg-white rounded-xl',
  'bg-white rounded-xl border border-slate-200 p-5 print:hidden',
]) {
  assert.ok(payroll.includes(marker), `payroll print report missing: ${marker}`)
}

console.log('inventory and payroll print report assertions passed')
