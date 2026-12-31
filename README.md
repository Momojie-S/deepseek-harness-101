# deepseek-harness-101

个人 DeepSeek Harness (DSH) 插件开发集。每个插件是独立仓库，以 git submodule 形式挂载到 `plugins/` 下。

## 插件目录

| 插件 | 路径 | 作用 |
|------|------|------|
| @momojie-s/dsh-workspace-mcp | `plugins/dsh-workspace-mcp` | 按 workspace（session cwd）自动加载/卸载 MCP server，工具注册到 agent scope |
| @momojie-s/dsh-workspace-env | `plugins/dsh-workspace-env` | pwsh 命令自动注入 workspace `.env` 环境变量，实现 workspace 级环境变量隔离 |
| @momojie-s/dsh-schedspawn | `plugins/dsh-schedspawn` | `schedspawn` 工具：定时直启独立子agent（可按任务指定模型路由，add 时校验路由），完成后自动回报本会话；忙时顺延、失败熔断、孤儿接管 |
| @momojie-s/dsh-subagent-cleanup | `plugins/dsh-subagent-cleanup` | 子agent会话清理双工具：会话自清（枚举本会话后代，无闲置门槛）+ 运维侧跨 workspace 大扫除（进程启动后未写入 && 闲置 ≥24h 双重判据）；默认归档可逆（落 manifest 回滚清单），显式 mode=delete 才彻底删除 |
| @momojie-s/dsh-archive-retention | `plugins/dsh-archive-retention` | 归档会话定期清理：物理归档堆与页面归档的会话记录超保留期（默认 7 天，设置页卡片可配数值+天/小时单位+cron 节奏）自动物理删除，落审计清单；宿主+客户端双半部，页面卡片复用 keyed slot 机制 |
| @momojie-s/dsh-codex | `plugins/dsh-codex` | 侧边栏 Codex 标签页：连接独立 Codex app-server（`ws://127.0.0.1:21015`）的独立对话界面，直接使用 DSH 官方前端组件库（MarkdownText/TerminalBlock/Menu 等）、移动端单列适配、权限模式（只读/工作区内修改/完全访问）与计划模式、模型/推理强度选择、权限审批与提问表单、会话重命名/分叉/归档/删除；RPC 全透传不设白名单；另把 codex CLI 封成 `codex_exec`、`codex_threads` 工具；不依赖 DSH 会话核心，代理由 Codex 服务端经 workbench 网关 21013 强控 |
| @momojie-s/dsh-subagent-idle-delivery | `plugins/dsh-subagent-idle-delivery` | 子 agent 完成通知/汇报的 hold-and-release 投递：父会话忙碌时扣留（不再混进下一步输入、不延长当前回合），完全空闲后作为新回合送达；带 maxHoldMs 放水阀 |
| @momojie-s/dsh-wechat-pad | `plugins/dsh-wechat-pad` | 微信接入：自研 TS Pad 协议栈（进程内）+ 登录管理（设置页「微信」独立页扫码/登出/掉线自动重登）+ 消息桥（名单过滤后每个对话一个独立 DSH 会话，autopilot 模式答复自动回发微信）+ workspace 限定模型工具；私有插件，源码在独立私有仓 Momojie-S/dsh-wechat-pad（private），本仓以子模块登记 |

## 私有插件

个人使用、不发布的插件，存放在 `plugins/private/`（本仓普通目录，非 submodule、不建远程仓）。环境钉死本机路径，无 i18n，安装只走开发机方式（`dsh plugin --profile web add <目录>`）。

| 插件 | 路径 | 作用 |
|------|------|------|
| @momojie-s/dsh-bili-operator | `plugins/private/dsh-bili-operator` | B站账号运营：全局面板工作台（侧边栏入口 + 面板内 tab，官方 SegmentedTabs）承载设置与运营操作，单一 `bili` 工具入口（args 数组传操作，六类发布命令识别表强制审查 + out_file 落盘）+ 配套 bili-operator skill（改写自上游 bili-cli skill，junction 挂运营 workspace）+ 定时拉取收件箱 + 运营会话自动拉起；账号环境钉死本机，2026-11-13 从 submodule 迁入 private，GitHub 远程仓 Momojie-S/dsh-bili-operator 留作历史存档（至 ee53c3c） |

（`@momojie-s/dsh-momoyu-mem` 已于 2026-12-06 退役并删除源码：日常记忆与人格改由 MomoYu-Soul 常驻服务（MCP，`http://127.0.0.1:21011/mcp/agent`）承担，源码可在本仓 git 历史里查到。）

（`plugins/` 根下的 dsh-wechat-pad 同为私有插件（独立私有仓，本仓子模块登记），暂留 `plugins/` 根，是否迁入 `private/` 另行安排。）

## 第三方插件

他人开发的插件，以 submodule 挂载到 `plugins/third-party/` 下，与自研插件分开存放。

| 插件 | 路径 | 作用 |
|------|------|------|
| [dsh-zcode-coding-plan](https://github.com/yuyang2230/dsh-zcode-coding-plan)（yuyang2230，收录 v0.3.0） | `plugins/third-party/dsh-zcode-coding-plan` | 把已订阅的 GLM Coding Plan 套餐额度接入 DSH：注册 `zcode_call`（经官方 ZCode CLI 派发编码任务，享 1.5 倍套餐额度，`--resume` 多轮续接）与 `zcode_quota`（查套餐余量+配额闸门）两个工具；依赖 ZCode 客户端与套餐 Key，用法见其仓 README |
| [dsh-qqbot](https://github.com/tencent-connect/dsh-qqbot)（tencent-connect，收录 0.5.5） | `plugins/third-party/dsh-qqbot` | QQ 私聊和群聊里直接对话 DeepSeek Harness（腾讯 connect 官方，IM 长连接）；部署于云主机生产 profile（id `im-qqbot`，原 npm 依赖 `^0.5.2` 收编为 submodule） |

## Fork 定制

| Fork | 路径 | 说明 |
|------|------|------|
| Momojie-S/deepseek-harness（fork 自 deepseek-ai/deepseek-harness） | `forks/deepseek-harness` | 分支 `momojie/transfer-optimization`（基线 0.1.2-rc.1）：远程链路数据传输优化——P1 事件流 WS 压缩（permessage-deflate）已落地，P2 列表字段裁剪/P3 事件合流待测；设计见 `docs/fork/transfer-optimization.md`；部署走 ops 安装树补丁（非 fork 发行），上游采纳后退役 |

## 使用心得笔记

**使用说明**（活文档——指导当前实践，随实践保持最新）：docs/official-usage/（DSH 官方功能的使用说明；自研插件各自的使用说明在插件仓 README）：

- [docs/official-usage/agent-presets.md](./docs/official-usage/agent-presets.md) — `official` Agent Preset 是什么/有什么用/怎么用：内置四模式对照、UI 表层、创建自定义 preset 的两条路径与生效模型（rc.6 源码调研）
- [docs/official-usage/mcp.md](./docs/official-usage/mcp.md) — `official` 怎么在 DSH 添加 MCP server（官方 dsh-mcp-client：patch 配置 + 踩坑；自研 workspace-mcp 见插件仓 README）
- [docs/official-usage/subagent-model-selection.md](./docs/official-usage/subagent-model-selection.md) — 子 agent 显式选模型路由的白名单机制：host 平面插件条目 `subagent-model-selection-settings` 的声明位置、白名单语义与配置示例（0.2.2-rc.1）

**调研笔记**（`docs/research/`，版本快照——开头留版本基准，结论被新版本取代时归档，不追更）：

- [docs/research/2026-08-14-tool-description-channels.md](./docs/research/2026-08-14-tool-description-channels.md) — 工具使用说明如何暴露给模型：两条通道与三字段白名单（rc.6 源码调研）
- [docs/research/2026-08-14-agent-instructions.md](./docs/research/2026-08-14-agent-instructions.md) — AGENTS.md/CLAUDE.md 及 .local 变体的发现、去重、预算与动态注入机制（agent-instructions 插件源码调研）
- [docs/research/2026-08-14-skill-catalog-shadowing.md](./docs/research/2026-08-14-skill-catalog-shadowing.md) — skill 目录注入失效调查：host/preset 双 tool-skill 互相剥目录（rc.6）
- [docs/research/2026-08-18-web-file-open-trust.md](./docs/research/2026-08-18-web-file-open-trust.md) — Web UI 点击文件名打开本机文件的信任链路：fence 特权方法集钉死 loopback、SSH 隧道不可区分、nativeOpen:false 文档实现偏差（rc.7）
- [docs/research/2026-08-24-settings-loopback-fence.md](./docs/research/2026-08-24-settings-loopback-fence.md) — 远程域名打开模型配置页报「加载提供方目录失败」：settings 镜像与服务端 API 双层 loopback 围栏，设计而非故障（0.1.1-rc.2）
- [docs/research/2026-08-25-subagent-settlement-delivery.md](./docs/research/2026-08-25-subagent-settlement-delivery.md) — 子 agent 完成通知的投递机制：忙时 steer/闲时 followup/teardown 时 inject 三路分发、必达优先的设计理由、无"等空闲"开关（0.1.1-rc.2）
- [docs/research/2026-08-25-subagent-runtime-overhead.md](./docs/research/2026-08-25-subagent-runtime-overhead.md) — 并发子 agent 拖慢整机的机制链：in-process 事件循环竞争、每 chunk 全局分发、mux 无过滤推流、每 step 全量 assemble、远端配额竞争；含定位判据与缓解（0.1.1-rc.2）
- [docs/research/2026-08-26-session-list-scaling-archive.md](./docs/research/2026-08-26-session-list-scaling-archive.md) — session.list 随会话堆积规模化(664 条≈1s/880KB)、API 归档为何治不了、冷会话物理归档的安全边界与实操效果（0.1.1-rc.2）
- [docs/research/2026-08-17-plugin-fault-isolation.md](./docs/research/2026-08-17-plugin-fault-isolation.md) — 插件故障为什么阻断 DSH 启动：加载链路、四组对照实验、三层防线（rc.6）
- [docs/research/2026-08-16-mcp-config-across-agents.md](./docs/research/2026-08-16-mcp-config-across-agents.md) — 主流 coding agent（Claude Code/Codex/OpenCode 等）MCP 配置方式调研与 workspace-mcp 对标（2026-08 快照）
- [docs/research/2026-08-23-context-compaction.md](./docs/research/2026-08-23-context-compaction.md) — 上下文压缩调研：DSH 五层防线与 compaction-basic 机制、Claude Code/Codex/OpenCode/Gemini CLI 等产品实现、GitHub 开源项目两流派、成本经济学与本机调参建议（rc.7 + 2026-08 快照）
- [docs/research/2026-08-22-long-session-attention-degradation.md](./docs/research/2026-08-22-long-session-attention-degradation.md) — goal 长会话注意力退化调研：Context Rot / lost-in-the-middle / 轨迹锁定 / 目标代理四机制、六种业界解法对照（Ralph / compaction / 外部评审等）、定时评审子agent 设计的六条落地建议（2026-08 快照）
- [docs/research/2026-11-09-zstd-allocation-error.md](./docs/research/2026-11-09-zstd-allocation-error.md) — 工具调用成批报「Allocation error : not enough memory」：libzstd 会话压缩撞上系统提交内存耗尽的定位、触发条件与缓解（0.2.2-rc.1）
- [docs/research/2026-11-13-domain-slowness-investigation.md](./docs/research/2026-11-13-domain-slowness-investigation.md) — 域名访问「升级后变卡」调研：链路各层无升级回归，真凶是 1.3Mbps 公网出口瓶颈 × WebSocket 断连重连风暴叠加；含一次性冷载增量与缓解（0.2.2-rc.2）

## 版本跟进

DSH 新版本的探查与适配调研按《DSH 升级 SOP》执行（SOP 维护在本机运维正典，不在本仓）：探查脚本对比 npm 官方 `@deepseek-ai/dsh` 最新版与本机运行版，发现新版后由会话内 agent 按 SOP 做逐插件适配调研。原「版本观察报告」体系（`docs/version/` 目录 + headless 调查）已于 2026-11-12 退役，每日定时巡检更早（2026-10-30）。

- 探查脚本：`scripts/check-dsh-version.ps1`（无参运行 = 对比本机运行版 vs npm latest；显式传 `-CurrentVersion <旧版> -TargetVersion <新版>` 可对比任意两版）

## 使用

```shell
git clone --recurse-submodules https://github.com/Momojie-S/deepseek-harness-101.git
# 或 clone 后补拉子模块
git submodule update --init --recursive
```

## 新增插件

1. 在 GitHub (Momojie-S 账号) 建独立插件仓。
2. 在本仓执行：
   ```shell
   git submodule add https://github.com/Momojie-S/<plugin-name>.git plugins/<plugin-name>
   ```
3. 更新本 README 的插件目录表。

第三方插件（他人开发的插件仓）挂载到 `plugins/third-party/` 下，收录时同步「第三方插件」表并注明来源与收录版本。
