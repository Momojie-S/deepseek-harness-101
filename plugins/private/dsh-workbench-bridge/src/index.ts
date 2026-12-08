/**
 * 工作台桥接（DSH 侧）。
 *
 * 职责只有三件：
 *   1. 把本进程内每个活会话的忙闲状态上报给中枢（agent/created、agent/status、心跳）
 *   2. 监听 agent/request-error，把 429 / 额度类失败落成一条中断台账
 *   3. 长轮询中枢拿指令，用 agent.followup() 把「额度恢复了」或「轮到你了」投进会话
 *
 * 为什么这些必须做成 DSH 进程内插件：`agent.followup()` 是进程内对象方法，
 * 外部服务拿不到；DSH 的冷会话也必须由宿主进程 `agents.resume()` 唤醒。
 * 因此本插件是「中枢的眼睛和手」，不含业务判断。
 *
 * 插件必须 fail-open：中枢不可达时静默降级，绝不影响会话正常工作。
 *
 * @module @momojie-s/dsh-workbench-bridge
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/cordis-plugin-timer' // side-effect: ctx.timer 类型
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent' // side-effect: agent 事件与 status 类型
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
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
// agents：枚举活会话 + 唤醒；timer：心跳与轮询节奏
export const inject = ['agents', 'timer']

export interface Config {
  /** 中枢服务地址（默认 http://127.0.0.1:21012）。 */
  endpoint?: string
  /** 会话心跳间隔（毫秒，默认 20000）。 */
  heartbeatMs?: number
  /** 长轮询挂起时长（毫秒，默认 25000）。 */
  pollHoldMs?: number
  /** 429 且无 Retry-After 时的兜底窗口（毫秒，默认 5 小时）。 */
  defaultQuotaWindowMs?: number
  /** 总开关（默认 true）。 */
  enabled?: boolean
}

export const Config: z<Config> = z.object({
  endpoint: z.string().default('http://127.0.0.1:21012'),
  heartbeatMs: z.number().min(1000).default(20_000),
  pollHoldMs: z.number().min(1000).default(25_000),
  defaultQuotaWindowMs: z.number().min(60_000).default(18_000_000),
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
  kind: 'quota_resumed' | 'queue_granted' | 'occupancy_stolen'
  host: string
  sessionId: string
  message: string
  meta: Record<string, string | number | null>
}

export function apply(ctx: Context, config: Config): void {
  if (config.enabled === false) return

  const endpoint = (config.endpoint ?? 'http://127.0.0.1:21012').replace(/\/+$/, '')
  const heartbeatMs = config.heartbeatMs ?? 20_000
  const pollHoldMs = config.pollHoldMs ?? 25_000
  const defaultQuotaWindowMs = config.defaultQuotaWindowMs ?? 18_000_000

  /** 每个活会话最近一次上报的状态；心跳复用。 */
  const status = new Map<SessionId, 'idle' | 'running' | 'blocked_quota'>()
  /** 每个会话已知的额度中断信息（等上报时一并带上）。 */
  const interruption = new Map<SessionId, NonNullable<SessionSnapshot['interruption']>>()
  /** 正在跑的轮询（每会话一个）。 */
  const polling = new Set<SessionId>()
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

  // ---- 会话生命周期 ----

  ctx.on('agent/created', ({ agent }) => {
    status.set(agent.id, agent.status === 'running' ? 'running' : 'idle')
    void report(agent)
    void pollLoop(agent.id)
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

  // 启动时给已有会话补一次状态（插件热加载/重启后的存量会话）
  for (const agent of ctx.agents.list()) {
    status.set(agent.id, agent.status === 'running' ? 'running' : 'idle')
    void report(agent)
    void pollLoop(agent.id)
  }

  ctx.effect(() => () => {
    stopping = true
    lifecycle.abort()
    clearInterval(heartbeatTimer)
  })
}
