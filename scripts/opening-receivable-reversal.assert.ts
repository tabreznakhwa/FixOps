import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const read = (path: string) => readFileSync(resolve(root, path), 'utf8').replace(/\r\n/g, '\n')

const source = read('src/app/(dashboard)/finance/receivables/receivables.server.ts')
for (const marker of [
  "query = query.is('reversal_posting_id', null)",
  "probe = probe.is('reversal_posting_id', null)",
  'reversal_posting_id: string | null',
  'invoice_date, reversal_posting_id, customers',
]) {
  assert.ok(source.includes(marker), `opening receivable reversal filter missing: ${marker}`)
}

const api = read('src/app/api/opening-receivables/route.ts')
assert.ok(api.includes("admin.rpc('reverse_opening_receivable'"))
assert.ok(api.includes('p_opening_receivable_id: id'))

console.log('opening receivable reversal assertions passed')
