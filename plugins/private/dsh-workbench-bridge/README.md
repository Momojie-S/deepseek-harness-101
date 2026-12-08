# dsh-workbench-bridge

**一句话作用**：把本机 DSH 会话的忙闲与额度中断上报给「统一工作台」中枢（`agent-workbench`，`127.0.0.1:21012`），并在额度恢复或轮到排队时把一条通知投进对应会话、把会话唤醒。

## 环境要求

- DSH `0.2.2-rc.5` 及以上（实测基准；插件用到 `agent/created`、`agent/status`、`agent/disposed`、`agent/request-error`、`agents.resume`、`timer`）
- 中枢在跑：计划任务 `agent-workbench AutoStart` 常驻 `127.0.0.1:21012`。**中枢不在线时插件完全静默**（fail-open），不影响任何会话
- 本机专用（`private: true`），不发布

## 用法

装进 web profile 后无需任何操作：

- 每个活会话由插件上报状态：`running` / `idle` / `blocked_quota`，每 20 秒一次心跳。
- 撞上 429 / 额度类失败时落一条中断台账（恢复时刻取 `providerRetryAfterMs`，没有则按 5 小时窗口兜底）。
- 中枢到点下发 `quota_resumed`（额度恢复）或 `queue_granted`（轮到占用桌面）时，插件调用 `agent.followup()`
  把通知投进会话；会话已经关掉的，先 `agents.resume()` 唤醒再投。

## 安装

```powershell
dsh plugin --profile web add 'link:D:\code\workspace\deepseek-harness-101\plugins\private\dsh-workbench-bridge'
# 该命令同时写 dependencies 与 dsh.profile.bundles 两处，并在 profile 里跑 pnpm
```

改代码后 `npm run build`（原子构建：staging → 导入闸门 → rename），重启 dsh 生效。
**插件文件监听会热加载**（实测：profile 已登记后无需重启即可加载），但改了 `src/` 必须重新 build 才生效。

## 配置

`cordis.patch.yml` 里那行条目支持这些字段（都有默认值）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `endpoint` | `http://127.0.0.1:21012` | 中枢地址 |
| `heartbeatMs` | `20000` | 会话状态心跳间隔 |
| `pollHoldMs` | `25000` | 长轮询挂起时长（与中枢 `POLL_HOLD_MS` 对齐） |
| `defaultQuotaWindowMs` | `18000000` | 429 无 Retry-After 时按 5 小时窗口兜底 |
| `enabled` | `true` | 总开关 |

## 验证

```powershell
node scripts/build.mjs   # 构建（带导入闸门）
node test-bridge.mjs     # 冒烟：假 Context + 假中枢，9 项全绿
```

真机验证：`curl http://127.0.0.1:21012/` 看板出现本机 DSH 会话、跑一个回合状态 `running → idle`。
设计取舍与事件契约见 [docs/design/overview.md](docs/design/overview.md)。
