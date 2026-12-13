/**
 * Show the naming rule against the machine's real clock, using a throwaway
 * store directory so the user's own entries are never read or written.
 *
 * Prints the fallback date, and the date for several schedules, so the
 * difference between "next run" and "tomorrow" is visible where it exists.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-demo-'))
const routes = new Map()
const renamed = []
const ctx = {
  logger: { info() {}, warn() {} },
  webServer: { register: (r) => { routes.set(r.path, r.handler); return () => {} } },
  tools: { register: () => () => {} },
  workspaceRegistry: { list: () => [{ id: 'ws', title: 'w', path: 'D:\\w' }], pinSession: async () => {} },
  sessionController: {
    list: async () => ({ items: [] }),
    create: async () => ({ sessionId: 's' }),
    rename: async (r) => { renamed.push(r.title); return { title: r.title, seq: 1 } },
    prompt: async () => ({ accepted: true }),
  },
  effect: (fn) => fn(),
}
apply(ctx, { storeDir: dir })

async function hit(handler, body, method = 'POST') {
  const req = {
    method,
    // Speak as the page does: the routes require `application/json` on writes.
    // (Admission is WebServer's job and is not modelled here.)
    headers: {
      host: '127.0.0.1:58511',
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
    },
    on(event, l) {
      if (event === 'data' && body !== undefined) l(Buffer.from(JSON.stringify(body)))
      if (event === 'end') l()
    },
    destroy() {},
  }
  const chunks = []
  handler(req, { writeHead() {}, end(t) { chunks.push(t) } })
  for (let i = 0; i < 200 && chunks.length === 0; i++) await new Promise((r) => setTimeout(r, 5))
  return JSON.parse(chunks[0])
}

const pad = (n) => String(n).padStart(2, '0')
const mmdd = (d) => pad(d.getMonth() + 1) + pad(d.getDate())
const dayName = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

const now = new Date()
const tomorrow = new Date(now.getTime())
tomorrow.setDate(tomorrow.getDate() + 1)
console.log(`现在: ${now.toDateString()} ${dayName[now.getDay()]} ${now.toTimeString().slice(0, 5)}`)
console.log(`"明天"会是: ${mmdd(tomorrow)}\n`)

// Fallback: schedule switched off.
await hit(routes.get('/dsh-handoff/api/cron'), { enabled: false })
let state = await hit(routes.get('/dsh-handoff/api/state'), undefined, 'GET')
console.log(`定时已停用 → 预览: ${state.entries.length === 0 ? '(先建条目)' : state.entries[0].previewTitle}`)

const created = await hit(routes.get('/dsh-handoff/api/entry'), {
  action: 'create', command: 'x', prefix: '演示', workspaceId: 'ws',
})
const id = created.entries[0].id
state = await hit(routes.get('/dsh-handoff/api/state'), undefined, 'GET')
console.log(`停用定时 → 预览 ${state.entries[0].previewTitle}  (下一个工作日)\n`)

// With schedules.
for (const expr of ['40 16 * * 1-5', '0 9 * * 1', '0 9 * * 5', '0 9 1 * *']) {
  await hit(routes.get('/dsh-handoff/api/cron'), { cron: expr, enabled: true })
  state = await hit(routes.get('/dsh-handoff/api/state'), undefined, 'GET')
  if (state.nextRuns.length === 0) {
    console.log(`${expr.padEnd(16)} → 无下次执行`)
    continue
  }
  const next = new Date(state.nextRuns[0])
  const preview = state.entries.find((e) => e.id === id).previewTitle
  console.log(
    `${expr.padEnd(16)} → 下次 ${next.toDateString()} ${dayName[next.getDay()]}  `
    + `预览 ${preview}  ${mmdd(next) === mmdd(tomorrow) ? '(与"明天"相同)' : '(与"明天"不同)'}`,
  )
}

fs.rmSync(dir, { recursive: true, force: true })
// The plugin keeps a ticker alive; exit explicitly so this demo terminates.
process.exit(0)