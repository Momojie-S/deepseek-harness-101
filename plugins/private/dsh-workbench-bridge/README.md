# dsh-workbench-bridge

**一句话作用**：把本机 DSH 会话接进「统一工作台」中枢（`agent-workbench`，`127.0.0.1:21012`）——上报忙闲与额度中断、给每个会话提供绑定自身身份的 `workbench_*` 五件套工具、在额度恢复或轮到排队时把通知投进会话并唤醒。

## 环境要求

- DSH `0.2.2-rc.5` 及以上（实测基准；插件用到 `agent/created`、`agent/status`、`agent/disposed`、`agent/request-error`、`agents.resume`、`timer`、`tools`、`systemPrompt`）
- 中枢在跑：计划任务 `agent-workbench AutoStart` 常驻 `127.0.0.1:21012`。**中枢不在线时插件完全静默**：工具返回一句「工作台不在线」，上报静默降级，不影响任何会话
- 本机专用（`private: true`），不发布
- 会话**不要**再配指向中枢的 MCP 条目：工具由本插件直接提供（`~/.dsh/mcp.servers.yml` 里的 `workbench` 条目已于 2026-12-08 撤除）

## 用法

装进 web profile 后无需任何操作：

- 每个活会话由插件上报状态：`running` / `idle` / `blocked_quota`，每 20 秒一次心跳。
- 每个会话（含子 agent 会话）自动拿到五个**裸名**工具：`workbench_status` / `workbench_claim_desktop` /
  `workbench_release` / `workbench_queue` / `workbench_cancel`。调用时**不需要传会话身份**——插件转发中枢
  `POST /api/tool` 时自动带上调用者自己的会话 id，多个会话同时在跑也不会认错人。
- 插件给每个会话的系统提示词补一段使用规矩（用桌面前先登记、被占可排队、用完释放），随工具一起出现、随插件卸载一起消失。
- 登记桌面占用时要报预计用多久（`workbench_claim_desktop` 的 `minutes`，默认 30，最长 240）。到点中枢发一条
  `occupancy_expiring` 提醒；45 分钟内不延长也不释放，占用自动收回、放行队首。同一会话再登记一次就是延长、重新计时。
- 排队也能报预计用多久（`workbench_queue` 的 `minutes`，默认 30，最长 240）：排到时按这个数给占用时长，
  还在排队时再调一次排队可以改。
- 工具回话末尾会带「（下个交还点）…」——一条龙（固定预约的实机让路时段）什么时候要接管实机；接近交还点
  中枢会先投 `reservation_soon` 提前通知（30、10 分钟各一次），占用到点投 `occupancy_expiring`，被一条龙
  抢占投 `occupancy_stolen`。这些通知由插件原样投进会话，措辞是中枢定的，模型照做即可。
- 占着桌面的会话被归档、删除或进程退出时，插件在 `agent/disposed` 里调中枢的 `POST /api/session-gone`，占用立刻结束。
- 撞上 429 / 额度类失败时落一条中断台账（恢复时刻取 `providerRetryAfterMs`，没有则按 5 小时窗口兜底）。
- 中枢到点下发 `quota_resumed`（额度恢复）或 `queue_granted`（轮到占用桌面）时，插件调用 `agent.followup()`
  把通知投进会话；会话已经关掉的，先 `agents.resume()` 唤醒再投。

## 安装

```powershell
dsh plugin --profile web add 'link:D:\code\workspace\deepseek-harness-101\plugins\private\dsh-workbench-bridge'
# 该命令同时写 dependencies 与 dsh.profile.bundles 两处，并在 profile 里跑 pnpm
```

## 升级代码（不重启 dsh）

改了 `src/` 之后：

```powershell
npm run build                                                        # 原子构建（staging → 导入闸门 → rename）
dsh plugin --profile web remove '@momojie-s/dsh-workbench-bridge'    # 触发热卸载（上报随即停止）
dsh plugin --profile web add 'link:D:\code\workspace\deepseek-harness-101\plugins\private\dsh-workbench-bridge'
```

实测（2026-12-08）：**仅换 lib 不触发重载**；remove/add 会即时热卸载/热装载（几秒内完成，中枢侧能看到上报停了又恢复），
存量会话由插件启动循环补挂工具，无需重启 dsh、无需开新会话。

## 配置

`cordis.patch.yml` 里那行条目支持这些字段（都有默认值）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `endpoint` | `http://127.0.0.1:21012` | 中枢地址 |
| `heartbeatMs` | `20000` | 会话状态心跳间隔 |
| `pollHoldMs` | `25000` | 长轮询挂起时长（与中枢 `POLL_HOLD_MS` 对齐） |
| `defaultQuotaWindowMs` | `18000000` | 429 无 Retry-After 时按 5 小时窗口兜底 |
| `toolTimeoutMs` | `5000` | 工具转发中枢 `/api/tool` 的单次超时 |
| `enabled` | `true` | 总开关 |

## 验证

```powershell
node scripts/build.mjs   # 构建（带导入闸门）
node test-bridge.mjs     # 冒烟：假 Context + 假中枢，13 项全绿（五工具转发含 minutes / ok:false 与 400 透传 / 中枢不在线 / 提示词段落 / 冷会话唤醒 / fail-open / 卸载清理）
```

真机验收（2026-12-08，撤 MCP 条目后复测）：两个会话并发——甲占用成功且看板占用者=甲的会话 id；乙 claim 被拒并点名甲、
排队第 1 位；甲释放后乙被唤醒，乙的会话上下文里出现「轮到你了」通知原文并正确释放自动到手的占用。
真机验收（2026-12-09，0.2.2 minutes 参数）：热装载后新会话能看到 claim/queue 的 `minutes` 参数；
`workbench_claim_desktop` 带 `minutes: 5` 返回「预计用 5 分钟…到点会提醒你」，随后立即释放。
真机验收（2026-12-09 晚，0.2.3 一条龙优先）：热装载后新会话系统提示词含交还点与提前交还要求；
`workbench_status` 回话末尾带「（下个交还点）…」一段（中枢拼装，插件透传）。
设计取舍与事件契约见 [docs/design/overview.md](docs/design/overview.md)。
