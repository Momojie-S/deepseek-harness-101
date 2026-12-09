/**
 * 冒烟测试：不起真 DSH，用一个假 Context 驱动插件的 apply()，用一个假中枢收上报、发指令、答工具。
 *
 * 覆盖：
 *   1. agent/created 上报 idle（字段完整）
 *   2. agent/status running 上报 running
 *   3. 429 + providerRetryAfterMs → blocked_quota，reset_source=provider-retry-after，且必须调 next()
 *   4. 429 无 Retry-After → 按 5 小时兜底窗口
 *   5. 非额度类失败不计入中断
 *   6. 会话工具注册：五个 workbench_*（claim/queue 带 minutes 声明），幂等（重复 created 不重复注册）
 *   7. 工具逐个转发 /api/tool：请求体带 host/sessionId/tool/arguments，minutes 原样进请求体，文本透传，render 输出 text
 *   8. ok:false → error 原样返回；HTTP 400 → 响应原样返回
 *   8. 中枢不在线 → 「工作台不在线」说明，不抛错
 *   9. 系统提示词段落：工具可见时含使用规矩（含一条龙交还点与提前交还要求）；不可见时空串
 *   10. 长轮询拿到 quota_resumed → followup 投进活会话（来源标记 workbench/notice）
 *   10b. occupancy_expiring / reservation_soon 新通知类型原样透传投进会话
 *   11. 冷会话（已被 dispose）拿到指令 → agents.resume 唤醒后再 followup
 *   12. fail-open：中枢不可达时不抛错、不产生未处理拒绝
 *   13. 插件卸载：停轮询、工具定义随清理消失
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
const toolRequests = [] // /api/tool 收到的请求体
let hubAlive = true
/** 工具应答脚本：(reqBody) => ({ status, body })；null = 默认 ok:true。 */
let toolScript = null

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
  if (url.pathname === '/api/tool' && req.method === 'POST') {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (!hubAlive) {
        res.writeHead(503)
        res.end()
        return
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      toolRequests.push(body)
      const scripted = toolScript === null ? { status: 200, body: JSON.stringify({ ok: true, text: `假中枢已收到 ${body.tool}` }) } : toolScript(body)
      res.writeHead(scripted.status, { 'content-type': 'application/json' })
      res.end(scripted.body)
    })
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

const agents = new Map()
const followups = []
const resumes = []
const promptSections = []

/**
 * 造一个假 agent：带自己的作用域 ctx（tools.register 会真的存下定义、可查可删；
 * effect 登记清理函数），并暴露 __toolDefs / __disposeCtx 给测试直接驱动与核对。
 */
const makeAgent = (id, cwd) => {
  const toolDefs = new Map()
  const ctxEffects = []
  const agent = {
    id,
    status: 'idle',
    session: { header: { cwd } },
    followup: (msg) => {
      followups.push({ sessionId: id, msg })
      agents.get(id).status = 'running'
    },
    ctx: {
      tools: {
        register: (def) => {
          if (toolDefs.has(def.name)) throw new Error(`同名工具已注册：${def.name}`)
          toolDefs.set(def.name, def)
          return () => toolDefs.delete(def.name)
        },
        get: (name) => toolDefs.get(name),
      },
      effect: (fn) => {
        const cleanup = fn()
        ctxEffects.push(cleanup)
        return async () => {
          if (cleanup !== undefined) await cleanup()
        }
      },
    },
  }
  agent.__toolDefs = toolDefs
  agent.__disposeCtx = async () => {
    for (const cleanup of ctxEffects.splice(0).reverse()) await cleanup()
  }
  return agent
}

const fakeAgent = makeAgent('sess_fake1', 'D:/code/workspace/demo')
agents.set('sess_fake1', fakeAgent)

/** 每个插件实例一套事件收集器，避免多实例互相覆盖（老写法踩过的坑）。 */
const makeFakeRootCtx = (collectors) => ({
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
  // 根层 tools.get 只服务于提示词段落的可见性判断：看主会话有没有这个工具
  tools: { get: (name) => fakeAgent.__toolDefs.get(name) },
  systemPrompt: {
    section: (section) => promptSections.push(section),
  },
  on: (event, handler) => {
    collectors.handlers.set(event, handler)
  },
  effect: (fn) => {
    const dispose = fn()
    collectors.effects.push(dispose)
  },
})

const mainCollectors = { handlers: new Map(), effects: [] }
const ctx = makeFakeRootCtx(mainCollectors)
const handlers = mainCollectors.handlers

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

const TOOL_NAMES = ['workbench_status', 'workbench_claim_desktop', 'workbench_release', 'workbench_queue', 'workbench_cancel']
const execOf = (agent) => ({ agent, signal: new AbortController().signal })

// ---- 1. created 上报 idle + 注册五个工具 ----
handlers.get('agent/created')({ agent: fakeAgent, source: 'startup' })
await waitFor(() => reports.some((r) => r.sessionId === 'sess_fake1'), 3000, 'created 上报')
{
  const r = reports.find((x) => x.sessionId === 'sess_fake1')
  assert.equal(r.host, 'dsh')
  assert.equal(r.status, 'idle')
  assert.equal(r.workspacePath, 'D:/code/workspace/demo')
  assert.equal(r.ownerPid, process.pid)
}
assert.deepEqual([...fakeAgent.__toolDefs.keys()].sort(), [...TOOL_NAMES].sort(), '应注册五个 workbench_* 工具')
// 幂等：重复的 agent/created 不应重复注册（同名会冲突）
handlers.get('agent/created')({ agent: fakeAgent, source: 'startup' })
assert.equal(fakeAgent.__toolDefs.size, 5, '重复挂载不应产生重复定义')
console.log('✓ 1. agent/created 上报 idle 且注册五个工具，重复挂载幂等')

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

// ---- 6. 五个工具逐个转发 /api/tool，minutes 原样随 arguments 带过去 ----
toolRequests.length = 0
{
  // 无参工具：请求体不该有 arguments 键
  const status = await fakeAgent.__toolDefs.get('workbench_status').execute({}, execOf(fakeAgent))
  assert.equal(status.ok, true)
  assert.match(status.text, /假中枢已收到 workbench_status/)
  // 带参工具：arguments 原样转发（claim 的 minutes）
  const claim = await fakeAgent.__toolDefs
    .get('workbench_claim_desktop')
    .execute({ note: '跑一把验收', minutes: 5 }, execOf(fakeAgent))
  assert.equal(claim.ok, true)
  // 排队的 minutes 同样原样转发
  const queue = await fakeAgent.__toolDefs
    .get('workbench_queue')
    .execute({ note: '排一下', minutes: 75 }, execOf(fakeAgent))
  assert.equal(queue.ok, true)
  // render 把 text 变成模型可见内容
  const blocks = fakeAgent.__toolDefs.get('workbench_status').output.render(null, claim)
  assert.deepEqual(blocks, [{ type: 'text', text: claim.text }])
  // 工具定义里带 minutes 参数声明（claim 与 queue）。
  // 注意 defineTool 会把逐属性声明编译成 JSON Schema 对象根，所以路径是 parameters.properties.minutes。
  const claimParams = fakeAgent.__toolDefs.get('workbench_claim_desktop').parameters
  assert.equal(claimParams.properties?.minutes?.type, 'number', 'claim 应声明 minutes 参数')
  assert.match(claimParams.properties?.minutes?.description ?? '', /45 分钟后占用会被收回/)
  const queueParams = fakeAgent.__toolDefs.get('workbench_queue').parameters
  assert.equal(queueParams.properties?.minutes?.type, 'number', 'queue 应声明 minutes 参数')
  assert.match(queueParams.properties?.minutes?.description ?? '', /排到时按这个时长给你留/)
}
await waitFor(() => toolRequests.length >= 3, 3000, '工具请求到达')
{
  assert.equal(toolRequests[0].host, 'dsh')
  assert.equal(toolRequests[0].sessionId, 'sess_fake1')
  assert.equal(toolRequests[0].tool, 'workbench_status')
  assert.ok(!('arguments' in toolRequests[0]), '无参调用不应带 arguments 键')
  assert.equal(toolRequests[1].sessionId, 'sess_fake1')
  assert.equal(toolRequests[1].tool, 'workbench_claim_desktop')
  assert.deepEqual(toolRequests[1].arguments, { note: '跑一把验收', minutes: 5 }, 'claim 的 minutes 应进请求体')
  assert.equal(toolRequests[2].sessionId, 'sess_fake1')
  assert.equal(toolRequests[2].tool, 'workbench_queue')
  assert.deepEqual(toolRequests[2].arguments, { note: '排一下', minutes: 75 }, 'queue 的 minutes 应进请求体')
}
console.log('✓ 6. 工具转发 /api/tool：身份由插件带上，minutes 原样进请求体，文本透传，render 正确')

// ---- 7. ok:false 与 HTTP 400 的透传 ----
{
  toolScript = () => ({ status: 200, body: JSON.stringify({ ok: false, error: '桌面已被别人占用' }) })
  const refused = await fakeAgent.__toolDefs.get('workbench_claim_desktop').execute({}, execOf(fakeAgent))
  assert.equal(refused.ok, false)
  assert.equal(refused.text, '桌面已被别人占用')

  toolScript = () => ({ status: 400, body: '{"error":"invalid_tool_call"}' })
  const bad = await fakeAgent.__toolDefs.get('workbench_queue').execute({}, execOf(fakeAgent))
  assert.equal(bad.ok, false)
  assert.equal(bad.text, '{"error":"invalid_tool_call"}')
  toolScript = null
}
console.log('✓ 7. ok:false 返回 error 原文，HTTP 400 返回响应原文')

// ---- 8. 中枢不在线 ----
{
  await new Promise((resolve) => fakeHub.close(resolve))
  const outcome = await fakeAgent.__toolDefs.get('workbench_status').execute({}, execOf(fakeAgent))
  assert.equal(outcome.ok, false)
  assert.match(outcome.text, /工作台不在线/)
  await new Promise((resolve) => fakeHub.listen(hubPort, '127.0.0.1', resolve))
  // 轮询循环在中枢挂掉时进了退避（10 秒），等它重连回来再继续后面的用例
  await waitFor(
    () => heldPolls.some((p) => p.key === keyOf('dsh', 'sess_fake1')),
    15000,
    '轮询在中枢恢复后重连',
  )
}
console.log('✓ 8. 中枢不在线时返回「工作台不在线」且不抛错')

// ---- 9. 系统提示词段落 ----
{
  const section = promptSections.find((s) => s.name === 'tool:workbench')
  assert.ok(section !== undefined, '应注册 tool:workbench 提示词段落')
  const visible = section.text({ scope: undefined })
  assert.match(visible, /workbench_claim_desktop/)
  assert.match(visible, /workbench_queue/)
  assert.match(visible, /workbench_release/)
  assert.match(visible, /workbench_status/)
  assert.match(visible, /不需要传会话身份/)
  assert.match(visible, /下个交还点/, '应提示工具回话带交还点信息')
  assert.match(visible, /立刻照做/, '应写明收到提前交还类通知要照做')
  // 工具不可见（如插件没挂上）时给空串，空段不会进渲染
  const savedGet = ctx.tools.get
  ctx.tools.get = () => undefined
  assert.equal(section.text({ scope: undefined }), '')
  ctx.tools.get = savedGet
}
console.log('✓ 9. 系统提示词段落含使用规矩，工具不可见时为空')

// ---- 10. quota_resumed → followup 投进活会话 ----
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
console.log('✓ 10. quota_resumed 投进活会话，来源标记 workbench/notice')

// ---- 10b. 新通知类型（一条龙优先这轮加的）原样透传 ----
{
  const before = followups.length
  pushInstruction({
    kind: 'occupancy_expiring',
    host: 'dsh',
    sessionId: 'sess_fake1',
    message: '工作台通知：你登记的桌面占用预计时间已到。',
    meta: {},
    createdAt: Date.now(),
  })
  await waitFor(() => followups.length > before, 4000, 'occupancy_expiring 投递')
  assert.match(followups.at(-1).msg.content[0].text, /预计时间已到/)

  const before2 = followups.length
  pushInstruction({
    kind: 'reservation_soon',
    host: 'dsh',
    sessionId: 'sess_fake1',
    message: '工作台通知：一条龙预约时段快到了。从现在起不要再开始任何需要鼠标键盘或游戏画面的新操作；手上正在做的一步做完就停手，并调用 workbench_release 交还实机。',
    meta: { reservation: '一条龙', startsAt: Date.now() + 600_000 },
    createdAt: Date.now(),
  })
  await waitFor(() => followups.length > before2, 4000, 'reservation_soon 投递')
  assert.match(followups.at(-1).msg.content[0].text, /交还实机/)
}
console.log('✓ 10b. occupancy_expiring / reservation_soon 新通知类型原样透传投进会话')

// ---- 11. 冷会话：dispose 后收到指令 → resume 再 followup ----
const cold = makeAgent('sess_cold', 'D:/code/workspace/cold')
agents.set('sess_cold', cold)
handlers.get('agent/created')({ agent: cold, source: 'resume' })
assert.equal(cold.__toolDefs.size, 5, '冷会话创建时也应拿到工具')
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
console.log('✓ 11. 冷会话被 resume 后收到 followup')

// ---- 12. fail-open：中枢不可达（独立实例、独立收集器）----
const deadReportsBefore = reports.length
const deadCollectors = { handlers: new Map(), effects: [] }
apply(makeFakeRootCtx(deadCollectors), {
  endpoint: `http://127.0.0.1:${deadPort}`,
  heartbeatMs: 600_000,
  pollHoldMs: 1500,
  enabled: true,
})
await sleep(300)
assert.equal(reports.length, deadReportsBefore, '中枢不可达时不应产生上报')
console.log('✓ 12. 中枢不可达时静默降级（fail-open）')

// ---- 13. 卸载：停轮询、工具定义消失 ----
for (const dispose of mainCollectors.effects.splice(0)) await dispose()
await sleep(100)
const pollsAtDispose = pollStarts.length
await sleep(600)
assert.equal(pollStarts.length, pollsAtDispose, '卸载后不应再发轮询')
assert.equal(fakeAgent.__toolDefs.size, 0, '主实例卸载后工具定义应随清理消失')
console.log('✓ 13. 插件卸载后停轮询、工具定义随清理消失')

// ---- 收尾 ----
// 先停掉 fail-open 实例的轮询（它会对死端口无限退避），再关假中枢，最后显式退出
for (const dispose of deadCollectors.effects.splice(0)) await dispose()
await new Promise((resolve) => fakeHub.close(resolve))
console.log('\n全部冒烟通过')
process.exit(0)
