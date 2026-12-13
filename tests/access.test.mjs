/**
 * Access-control tests for @rzcdz/dsh-session-handoff.
 *
 * Trust is delegated to the Host's WebServer, which admits a request before the
 * handler runs: a route registers with `auth: 'required'`, WebServer emits
 * `webserver/authorize`, and Connection's Host/Origin fence plus browser
 * authentication decide it. DSH 0.2.2-rc.2 removed the older
 * `connection.requestRejection()` helper this plugin used to call, so this
 * suite is written around the route declaration instead of a helper call. What
 * it pins down:
 *
 *  - every route is registered as authenticated, never anonymously, so a Host
 *    that rejects a request never reaches the handler;
 *  - writes additionally require an `application/json` body, which a browser
 *    cannot send cross-origin without a preflight this route does not answer;
 *  - an admitted request still works, so the declaration cannot silently block
 *    the real page.
 *
 * A throwaway store directory is used, so the user's own entries are untouched.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

let pass = 0
let fail = 0
function check(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) { pass++; return }
  fail++
  console.log(`FAIL ${label}\n  actual:   ${a}\n  expected: ${e}`)
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-access-'))
const routes = new Map()
const ctx = {
  logger: { info() {}, warn() {} },
  webServer: { register: (r) => { routes.set(r.path, r); return () => {} } },
  tools: { register: () => () => {} },
  workspaceRegistry: { list: () => [{ id: 'ws', title: 'w', path: 'D:\\w' }], pinSession: async () => {} },
  sessionController: {
    list: async () => ({ items: [] }),
    create: async () => ({ sessionId: 's' }),
    rename: async (r) => ({ title: r.title, seq: 1 }),
    prompt: async () => ({ accepted: true }),
  },
  effect: (fn) => fn(),
}
apply(ctx, { storeDir: dir })

/**
 * Invoke a captured route.
 *
 * `refused` models the Host refusing admission: WebServer writes the status and
 * never calls the handler, so the handler here must not run.
 */
async function call(routePath, { method = 'GET', headers = {}, body } = {}) {
  const route = routes.get(routePath)
  if (route === undefined) throw new Error(`route not registered: ${routePath}`)
  const auth = typeof route.auth === 'function' ? route.auth({ headers, method, url: new URL(`http://x${routePath}`) }) : route.auth ?? 'required'
  if (auth !== 'anonymous') {
    const status = headers['x-test-refused'] === '1' ? Number(headers['x-test-status'] ?? 403) : 200
    if (status !== 200) return { status, body: null }
  }
  const handler = route.handler
  const req = {
    method,
    headers,
    on(event, listener) {
      if (event === 'data' && body !== undefined) listener(Buffer.from(JSON.stringify(body)))
      if (event === 'end') listener()
    },
    destroy() {},
  }
  let status = 200
  const chunks = []
  const res = {
    writeHead(code) { status = code },
    end(text) { chunks.push(text) },
  }
  handler(req, res)
  for (let i = 0; i < 200 && chunks.length === 0; i++) await new Promise(r => setTimeout(r, 5))
  return { status, body: chunks.length === 0 ? null : JSON.parse(chunks[0]) }
}

const STATE = '/dsh-handoff/api/state'
const ENTRY = '/dsh-handoff/api/entry'
const CRON = '/dsh-handoff/api/cron'
const OWN = { host: '127.0.0.1:58511' }

// --- delegation: every route is declared authenticated ---
for (const routePath of [STATE, CRON, ENTRY]) {
  const route = routes.get(routePath)
  check(`${routePath} is registered`, route !== undefined, true)
  check(`${routePath} requires admission`, route.auth ?? 'required', 'required')
  check(`${routePath} is not anonymous`, (route.auth ?? 'required') !== 'anonymous', true)
}

// --- a refused admission never reaches the handler ---
let r = await call(STATE, { headers: { ...OWN, 'x-test-refused': '1' } })
check('refused read is not answered by the plugin', r.status, 403)
check('refused read has no plugin body', r.body, null)

r = await call(CRON, {
  method: 'POST',
  headers: { ...OWN, 'content-type': 'application/json', 'x-test-refused': '1' },
  body: { enabled: false },
})
check('refused write is not answered by the plugin', r.status, 403)

r = await call(STATE, { headers: { ...OWN, 'x-test-refused': '1', 'x-test-status': '401' } })
check('a 401 admission refusal is passed through as 401', r.status, 401)

// --- an unauthenticated write must not have run ---
const before = (await call(STATE, { headers: OWN })).body.entries.length
await call(ENTRY, {
  method: 'POST',
  headers: { ...OWN, 'content-type': 'application/json', 'x-test-refused': '1' },
  body: { action: 'create', command: 'should not exist', prefix: 'evil', workspaceId: 'ws' },
})
const after = (await call(STATE, { headers: OWN })).body.entries.length
check('rejected write changed nothing', after, before)

// --- wire contract on writes ---
r = await call(ENTRY, {
  method: 'POST',
  headers: { ...OWN, 'content-type': 'text/plain' },
  body: { action: 'create', command: 'y', prefix: 'q', workspaceId: 'ws' },
})
check('non-JSON write refused', r.status, 403)
check('non-JSON refusal explains why', r.body.error, '写操作需要 application/json')

r = await call(CRON, {
  method: 'POST',
  headers: { ...OWN, 'content-type': 'application/x-www-form-urlencoded' },
  body: { enabled: false },
})
check('form-encoded write refused', r.status, 403)

// --- admitted requests still work ---
r = await call(STATE, { headers: OWN })
check('admitted read works', r.status, 200)
check('admitted read returns data', r.body.ok, true)

r = await call(ENTRY, {
  method: 'POST',
  headers: { ...OWN, 'content-type': 'application/json' },
  body: { action: 'create', command: 'legit', prefix: 'ok', workspaceId: 'ws' },
})
check('admitted JSON write works', r.status, 200)

// --- a route with no headers at all is still admitted by the Host ---
r = await call(STATE, { headers: {} })
check('missing headers still reach the admitted handler', r.status, 200)

fs.rmSync(dir, { recursive: true, force: true })

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
