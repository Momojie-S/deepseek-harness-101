# dsh-workbench-bridge 设计总览

> 上层背景（为什么要做工作台、ZCode 侧为什么只能那样做）见本仓 `docs/workbench/设计与交接.md`。
> 本文只讲 DSH 侧这个插件：它是什么、为什么这么写、边界在哪。

## 目标

给统一工作台当「DSH 的眼睛、耳朵、手和嘴」：

1. **眼睛**：把本进程内每个活会话的忙闲上报给中枢（`agent/created` / `agent/status` / 心跳）。
2. **耳朵**：监听 `agent/request-error`，把 429 / 额度类失败落成一条中断台账。
3. **手**：长轮询中枢拿指令，用 `agent.followup()` 把「额度恢复了」「轮到你了」投进会话；冷会话先 `agents.resume()`。
4. **嘴**：给每个会话注册五个绑定自身身份的 `workbench_*` 工具（转发中枢 `/api/tool`），并在系统提示词里补上使用规矩。

## 非目标

- 不做任何业务判断（该不该唤醒、怎么排队都在中枢；工具层是纯转发）。
- 不拦工具、不改模型行为（唯一的例外是 `agent/request-error` 这个 waterfall 事件必须把 `next()` 交回去）。
- 不管 ZCode（那边有独立插件，且只能靠钩子 + 中枢写 automations）。

## 为什么必须是进程内插件

`agent.followup()` 是进程内对象方法、`agents.resume()` 也只在宿主进程里可用——外部服务拿不到。所以中枢只能
「暴露指令、等插件来拉」，不能反向连插件（中枢因此不需要知道插件怎么实现）。
工具同理：工具要在**调用时**知道调用者是哪个会话，只有进程内插件能拿到 `agent.id`。

## 关键决策

- **D0 工具由插件提供，会话不再直连中枢的 MCP（2026-12-08）**：原方案让会话经
  `~/.dsh/mcp.servers.yml` 直连中枢 `/mcp/agent`，但 MCP 地址是静态的、带不了会话 id，中枢只能
  「工具参数里有 session_id 就用，没有就认此刻唯一在跑的会话」——DSH 会话不知道自己的 id，
  两个会话同时在跑时登记占用直接被拒（真机复现过）。改为插件在 `agent/created` 里往 **agent 作用域**
  （`agent.ctx.tools.register`）挂五个工具，转发时带上 `agent.id`，中枢不再猜人。
  名字必须保持 `workbench_*` 五个原名：中枢下发的通知正文里直接写着「调用 workbench_status」等字样。
  中枢的 `/mcp/agent` 端点保留给 ZCode 侧过渡，两端都换完再撤。
- **D0a 失败一律转成模型可读的一句话**：中枢连不上/超时（`toolTimeoutMs`，默认 5 秒）→「工作台不在线，
  这次没有登记成功」；`ok:false` → `error` 原样返回；HTTP 400 → 响应原文原样返回。工具体绝不抛异常，
  抛了会打断模型回合。
- **D0b 提示词段落随工具出现**：撤 MCP 条目后，原本随 MCP `instructions` 进系统提示词的那段说明没了。
  插件用 `ctx.systemPrompt.section`（照 `dsh-schedspawn` 的守卫写法：`ctx.tools.get(name, context.scope)`
  看不到工具时给空串，空段不渲染）把规矩补回来，随插件卸载一起消失。
- **D1 状态走普通 HTTP，不走 MCP**：MCP 只在模型调工具时才通，做不了 20 秒粒度的心跳。
- **D2 `agent/request-error` 只记台账、不改恢复**：它是 waterfall 事件，配合 `llm-retry` 的退避重试，
  插件在旁边记一笔然后 `return next()`。落终态之后会话才真的停住。
- **D3 额度中断后不把会话标成 idle**：429 之后回合会落到 idle，但那不是「恢复」。插件保留 `blocked_quota`，
  直到下一个 `running` 才清掉——否则看板上「等额度」和「闲着呢」长得一模一样。
- **D4 消息来源用自定义 kind + `form:'notice'`**：`dsh-llm` 的 `MessageSourceMap` 是可合并扩展的联合，
  官方明确「没有公共的 `plugin` 兜底 kind」（`dsh-schedule` 就是这么声明 `schedule` 的）。本插件
  `declare module` 扩了 `workbench`，并带 `form: 'notice'` 让界面按「发生了一件事」渲染，而不是当成用户发言。
- **D5 卸载即断**：插件用 `AbortController` 把在途上报、长轮询与工具转发一起中断。不这么做，`dispose`
  要等最长 25 秒（长轮询自己超时），热重载时表现为「插件卸载了但还在发请求」。
- **D6 心跳用 `setInterval` 而不是 `ctx.timer`**：心跳是纯副作用、不需要参与 cordis 的定时器作用域；
  dispose 里显式 `clearInterval`。`sleep()` 才走 `ctx.timer`（要能被作用域回收）。
- **D7 工具清理挂在 agent 作用域 + 插件根 effect 双保险**：工具注册进 `agent.ctx.effect`，会话 dispose
  时随作用域收走；插件自己的清理表（按 `String(agent.id)` 键、幂等跳过）在插件卸载时统一兜底跑一遍。
  同名重复注册会 fail（ToolsService 契约），所以注册逐个 try/catch，热装载竞速时最坏是「少注册」而不是崩。

## 事件契约（读自 `@deepseek-ai/dsh-agent` 0.2.2-rc.5 的 `runtime-types.d.ts`）

| 事件 | 模式 | payload | 本插件的处理 |
|---|---|---|---|
| `agent/created` | serial，`undefined \| Promise<undefined>` | `{ agent, source, signal? }` | 登记状态、上报、起轮询、挂工具；**必须 `return undefined`** |
| `agent/status` | emit | `{ agent, status: 'idle' \| 'running' }` | 更新状态并上报（额度中断期间保持 blocked 语义） |
| `agent/disposed` | emit | `{ agent }` | 清本地状态；调 `POST /api/session-gone` 让中枢立刻结束它的占用（上报 idle 只是状态，表达不了「会话已经不在了」） |
| `agent/request-error` | waterfall | `{ agent, turn, step, provider, failure, retryPolicy, signal }` | 429 / 额度类→落台账；**必须 `return next()`** |

## 工具层契约（对中枢 `POST /api/tool`）

- 请求体：`{ host: 'dsh', sessionId, tool, arguments? }`；`arguments` 为空对象时整个键省略。
  `arguments` **原样转发**——`minutes` 这类新参数由中枢侧解释，插件只保证声明与透传。
- 成功 `200 { ok: true, text }` → `text` 原样作为工具输出（`output.render` 只做 text 透传）。
- 失败 `200 { ok: false, error }` / `400` → 转成一句模型可读的话（见 D0a），不抛错。
- 参数声明用 `dsh-tools` 的逐属性写法（编译成隐式**开放**对象根，与任务书里 `additionalProperties: false`
  的 JSON Schema 有一处已知偏差：模型多传的键会被原样转发、中枢忽略；五个工具名与参数语义不变）。

### 占用时长规则（2026-12-09，人类老莫定；细节见正典 §18.8）

- `workbench_claim_desktop` / `workbench_queue` 都带 `minutes`（数字，分钟）：默认 30，最长 240，中枢侧兜底。
- 同一会话再登记一次 = 延长占用、重新计时，清掉已发出的到点提醒。
- 到点中枢发 `occupancy_expiring` 提醒（经长轮询下发、`followup` 进会话）；再宽限 45 分钟不延长也不释放，
  占用自动收回、放行队首。宽限定 45 分钟是因为 `followup` 排下一轮，提醒未必当轮送达。
- 心跳照续但只证明会话进程活着，不再决定占用何时结束；会话消失走 `session-gone` 立即结束（见事件契约）。

### 一条龙优先的通知与回话（2026-12-09 晚；细节见正典 §19）

- 中枢的指令类型共五种：`quota_resumed / queue_granted / occupancy_stolen / occupancy_expiring / reservation_soon`。
  插件的投递逻辑只看 `message`、不按 kind 分支，新类型天然透传（`Instruction.kind` 联合已对齐中枢）。
- `reservation_soon`（一条龙窗口前 30、10 分钟各一次，按「预约名@开始时刻」去重）与 `occupancy_stolen`
  （计划任务抢占）的措辞是中枢写死的严格版，插件原样投递、不加工。
- 所有工具回话末尾由中枢拼「（下个交还点）…」（一条龙真在跑 / 刚到点在启动 / 今天没登记，三种说法），
  插件透传；接近接管时那段还带「不要再开始新的占实机操作」的硬提醒。
- 计划任务（`host: 'task'`）的占用是 `pinned`：到期不收回、只记提醒，只有心跳断了或它自己释放才让位。
  会话侧不感知这个差异，`workbench_status` 回话里看得到。

## 生命周期清理

用 `ctx.effect(() => () => { stopping = true; lifecycle.abort(); clearInterval(heartbeatTimer) })`，
不是 `ctx.on('dispose')`（cordis 里 effect 的清理函数才是官方的卸载钩子）。工具清理的双重保险见 D7。

## 验证

`node test-bridge.mjs` 十三个用例：created 上报字段完整 + 五工具注册幂等（claim/queue 的 `minutes` 声明核对）、
status running、429+Retry-After 的 `reset_at` 与 `resetSource`、无 Retry-After 的 5 小时兜底、400 类失败不计入、
五工具逐个转发 `/api/tool`（请求体形状、`minutes` 原样进请求体、文本透传、render）、`ok:false`/HTTP 400 透传、
中枢不在线返回说明且不抛、系统提示词段落（可见时有规矩含一条龙交还点要求/不可见时空串）、`quota_resumed` 投进
活会话（来源标记 `workbench`/`notice`）、`occupancy_expiring`/`reservation_soon` 新通知类型原样透传、
冷会话被 `resume` 后收到 followup、fail-open、卸载后停轮询且工具定义随清理消失。

真机已验（2026-12-08，撤 MCP 条目后复测）：两个会话并发——甲占用成功且看板占用者=甲的会话 id；乙 claim
被拒并点名甲、排队第 1 位；甲释放后乙被唤醒，乙的会话投影缓存里出现「轮到你了」通知原文并正确释放
自动到手的占用；新会话工具列表里 `mcp__workbench__*` 前缀为 0、裸名五件套在、系统提示词含使用规矩。
对照组：旧 MCP 路由在同样场景（两个会话都在跑）下以「工作台不知道你是谁」拒绝服务，问题现场复现。

## 热升级（不重启 dsh）

实测（2026-12-08）：仅原子构建换 lib **不会**触发热载；`dsh plugin --profile web remove` 会**即时热卸载**
（中枢侧上报随即停止、插件根 effect 清理完整执行），紧跟 `add` 即用新 lib 热装载，存量会话由启动循环补挂
工具与上报。整个窗口几秒钟，失败退路是重启 dsh。

## 边界与限制

- 会话被 `dispose` 后插件不再为它保留轮询；指令留在中枢库里，等这个会话下次被唤醒时再拉（`/api/poll` 幂等）。
- 冷会话 `resume` 之后没有调用返回句柄的 `dispose`：会话被唤醒后就该活着继续干活（与 `dsh-wechat-pad`
  的现成做法一致），进程级回收交给 DSH 自己。
- 子 agent 会话第一轮结束后会被 DSH 的子 agent 子系统停放：插件经 `followup` 唤醒走的是 `resume` 通道，
  唤醒后的实例不再挂在「命名子 agent」树上——对该子 agent 的后续 `send_message` 会报 unavailable，
  第二轮的结算通知也不再回传父会话。通知本身确实进入了它的上下文（投影缓存可证），真实用户会话
  不经过这条停放路径，不受影响。
- `contextExcerpt`（中断前任务摘要）目前留空：插件拿不到「最后一条用户消息」的现成访问器，宁可空着也不瞎编。
- `title` 留空：`SessionHeader` 里没有标题字段（标题是会话标题插件的产物），看板先显示工作区路径。
- `defineTool` 的参数根是隐式开放对象（见工具层契约），`additionalProperties` 无法收紧到 false。
