/**
 * 工作台桥接（DSH 侧）。
 *
 * 职责有四件：
 *   1. 把本进程内每个活会话的忙闲状态上报给中枢（agent/created、agent/status、心跳）
 *   2. 监听 agent/request-error，把 429 / 额度类失败落成一条中断台账
 *   3. 长轮询中枢拿指令，用 agent.followup() 把「额度恢复了」或「轮到你了」投进会话
 *   4. 给每个会话注册五个 workbench_* 工具（绑定该会话自己的 id），内部转发中枢 /api/tool；
 *      并在系统提示词里补上「用桌面前先登记」的使用规矩
 *
 * 为什么工具由插件提供而不是会话直连中枢的 MCP：中枢的 MCP 地址是静态的，带不了会话 id，
 * 中枢只能靠「此刻唯一在跑的会话」猜调用者——两个会话同时在跑就认错。插件注册的工具天然
 * 绑定调用者自己的 agent.id，中枢不再需要猜。工具层只是转发：全部业务判断仍在中枢。
 *
 * 为什么这些必须做成 DSH 进程内插件：`agent.followup()` 是进程内对象方法，
 * 外部服务拿不到；DSH 的冷会话也必须由宿主进程 `agents.resume()` 唤醒。
 *
 * 插件必须 fail-open：中枢不可达时工具返回一句说明、上报静默降级，绝不影响会话正常工作。
 *
 * @module @momojie-s/dsh-workbench-bridge
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-timer' // side-effect: ctx.timer 类型
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent' // side-effect: agent 事件与 status 类型
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ParameterPropertySpec } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt' // side-effect: ctx.systemPrompt 类型
import z from '@deepseek-ai/schemastery'

/**
 * 工作台自己投进会话的消息带这个来源标记。
 *
 * dsh-llm 的 MessageSourceMap 是可合并扩展的联合：没有公共的 `plugin` 兜底 kind，
 * 每个生产者在自己的模块里声明（官方 dsh-schedule 就是这么做的）。声明后
 * UI 能按 `form: 'notice'` 把这条消息渲染成「一次发生的事」而不是用户发言。
 */
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    workbench: { kind: 'workbench' } & import('@deepseek-ai/dsh-llm').ContextFormed
  }
}

export const name = 'dsh-workbench-bridge'
// agents：枚举活会话 + 唤醒；timer：心跳与轮询节奏；
// tools：给每个会话注册作用域工具；systemPrompt：补「用桌面前先登记」的使用规矩
export const inject = ['agents', 'timer', 'tools', 'systemPrompt']

export interface Config {
  /** 中枢服务地址（默认 http://127.0.0.1:21012）。 */
  endpoint?: string
  /** 会话心跳间隔（毫秒，默认 20000）。 */
  heartbeatMs?: number
  /** 长轮询挂起时长（毫秒，默认 25000）。 */
  pollHoldMs?: number
  /** 429 且无 Retry-After 时的兜底窗口（毫秒，默认 5 小时）。 */
  defaultQuotaWindowMs?: number
  /** 工具转发中枢的单次超时（毫秒，默认 5000）。 */
  toolTimeoutMs?: number
  /** 总开关（默认 true）。 */
  enabled?: boolean
}

export const Config: z<Config> = z.object({
  endpoint: z.string().default('http://127.0.0.1:21012'),
  heartbeatMs: z.number().min(1000).default(20_000),
  pollHoldMs: z.number().min(1000).default(25_000),
  defaultQuotaWindowMs: z.number().min(60_000).default(18_000_000),
  toolTimeoutMs: z.number().min(1000).default(5_000),
  enabled: z.boolean().default(true),
}) as unknown as z<Config>

/** 一条上报给中枢的会话状态。 */
interface SessionSnapshot {
  host: 'dsh'
  sessionId: string
  status: 'idle' | 'running' | 'blocked_quota'
  workspacePath: string | null
  title: string | null
  ownerPid: number | null
  interruption?: {
    provider: string | null
    errorCode: string | null
    resetAt: number | null
    resetSource: string | null
    contextExcerpt: string | null
  } | null
}

/** 中枢下发的一条指令（字段与中枢 types.ts 对齐）。 */
interface Instruction {
  // 与中枢 types.ts 的 InstructionKind 对齐（2026-12-09 起多了占用到期提醒与一条龙预约提前通知）。
  // 投递逻辑只看 message，不按 kind 分支——新类型天然透传，这里声明是为了类型准确。
  kind:
    | 'quota_resumed'
    | 'queue_granted'
    | 'occupancy_stolen'
    | 'occupancy_expiring'
    | 'reservation_soon'
  host: string
  sessionId: string
  message: string
  meta: Record<string, string | number | null>
}

// ---- 会话工具：名字与参数必须与中枢 /api/tool 的五个工具一致 ----
//
// 名字不能改：中枢下发的通知正文里直接写着「调用 workbench_status」「调用 workbench_release」。
// 参数声明用 dsh-tools 的逐属性写法（编译成隐式对象根，会话 id 由插件在转发时带上，
// 所以模型参数里刻意没有 session_id —— 见 callHubTool）。

interface ToolSpec {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, ParameterPropertySpec>
}

const TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: 'workbench_status',
    description:
      '查看本机统一工作台的当前状态：所有 DSH/ZCode 会话的忙闲、桌面占用者、排队顺序、额度中断台账。' +
      '在需要知道「现在有没有别的会话在用电脑」「谁在等我」时调用。',
    parameters: {},
  },
  {
    name: 'workbench_claim_desktop',
    description:
      '登记「我接下来要用电脑桌面」（鼠标键盘、前台窗口、游戏画面、需要独占的浏览器操作），并报一个预计时长。' +
      '同一会话再次调用算延长占用、重新计时。成功返回持有状态；若已被别的会话占用，返回占用者和排队情况，' +
      '你可以选择排队或稍后再来。这是软锁：不会强制阻止别的会话，但大家应当先登记再动桌面。',
    parameters: {
      note: { type: 'string', description: '说明要做什么，便于别人判断要等多久。可省略。' },
      minutes: {
        type: 'number',
        description: '预计要用多久（分钟）。到点会提醒你；不延长也不释放，45 分钟后占用会被收回。默认 30，最长 240。',
      },
    },
  },
  {
    name: 'workbench_release',
    description:
      '释放「桌面占用」。用完桌面后调用，工作台会自动把名额放给排队中的下一位。' +
      '如果你不释放，预计时间到了会提醒你，再宽限 45 分钟就自动收回。',
    parameters: {},
  },
  {
    name: 'workbench_queue',
    description:
      '登记排队等桌面。桌面空出来后，工作台会通知你，并给你留出排队时报的预计时长。' +
      '还在排队时再调一次可以改预计时长。',
    parameters: {
      note: { type: 'string', description: '说明要做什么。可省略。' },
      minutes: {
        type: 'number',
        description: '预计要用多久（分钟）。排到时按这个时长给你留；不报默认 30，最长 240。',
      },
    },
  },
  {
    name: 'workbench_cancel',
    description: '取消自己的排队请求。',
    parameters: {},
  },
]

/** 工具统一返回值：text 原样来自中枢，模型看到的就是中枢的答复。 */
interface ToolCallOutcome {
  ok: boolean
  text: string
}

const TOOL_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean', required: true },
      text: { type: 'string', required: true },
    },
    additionalProperties: false,
  },
  render: (_args: unknown, value: unknown): ContentBlock[] => {
    const text = (value as { text?: unknown }).text
    return [{ type: 'text', text: typeof text === 'string' ? text : '' }]
  },
} as const

export function apply(ctx: Context, config: Config): void {
  if (config.enabled === false) return

  const endpoint = (config.endpoint ?? 'http://127.0.0.1:21012').replace(/\/+$/, '')
  const heartbeatMs = config.heartbeatMs ?? 20_000
  const pollHoldMs = config.pollHoldMs ?? 25_000
  const defaultQuotaWindowMs = config.defaultQuotaWindowMs ?? 18_000_000
  const toolTimeoutMs = config.toolTimeoutMs ?? 5_000

  /** 每个活会话最近一次上报的状态；心跳复用。 */
  const status = new Map<SessionId, 'idle' | 'running' | 'blocked_quota'>()
  /** 每个会话已知的额度中断信息（等上报时一并带上）。 */
  const interruption = new Map<SessionId, NonNullable<SessionSnapshot['interruption']>>()
  /** 正在跑的轮询（每会话一个）。 */
  const polling = new Set<SessionId>()
  /** 每个会话已挂上的工具清理函数（键是 String(agent.id)；插件卸载时统一跑；会话自己 dispose 时也会清）。 */
  const toolCleanups = new Map<string, () => void>()
  /** 插件卸载时中断所有在途请求（否则 dispose 要等长轮询自己超时）。 */
  const lifecycle = new AbortController()
  let stopping = false

  const log = (msg: string): void => {
    ctx.logger.info(`workbench-bridge: ${msg}`)
  }
  const warn = (msg: string): void => {
    ctx.logger.warn(`workbench-bridge: ${msg}`)
  }

  /** 从 agent 取工作区与标题。 */
  const describe = (agent: Agent): { workspacePath: string | null; title: string | null } => {
    const header = agent.session?.header as { cwd?: string } | undefined
    const workspacePath = typeof header?.cwd === 'string' ? header.cwd : null
    // 标题在会话日志里折叠，这里不额外读盘，留空；看板会先显示工作区。
    return { workspacePath, title: null }
  }

  const snapshot = (agent: Agent): SessionSnapshot => {
    const { workspacePath, title } = describe(agent)
    const s = status.get(agent.id) ?? (agent.status === 'running' ? 'running' : 'idle')
    const interrupt = interruption.get(agent.id)
    const base: SessionSnapshot = {
      host: 'dsh',
      sessionId: String(agent.id),
      status: s,
      workspacePath,
      title,
      ownerPid: process.pid,
    }
    if (s === 'blocked_quota' && interrupt !== undefined) {
      return { ...base, interruption: interrupt }
    }
    return base
  }

  /** POST 上报；失败只记 debug，不抛。 */
  const report = async (agent: Agent): Promise<void> => {
    if (stopping) return
    try {
      const res = await fetch(`${endpoint}/api/report`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(snapshot(agent)),
        signal: AbortSignal.timeout(5000),
      })
      if (!res.ok) warn(`上报失败 status=${res.status}`)
    } catch {
      // 中枢不在线属正常（未启动/正在重启），静默
    }
  }

  /** 构造一条投给会话的用户消息（来源标记见文件头的 MessageSourceMap 扩展）。 */
  const buildMessage = (text: string): UserMessage =>
    createUserMessage({
      content: [{ type: 'text', text }],
      source: {
        kind: 'workbench',
        form: 'notice',
        summary: boundContextSummary(text.split('\n')[0] ?? text),
      },
    })

  /** 把一条指令投进目标会话；冷会话先 resume。 */
  const deliver = async (instruction: Instruction): Promise<void> => {
    const sessionId = instruction.sessionId as SessionId
    const existing = ctx.agents.get(sessionId)
    if (existing !== undefined) {
      existing.followup(buildMessage(instruction.message))
      log(`已向 ${sessionId} 投递 ${instruction.kind}`)
      return
    }
    // 冷会话：恢复后投递（照 wechat-pad 的现成做法）
    try {
      const handle = await ctx.agents.resume({ resumeSessionId: sessionId })
      handle.agent.followup(buildMessage(instruction.message))
      log(`冷会话 ${sessionId} 已唤醒并投递 ${instruction.kind}`)
    } catch (error) {
      warn(`唤醒冷会话 ${sessionId} 失败: ${String(error)}`)
    }
  }

  /** 为一个会话维持长轮询。 */
  const pollLoop = async (sessionId: SessionId): Promise<void> => {
    if (polling.has(sessionId) || stopping) return
    polling.add(sessionId)
    try {
      while (!stopping) {
        const looked = ctx.agents.get(sessionId)
        if (looked === undefined) break
        let instructions: Instruction[] = []
        let retryDelayMs = 0
        try {
          const res = await fetch(
            `${endpoint}/api/poll?host=dsh&sessionId=${encodeURIComponent(String(sessionId))}`,
            {
              signal: AbortSignal.any([
                lifecycle.signal,
                AbortSignal.timeout(pollHoldMs + 10_000),
              ]),
            },
          )
          if (!res.ok) retryDelayMs = 5000
          else {
            const body = (await res.json()) as { instructions?: Instruction[] }
            instructions = body.instructions ?? []
          }
        } catch {
          // 中枢不可达（或插件正在卸载）：退避后重试，不阻塞会话
          if (stopping) break
          retryDelayMs = 10_000
        }
        if (retryDelayMs > 0) {
          await sleep(retryDelayMs)
          continue
        }
        for (const i of instructions) {
          if (stopping) break
          await deliver(i)
        }
      }
    } finally {
      polling.delete(sessionId)
    }
  }

  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      ctx.timer.setTimeout(resolve, ms)
    })

  // ---- 会话工具：转发中枢 /api/tool ----

  /**
   * 转发一次工具调用。会话身份在这里带上（agent.id），模型永远不用传 session_id。
   * 任何失败都转成模型看得懂的一句话，绝不抛——工具抛错会打断回合。
   */
  const callHubTool = async (
    sessionId: string,
    tool: string,
    rawArgs: unknown,
    turnSignal: AbortSignal | undefined,
  ): Promise<ToolCallOutcome> => {
    const args =
      rawArgs !== null && typeof rawArgs === 'object' && Object.keys(rawArgs).length > 0
        ? (rawArgs as Record<string, unknown>)
        : undefined
    try {
      const res = await fetch(`${endpoint}/api/tool`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          host: 'dsh',
          sessionId,
          tool,
          ...(args === undefined ? {} : { arguments: args }),
        }),
        signal: AbortSignal.any([
          lifecycle.signal,
          ...(turnSignal !== undefined ? [turnSignal] : []),
          AbortSignal.timeout(toolTimeoutMs),
        ]),
      })
      if (res.status === 400) {
        // 请求体不合约定：把中枢的原话带回去，方便排障
        const raw = await res.text()
        return { ok: false, text: raw.length > 0 ? raw : '工作台拒了这次请求（HTTP 400，请求体不合约定）。' }
      }
      if (!res.ok) {
        return { ok: false, text: `工作台返回了异常状态（HTTP ${res.status}），这次没有执行成功。` }
      }
      const body = (await res.json()) as { ok?: unknown; text?: unknown; error?: unknown }
      if (body.ok === true && typeof body.text === 'string') {
        return { ok: true, text: body.text }
      }
      if (body.ok === false) {
        return {
          ok: false,
          text:
            typeof body.error === 'string' && body.error.length > 0
              ? body.error
              : '工作台报告这次调用失败，但没有给出原因。',
        }
      }
      return { ok: false, text: '工作台返回了无法识别的响应，这次没有执行成功。' }
    } catch (error) {
      if (lifecycle.signal.aborted) return { ok: false, text: '工作台桥接插件正在卸载，这次没有执行。' }
      log(`工具 ${tool} 调用失败（session=${sessionId}）: ${error instanceof Error ? error.message : String(error)}`)
      return {
        ok: false,
        text: '工作台不在线，这次没有登记成功。可以稍后再试；在它恢复之前，先别开始需要独占桌面的操作。',
      }
    }
  }

  /** 在一个 agent 作用域里挂上五个工具；返回清理函数。 */
  const registerSessionTools = (agent: Agent): (() => void) | null => {
    const disposers: Array<() => void> = []
    for (const spec of TOOL_SPECS) {
      try {
        const dispose = agent.ctx.tools.register(
          defineTool({
            name: spec.name,
            description: spec.description,
            parameters: spec.parameters,
            output: TOOL_OUTPUT,
            // 纯转发 HTTP POST，本地无共享状态；中枢自己处理并发与去重
            isConcurrencySafe: () => true,
            execute: (rawArgs, exec) => callHubTool(String(agent.id), spec.name, rawArgs, exec?.signal),
          }),
        )
        disposers.push(dispose)
      } catch (error) {
        // 同名工具已在（热加载竞速等）：不致命，记一笔继续
        warn(`注册工具 ${spec.name} 失败（session=${String(agent.id)}）: ${String(error)}`)
      }
    }
    if (disposers.length === 0) return null
    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          /* 已被作用域收走，忽略 */
        }
      }
    }
  }

  /**
   * 给一个会话挂工具（幂等）。清理函数同时挂在 agent 自己的作用域上：
   * 会话 dispose 时工具随作用域收走；插件卸载时由根 effect 统一跑一遍兜底。
   */
  const attachSessionTools = (agent: Agent): void => {
    const key = String(agent.id)
    if (stopping || toolCleanups.has(key)) return
    let wrapper: () => void = () => {}
    const cleanup = agent.ctx.effect(() => {
      const disposeTools = registerSessionTools(agent)
      return async () => {
        disposeTools?.()
        if (toolCleanups.get(key) === wrapper) toolCleanups.delete(key)
      }
    }, 'workbench-bridge.tools()')
    wrapper = () => {
      void Promise.resolve(cleanup()).catch(() => {})
    }
    toolCleanups.set(key, wrapper)
  }

  /** 会话已经不在了：请中枢把这个会话的桌面占用直接结束（不是本人调用，走单独接口）。 */
  const releaseDesktop = async (sessionId: SessionId): Promise<void> => {
    try {
      await fetch(`${endpoint}/api/session-gone`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ host: 'dsh', sessionId }),
        signal: AbortSignal.timeout(5000),
      })
    } catch {
      // 中枢不在线：占用会由心跳超时兜底收回，这里静默
    }
  }

  // ---- 会话生命周期 ----

  ctx.on('agent/created', ({ agent }) => {
    status.set(agent.id, agent.status === 'running' ? 'running' : 'idle')
    void report(agent)
    void pollLoop(agent.id)
    attachSessionTools(agent)
    return undefined
  })

  ctx.on('agent/status', ({ agent, status: next }) => {
    // 额度中断后回合会落到 idle，但那不代表会话恢复了：保留 blocked_quota，
    // 直到它真的再跑起来（下一个 running）才清掉，看板才看得见"卡住了在等额度"。
    if (next === 'running') {
      interruption.delete(agent.id)
      status.set(agent.id, 'running')
    } else if (interruption.has(agent.id)) {
      status.set(agent.id, 'blocked_quota')
    } else {
      status.set(agent.id, 'idle')
    }
    void report(agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    status.delete(agent.id)
    interruption.delete(agent.id)
    // 会话没了（归档、删除、进程退出）：它要是正占着桌面，让中枢立刻把占用结束掉。
    // 上报一条 idle 不够——那只是状态，不能表达「这个会话已经不在了」。
    void releaseDesktop(agent.id)
  })

  // ---- 额度失败检测 ----
  //
  // 这是 waterfall 事件：必须调用 next() 交还给默认恢复策略，
  // 我们只在旁边记一笔台账、不改恢复行为。
  ctx.on('agent/request-error', ({ agent, provider, failure }, next) => {
    const isQuota =
      failure.status === 429 ||
      /quota|rate_limit|rate limit|insufficient/i.test(failure.code) ||
      /quota|额度|limit/i.test(failure.message)
    if (isQuota) {
      const now = Date.now()
      const fromRetryAfter =
        typeof failure.providerRetryAfterMs === 'number' && failure.providerRetryAfterMs > 0
          ? now + failure.providerRetryAfterMs
          : null
      const resetAt = fromRetryAfter ?? now + defaultQuotaWindowMs
      interruption.set(agent.id, {
        provider: provider ?? null,
        errorCode: failure.code ?? null,
        resetAt,
        resetSource: fromRetryAfter !== null ? 'provider-retry-after' : 'default-window',
        contextExcerpt: null,
      })
      status.set(agent.id, 'blocked_quota')
      log(
        `检测到额度失败 session=${String(agent.id)} provider=${provider ?? '?'} code=${failure.code} ` +
          `resetAt=${new Date(resetAt).toISOString()}`,
      )
      void report(agent)
    }
    return next()
  })

  // ---- 心跳：给中枢刷新 last_seen ----

  const heartbeat = (): void => {
    if (stopping) return
    for (const agent of ctx.agents.list()) {
      void report(agent)
    }
  }
  const heartbeatTimer = setInterval(heartbeat, heartbeatMs)
  heartbeatTimer.unref?.()

  // 启动时给已有会话补状态 + 补工具（插件热加载/重启后的存量会话）
  for (const agent of ctx.agents.list()) {
    status.set(agent.id, agent.status === 'running' ? 'running' : 'idle')
    void report(agent)
    void pollLoop(agent.id)
    attachSessionTools(agent)
  }

  // ---- 系统提示词：使用规矩（撤掉 MCP 直连后，随 MCP instructions 进来的那段话没有了） ----

  ctx.systemPrompt.section({
    name: 'tool:workbench',
    order: 116.8,
    // 与 schedspawn 同款守卫：会话里看不到工具时给空串，空段不会出现在渲染结果里
    text: (context) =>
      ctx.tools.get('workbench_status', context.scope) === undefined
        ? ''
        : [
            '本机有统一工作台。动手用电脑桌面前，先用 workbench_claim_desktop 登记；桌面被占用时可以 workbench_queue 排队；用完 workbench_release 释放。想看全局状态用 workbench_status。',
            '这五个 workbench_* 工具由本会话的桥接插件提供，调用时不需要传会话身份，插件会自动带上。',
            '工具回话末尾的「（下个交还点）…」表示一条龙（固定预约的实机让路时段）什么时候要接管实机；接近交还点时不要再开始需要鼠标键盘或游戏画面的新操作。',
            '收到工作台的「占用时间到了」或「提前交还实机」类通知，必须立刻照做：手上这一步做完就停手并调用 workbench_release，不要等被强制收回。',
          ].join('\n'),
  })

  ctx.effect(() => async () => {
    stopping = true
    lifecycle.abort()
    clearInterval(heartbeatTimer)
    const cleanups = [...toolCleanups.values()]
    toolCleanups.clear()
    await Promise.allSettled(cleanups.map((cleanup) => Promise.resolve(cleanup())))
  })
}
