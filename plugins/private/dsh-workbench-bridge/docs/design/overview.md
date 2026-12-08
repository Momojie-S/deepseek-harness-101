# dsh-workbench-bridge 设计总览

> 上层背景（为什么要做工作台、ZCode 侧为什么只能那样做）见本仓 `docs/workbench/设计与交接.md`。
> 本文只讲 DSH 侧这个插件：它是什么、为什么这么写、边界在哪。

## 目标

给统一工作台当「DSH 的眼睛和手」：

1. **眼睛**：把本进程内每个活会话的忙闲上报给中枢（`agent/created` / `agent/status` / 心跳）。
2. **耳朵**：监听 `agent/request-error`，把 429 / 额度类失败落成一条中断台账。
3. **手**：长轮询中枢拿指令，用 `agent.followup()` 把「额度恢复了」「轮到你了」投进会话；冷会话先 `agents.resume()`。

## 非目标

- 不做任何业务判断（该不该唤醒、怎么排队都在中枢）。
- 不拦工具、不改模型行为（唯一的例外是 `agent/request-error` 这个 waterfall 事件必须把 `next()` 交回去）。
- 不管 ZCode（那边有独立插件，且只能靠钩子 + 中枢写 automations）。

## 为什么必须是进程内插件

`agent.followup()` 是进程内对象方法、`agents.resume()` 也只在宿主进程里可用——外部服务拿不到。所以中枢只能
「暴露指令、等插件来拉」，不能反向连插件（中枢因此不需要知道插件怎么实现）。

## 关键决策

- **D1 状态走普通 HTTP，不走 MCP**：MCP 只在模型调工具时才通，做不了 20 秒粒度的心跳。
- **D2 `agent/request-error` 只记台账、不改恢复**：它是 waterfall 事件，配合 `llm-retry` 的退避重试，
  插件在旁边记一笔然后 `return next()`。落终态之后会话才真的停住。
- **D3 额度中断后不把会话标成 idle**：429 之后回合会落到 idle，但那不是「恢复」。插件保留 `blocked_quota`，
  直到下一个 `running` 才清掉——否则看板上「等额度」和「闲着呢」长得一模一样。
- **D4 消息来源用自定义 kind + `form:'notice'`**：`dsh-llm` 的 `MessageSourceMap` 是可合并扩展的联合，
  官方明确「没有公共的 `plugin` 兜底 kind」（`dsh-schedule` 就是这么声明 `schedule` 的）。本插件
  `declare module` 扩了 `workbench`，并带 `form: 'notice'` 让界面按「发生了一件事」渲染，而不是当成用户发言。
- **D5 卸载即断**：插件用 `AbortController` 把在途上报与长轮询一起中断。不这么做，`dispose` 要等最长 25 秒
  （长轮询自己超时），热重载时表现为「插件卸载了但还在发请求」。
- **D6 心跳用 `setInterval` 而不是 `ctx.timer`**：心跳是纯副作用、不需要参与 cordis 的定时器作用域；
  dispose 里显式 `clearInterval`。`sleep()` 才走 `ctx.timer`（要能被作用域回收）。

## 事件契约（读自 `@deepseek-ai/dsh-agent` 0.2.2-rc.5 的 `runtime-types.d.ts`）

| 事件 | 模式 | payload | 本插件的处理 |
|---|---|---|---|
| `agent/created` | serial，`undefined \| Promise<undefined>` | `{ agent, source, signal? }` | 登记状态、上报、起轮询；**必须 `return undefined`** |
| `agent/status` | emit | `{ agent, status: 'idle' \| 'running' }` | 更新状态并上报（额度中断期间保持 blocked 语义） |
| `agent/disposed` | emit | `{ agent }` | 清掉本地状态与中断标记 |
| `agent/request-error` | waterfall | `{ agent, turn, step, provider, failure, retryPolicy, signal }` | 429 / 额度类→落台账；**必须 `return next()`** |

## 生命周期清理

用 `ctx.effect(() => () => { stopping = true; lifecycle.abort(); clearInterval(heartbeatTimer) })`，
不是 `ctx.on('dispose')`（cordis 里 effect 的清理函数才是官方的卸载钩子）。

## 验证

`node test-bridge.mjs` 九个用例：created 上报字段完整、status running、429+Retry-After 的 `reset_at` 与
`resetSource`、无 Retry-After 的 5 小时兜底、400 类失败不计入、`quota_resumed` 投进活会话（来源标记
`workbench`/`notice`）、冷会话被 `resume` 后收到 followup、中枢不可达 fail-open、卸载后不再轮询。

真机已验（2026-12-08）：本机 13 个 DSH 会话在看板上显示状态并随回合变化；「别的会话占着桌面 → 本会话排队 →
对方释放 → 中枢下发 `queue_granted` → 本会话真的收到那条通知」整链跑通。

## 边界与限制

- 会话被 `dispose` 后插件不再为它保留轮询；指令留在中枢库里，等这个会话下次被唤醒时再拉（`/api/poll` 幂等）。
- 冷会话 `resume` 之后没有调用返回句柄的 `dispose`：会话被唤醒后就该活着继续干活（与 `dsh-wechat-pad`
  的现成做法一致），进程级回收交给 DSH 自己。
- `contextExcerpt`（中断前任务摘要）目前留空：插件拿不到「最后一条用户消息」的现成访问器，宁可空着也不瞎编。
- `title` 留空：`SessionHeader` 里没有标题字段（标题是会话标题插件的产物），看板先显示工作区路径。
