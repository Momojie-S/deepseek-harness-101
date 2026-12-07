# MCP 配置（官方 dsh-mcp-client）

> **本机现状（2026-12-27）**：全局与项目级 MCP 已统一由自研 `@momojie-s/dsh-workspace-mcp`（≥0.6.0）管理——全局配置在 `~/.dsh/mcp.servers.yml`（字段 schema 与项目级一致），**patch 里的官方 dsh-mcp-client 实例已全部退役**。本篇保留官方 patch 机制说明作背景参考（机制在官方发行版中仍存在）；日常操作看 `plugins/dsh-workspace-mcp/` 的 README 与 `docs/design/`。
>
> 官方 client 的已知盲区（streamable-http server 重启后的会话失效不自愈）正是当年做 workspace-mcp 调用内自愈（ADR-0009）的动机，也最终促成了这次接管。

> 本篇只讲 **DSH 官方** `@deepseek-ai/dsh-mcp-client` 插件的全局/profile 级配置。每个外部 MCP server = 一个插件实例，配在 patch YAML 里，HMR 热生效。
>
> ~~项目级 MCP（每个 workspace 自己的 `.dsh/mcp.servers.yml`，自研插件）见该插件仓 README~~ → **2026-12-27 起两级统一**：项目级 `.dsh/mcp.servers.yml` + 全局 `~/.dsh/mcp.servers.yml` 都由 workspace-mcp 加载，同一 schema；同名遮蔽规则（项目整 server 让位全局）、自愈能力等见插件仓 README 与 `docs/design/`（ADR-0011/0012）。

## 配置文件（patch YAML，不是 JSON）

| 文件 | 范围 |
|---|---|
| `~/.dsh/profiles/<profile>/cordis.patch.yml` | 该 profile |
| `~/.dsh/cordis.patch.yml` | 全局，所有 profile |

Windows 上 `~/.dsh` = `C:\Users\<你>\.dsh`。

## 最小配置模板

### stdio（npx 启动）

```yaml
- insert:
    - id: mcp-<name>
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: <name>              # 工具名前缀 mcp__<name>__*
        transport: stdio
        command: npx
        args: ['-y', '<package>']
        env:
          API_KEY: '<裸值，见踩坑>'
```

### streamable-http（已有 server）

```yaml
- insert:
    - id: mcp-<name>
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: <name>
        transport: streamable-http
        url: http://127.0.0.1:<port>/mcp
```

## config 字段速查

| 字段 | transport | 说明 |
|---|---|---|
| `serverName` | 两者 | 工具名命名空间，`[A-Za-z0-9_-]{1,32}`，全局唯一 |
| `transport` | 两者 | `stdio` 或 `streamable-http` |
| `command` / `args` | stdio | 要 spawn 的命令和参数 |
| `env` | stdio | 传给子进程的环境变量 |
| `url` | http | MCP server 的 URL |
| `headers` | http | 额外请求头（如 Authorization） |
| `toolCallTimeoutMs` | 两者 | 单次工具调用超时，默认 60s |

完整字段（reconnect 配置等）见 DSH 源码 `packages/mcp/mcp-client/README.md`。

## 排查工具不出现

```shell
# 1. 看配置进树没
dsh web --dump-config 2>&1 | Select-String 'mcp-|not a group'
# 2. insert 必须不带 id（顶层追加），带 id 嵌套会静默 not a group
# 3. stdio 认证：process.env 引用受环境快照冻结，启动后改 .env 不生效 → 用裸值或重启
```

## 重连机制（内建，了解即可）

- 断线自动重连，指数退避 500ms → 30s
- 连续失败 10 次放弃，卸载工具等 reload
- 重连期间旧工具保持注册但调用失败
- 连接存活超 30s 重置预算（偶尔崩的能无限恢复，crash-loop 的被掐掉）
- **已知盲区（官方 mcp-client）**：streamable-http server 重启/会话驱逐后的 `Session not found`（HTTP 404）不触发 `onclose`，官方 supervisor 唯一断线信号就是 onclose → 不重连，工具持续失败；只能"强制重连"（删 patch 条目存盘再贴回）或重启 DSH。stdio 不受影响（进程退出必触发 onclose）

---

项目级 `workspace-mcp` 插件（自研）移植了同一套 supervisor 且补齐了上述盲区（重启/会话失效类调用失败在**同一次调用内自动重试**，模型无感知）。**≥0.6.0（2026-12-27）起它进一步接管全局层**：`~/.dsh/mcp.servers.yml` 声明全局 server（字段与本篇官方 schema 一致），插件加载即连接、常驻不回收，本机不再挂官方实例；同名遮蔽、resources 支持、迁移记录见插件仓 README 与其 docs/design/（ADR-0011/0012/0013）。