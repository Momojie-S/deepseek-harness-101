/**
 * 冒烟测试：不起真 DSH，用一个假 Context 驱动插件的 apply()，用一个假中枢收上报、发指令。
 *
 * 覆盖：
 *   1. agent/created 上报 idle（字段完整）
 *   2. agent/status running 上报 running
 *   3. 429 + providerRetryAfterMs → blocked_quota，reset_source=provider-retry-after，且必须调 next()
 *   4. 429 无 Retry-After → 按 5 小时兜底窗口
 *   5. 非额度类失败不计入中断
 *   6. 长轮询拿到 quota_resumed → followup 投进活会话（来源标记 workbench/notice）
 *   7. 冷会话（已被 dispose）拿到指令 → agents.resume 唤醒后再 followup
 *   8. fail-open：中枢不可达时不抛错、不产生未处理拒绝
 *   9. 插件卸载后不再发轮询（在途请求被中断）
 *
 * 运行：node test-bridge.mjs（先 node scripts/build.mjs）
 */
import http from 'node:http'
import assert from 'node:assert/strict'

const { apply } = await import('./lib/index.js')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 等到 predicate 成立，最多 timeoutMs；超时抛错（比固定 sleep 稳定）。 */
async function waitFor(predicate, timeoutMs = 3000, label = '条件') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await sleep(20)
  }
}

// ---------- 假中枢 ----------

const reports = []
const queued = new Map() // key -> Instruction[]
const heldPolls = [] // { key, reply }
const pollStarts = []
let hubAlive = true

const keyOf = (host, sessionId) => `${host}\u0000${sessionId}`

function pushInstruction(instruction) {
  const k = keyOf(instruction.host, instruction.sessionId)
  const idx = heldPolls.findIndex((p) => p.key === k)
  if (idx >= 0) {
    const [p] = heldPolls.splice(idx, 1)
    p.reply([instruction])
    return
  }
  const list = queued.get(k) ?? []
  list.push(instruction)
  queued.set(k, list)
}

const fakeHub = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (url.pathname === '/api/report' && req.method === 'POST') {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (!hubAlive) {
        res.writeHead(503)
        res.end()
        return
      }
      reports.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
    return
  }
  if (url.pathname === '/api/poll') {
    pollStarts.push(Date.now())
    if (!hubAlive) {
      res.writeHead(503)
      res.end()
      return
    }
    const host = url.searchParams.get('host')
    const sessionId = url.searchParams.get('sessionId')
    const k = keyOf(host, sessionId)
    const reply = (instructions) => {
      if (res.writableEnded) return
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ instructions }))
    }
    const pending = queued.get(k)
    if (pending !== undefined && pending.length > 0) {
      queued.delete(k)
      reply(pending)
      return
    }
    const entry = { key: k, reply }
    heldPolls.push(entry)
    req.on('close', () => {
      const i = heldPolls.indexOf(entry)
      if (i >= 0) heldPolls.splice(i, 1)
    })
    setTimeout(() => {
      const i = heldPolls.indexOf(entry)
      if (i >= 0) {
        heldPolls.splice(i, 1)
        reply([])
      }
    }, 1500)
    return
  }
  res.writeHead(404)
  res.end()
})

await new Promise((resolve) => fakeHub.listen(0, '127.0.0.1', resolve))
const hubPort = fakeHub.address().port
const deadPort = await new Promise((resolve) => {
  const s = http.createServer()
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port
    s.close(() => resolve(p))
  })
})

// ---------- 假 Context ----------

const handlers = new Map()
const agents = new Map()
const followups = []
const resumes = []
let disposed = false

const makeAgent = (id, cwd) => ({
  id,
  status: 'idle',
  session: { header: { cwd } },
  followup: (msg) => {
    followups.push({ sessionId: id, msg })
    agents.get(id).status = 'running'
  },
})

const fakeAgent = makeAgent('sess_fake1', 'D:/code/workspace/demo')
agents.set('sess_fake1', fakeAgent)

const ctx = {
  logger: { info: () => {}, warn: () => {} },
  timer: {
    setTimeout: (fn, ms) => {
      const t = setTimeout(fn, ms)
      return () => clearTimeout(t)
    },
  },
  agents: {
    get: (id) => agents.get(String(id)),
    list: () => [...agents.values()],
    resume: async ({ resumeSessionId }) => {
      resumes.push(String(resumeSessionId))
      const a = makeAgent(String(resumeSessionId), 'D:/code/workspace/resumed')
      agents.set(String(resumeSessionId), a)
      return { agent: a, dispose: async () => {} }
    },
  },
  on: (event, handler) => {
    handlers.set(event, handler)
  },
  effect: (fn) => {
    const dispose = fn()
    handlers.set('__dispose', dispose)
  },
}

const endpoint = `http://127.0.0.1:${hubPort}`
apply(ctx, {
  endpoint,
  heartbeatMs: 600_000, // 关掉心跳，避免干扰断言
  pollHoldMs: 1500,
  defaultQuotaWindowMs: 18_000_000,
  enabled: true,
})

await waitFor(() => reports.some((r) => r.sessionId === 'sess_fake1'), 3000, '启动时的存量上报')
reports.length = 0

// ---- 1. created 上报 idle ----
handlers.get('agent/created')({ agent: fakeAgent, source: 'startup' })
await waitFor(() => reports.some((r) => r.sessionId === 'sess_fake1'), 3000, 'created 上报')
{
  const r = reports.find((x) => x.sessionId === 'sess_fake1')
  assert.equal(r.host, 'dsh')
  assert.equal(r.status, 'idle')
  assert.equal(r.workspacePath, 'D:/code/workspace/demo')
  assert.equal(r.ownerPid, process.pid)
}
console.log('✓ 1. agent/created 上报 idle，字段完整')

// ---- 2. status running ----
reports.length = 0
handlers.get('agent/status')({ agent: fakeAgent, status: 'running' })
await waitFor(() => reports.some((r) => r.status === 'running'), 3000, 'running 上报')
console.log('✓ 2. agent/status running 上报 running')

// ---- 3. 429 + providerRetryAfterMs ----
reports.length = 0
let nextCalled = false
const t0 = Date.now()
await handlers.get('agent/request-error')(
  {
    agent: fakeAgent,
    turn: 1,
    step: 1,
    provider: 'account:bigmodel',
    failure: {
      message: '[1308][已达到 5 小时的使用上限]',
      code: 'RATE_LIMIT',
      status: 429,
      providerRetryAfterMs: 600_000,
    },
    retryPolicy: undefined,
    signal: new AbortController().signal,
  },
  async () => {
    nextCalled = true
    return undefined
  },
)
await waitFor(() => reports.some((r) => r.status === 'blocked_quota'), 3000, 'blocked_quota 上报')
{
  const blocked = reports.find((r) => r.status === 'blocked_quota')
  assert.equal(blocked.interruption.errorCode, 'RATE_LIMIT')
  assert.equal(blocked.interruption.provider, 'account:bigmodel')
  assert.equal(blocked.interruption.resetSource, 'provider-retry-after')
  assert.ok(Math.abs(blocked.interruption.resetAt - (t0 + 600_000)) < 5000, 'resetAt 应取 Retry-After')
  assert.equal(nextCalled, true, 'waterfall 必须调用 next() 交还默认恢复策略')
}
console.log('✓ 3. 429 + Retry-After 落 blocked_quota，resetAt 正确，next() 已调用')

// ---- 4. 429 无 Retry-After → 兜底窗口 ----
reports.length = 0
const t1 = Date.now()
await handlers.get('agent/request-error')(
  {
    agent: fakeAgent,
    turn: 1,
    step: 1,
    provider: 'zai-coding-cn',
    failure: { message: 'quota exhausted', code: 'INSUFFICIENT_QUOTA', status: 429 },
    retryPolicy: undefined,
    signal: new AbortController().signal,
  },
  async () => undefined,
)
await waitFor(() => reports.some((r) => r.status === 'blocked_quota'), 3000, '兜底窗口上报')
{
  const blocked = reports.find((r) => r.status === 'blocked_quota')
  assert.equal(blocked.interruption.resetSource, 'default-window')
  assert.ok(Math.abs(blocked.interruption.resetAt - (t1 + 18_000_000)) < 5000, '应按 5 小时兜底')
}
console.log('✓ 4. 429 无 Retry-After 时按 5 小时窗口兜底')

// ---- 5. 非额度失败不计入 ----
reports.length = 0
await handlers.get('agent/request-error')(
  {
    agent: fakeAgent,
    turn: 1,
    step: 1,
    provider: 'deepseek',
    failure: { message: 'invalid request', code: 'INVALID_REQUEST', status: 400 },
    retryPolicy: undefined,
    signal: new AbortController().signal,
  },
  async () => undefined,
)
await sleep(200)
assert.equal(reports.filter((r) => r.status === 'blocked_quota').length, 0, '400 不应产生中断')
console.log('✓ 5. 非额度类失败不产生中断台账')

// ---- 6. quota_resumed → followup 投进活会话 ----
handlers.get('agent/status')({ agent: fakeAgent, status: 'idle' })
pushInstruction({
  kind: 'quota_resumed',
  host: 'dsh',
  sessionId: 'sess_fake1',
  message: '额度已恢复，请继续。\n如已完成请忽略。',
  meta: { interruptionId: 7 },
  createdAt: Date.now(),
})
await waitFor(() => followups.length >= 1, 4000, 'followup 投递')
{
  const f = followups[0]
  assert.equal(f.sessionId, 'sess_fake1')
  assert.match(f.msg.content[0].text, /额度已恢复/)
  assert.equal(f.msg.source.kind, 'workbench')
  assert.equal(f.msg.source.form, 'notice')
  assert.ok(typeof f.msg.source.summary === 'string' && f.msg.source.summary.length > 0)
  assert.equal(f.msg.role, 'user')
  assert.ok(typeof f.msg.id === 'string' && f.msg.id.length > 0)
}
console.log('✓ 6. quota_resumed 投进活会话，来源标记 workbench/notice')

// ---- 7. 冷会话：dispose 后收到指令 → resume 再 followup ----
const cold = makeAgent('sess_cold', 'D:/code/workspace/cold')
agents.set('sess_cold', cold)
handlers.get('agent/created')({ agent: cold, source: 'resume' })
// 等它真的挂起一支轮询，再把会话从注册表里摘掉（模拟会话被关掉）
await waitFor(() => heldPolls.some((p) => p.key === keyOf('dsh', 'sess_cold')), 4000, '冷会话轮询挂起')
agents.delete('sess_cold')
const before = followups.length
pushInstruction({
  kind: 'queue_granted',
  host: 'dsh',
  sessionId: 'sess_cold',
  message: '轮到你了。',
  meta: { queueId: 3 },
  createdAt: Date.now(),
})
await waitFor(() => resumes.includes('sess_cold'), 4000, 'resume 冷会话')
await waitFor(() => followups.length > before, 4000, '冷会话 followup')
{
  const f = followups[followups.length - 1]
  assert.equal(f.sessionId, 'sess_cold')
  assert.match(f.msg.content[0].text, /轮到你了/)
}
console.log('✓ 7. 冷会话被 resume 后收到 followup')

// ---- 8. fail-open：中枢不可达 ----
const deadReportsBefore = reports.length
apply(
  {
    ...ctx,
    logger: { info: () => {}, warn: () => {} },
    effect: (fn) => {
      const d = fn()
      d()
    },
  },
  { endpoint: `http://127.0.0.1:${deadPort}`, heartbeatMs: 600_000, pollHoldMs: 1500, enabled: true },
)
await sleep(300)
assert.equal(reports.length, deadReportsBefore, '中枢不可达时不应产生上报')
assert.equal(disposed, false)
console.log('✓ 8. 中枢不可达时静默降级（fail-open）')

// ---- 9. 卸载后停止轮询 ----
handlers.get('__dispose')()
disposed = true
await sleep(100)
const pollsAtDispose = pollStarts.length
await sleep(600)
assert.equal(pollStarts.length, pollsAtDispose, '卸载后不应再发轮询')
console.log('✓ 9. 插件卸载后不再轮询（在途请求被中断）')

// ---- 收尾 ----
await new Promise((resolve) => fakeHub.close(resolve))
console.log('\n全部冒烟通过')
