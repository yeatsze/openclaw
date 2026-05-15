# OpenClaw 技术架构分析

> 一份面向学习者的架构文档，从整体视角解析 OpenClaw 的设计理念、分层架构与核心实现。

---

## 1. 项目概览与设计哲学

### 1.1 项目定位

OpenClaw 是一个**个人 AI 助手网关（Personal AI Assistant Gateway）**，运行在用户本地设备上，作为 AI Agent 与多个即时通讯频道（WhatsApp、Telegram、Slack、Discord、iMessage、Signal 等）之间的中转枢纽。

核心价值主张：
- **本地优先**：Agent 运行在用户设备上，数据不外传
- **多频道统一**：一处配置，跨平台响应
- **可扩展**：插件体系支持自定义频道、模型提供商、工具

### 1.2 设计哲学

| 原则 | 说明 |
|------|------|
| **Manifest-First** | 插件通过 `openclaw.plugin.json` 声明元数据、入口点、权限；核心无需硬编码插件列表 |
| **Core Agnostic** | 核心代码不包含任何特定插件 ID 或频道逻辑；所有扩展行为归插件所有 |
| **Fail-Closed** | 高风险操作（工具执行、安全校验）默认拒绝，需显式放行 |
| **Streaming-Native** | 全链路流式处理：模型输出 → Gateway → WebSocket → UI 客户端，增量广播 |
| **Plugin Contract** | 插件与核心之间仅通过 `openclaw/plugin-sdk` 暴露的公共契约通信 |
| **Local-First Security** | 凭据存储在 `~/.openclaw/credentials/`，不经过云端；沙箱隔离执行环境 |

---

## 2. 分层架构总览

OpenClaw 采用**分层可插拔架构**，自上而下分为 6 层：

```mermaid
graph TB
    subgraph Clients["客户端层"]
        iOS[iOS App]
        Android[Android App]
        macOS[macOS App]
        WebUI[Web UI - Vite SPA]
    end

    subgraph Channels["频道适配层 (extensions/)"]
        WA[WhatsApp]
        TG[Telegram]
        SL[Slack]
        DC[Discord]
        IM[iMessage]
        SG[Signal]
    end

    subgraph Gateway["Gateway 网关层 (src/gateway/)"]
        WS[WebSocket Server]
        HTTP[HTTP API]
        RPC[RPC Protocol v3]
        SESS[Session Manager]
    end

    subgraph Core["核心运行时 (src/)"]
        AGENT[Agent Engine]
        ROUTE[Message Router]
        MODEL[Model Abstraction]
        TOOLS[Tool System]
    end

    subgraph Plugins["插件体系 (src/plugins/)"]
        DISC[Discovery]
        LOAD[Loader]
        REG[Registry]
        HOOK[Hook Runner]
    end

    subgraph Infra["基础设施"]
        CFG[Config System]
        PERSIST[Session Store / Transcript]
        CRON[Cron Scheduler]
        LOG[Logging & Diag]
        SANDBOX[Sandbox Runtime]
    end

    Clients -->|WebSocket / HTTP| Gateway
    Channels -->|ChannelPlugin Contract| Gateway
    Gateway --> Core
    Core --> Plugins
    Plugins --> Infra
```

### 2.1 核心目录地图

```
openclaw/
├── src/                      # 核心运行时（TypeScript ESM, strict）
│   ├── gateway/              # HTTP/WS 服务器，RPC 协议，会话管理
│   ├── agents/               # Agent 引擎：嵌入式运行、ACP 派发、工具、压缩
│   ├── channels/             # 频道抽象接口（ChannelPlugin 契约）
│   ├── plugins/              # 插件生命周期：发现 → 加载 → 注册 → Hook
│   ├── config/               # 配置系统：Schema、加载、校验、热重载
│   ├── routing/              # 消息路由：Session Key 解析、Agent 路由
│   ├── auto-reply/           # 自动回复调度与心跳
│   ├── cli/                  # openclaw CLI 入口
│   ├── logging/              # 日志子系统、诊断、Redaction
│   ├── hooks/                # Hook 定义与类型
│   ├── cron/                 # 定时任务调度
│   ├── mcp/                  # MCP (Model Context Protocol) 支持
│   ├── acp/                  # ACP (Agent Control Protocol) 控制平面
│   ├── infra/                # 基础设施：心跳唤醒、系统事件、会话绑定
│   ├── security/             # 安全策略与审批
│   └── commands/             # 内置命令处理
├── extensions/               # 插件生态（150+ 插件包）
│   ├── whatsapp/             # WhatsApp 频道插件
│   ├── telegram/             # Telegram 频道插件
│   ├── memory-core/          # 记忆与向量检索（sqlite-vec）
│   └── ...                   # Slack, Discord, Signal 等
├── packages/                 # 共享包
│   ├── plugin-sdk/           # 插件 SDK（公共契约）
│   ├── memory-host-sdk/      # 记忆服务 SDK
│   └── plugin-package-contract/  # 插件打包规范
├── apps/                     # 原生客户端
│   ├── ios/                  # iOS / watchOS (Swift)
│   ├── android/              # Android (Kotlin)
│   ├── macos/                # macOS (Swift)
│   └── shared/               # 跨平台共享库 (OpenClawKit)
├── ui/                       # Web 控制台 (Vite SPA)
├── docs/                     # 文档站点源码
└── scripts/                  # 构建、测试、发布脚本
```

---

## 3. 核心运行时层

### 3.1 Gateway 服务器

Gateway 是系统的**中央入口**，对外提供 HTTP REST API 和 WebSocket 双向通道。

**核心文件**：`src/gateway/server.impl.ts`（启动入口）、`src/gateway/server-ws-runtime.ts`（WS 运行时）、`src/gateway/server-chat.ts`（会话管理）、`src/gateway/protocol/`（RPC 协议定义）

#### 3.1.1 启动生命周期

```
Boot → Config Load → Plugin Discovery → HTTP Server → WS Attach → Cron Start → Ready
```

- **自愈式配置加载**：启动时检测配置完整性，支持从 Last Known Good 备份恢复
- **插件预热**：通过 Look Up Table (LUT) 加速频道/Provider 插件的查找
- **启动追踪**：利用 `node:perf_hooks` 记录每阶段耗时，产出 Startup Trace

#### 3.1.2 RPC 协议 (Protocol v3)

Gateway 与客户端/插件之间的通信基于 **版本化的帧协议**。核心抽象：

- `RequestFrame` / `ResponseFrame` / `EventFrame` → 双向 RPC
- 方法按领域分组：`sessions.*`、`chat.*`、`agent.*`、`config.*`、`cron.*`、`channels.*`、`secrets.*`、`skills.*`
- `src/gateway/protocol/schema/` 中定义每种方法的请求/响应 Schema

#### 3.1.3 会话管理

会话（Session）是 OpenClaw 中的核心抽象，代表一个 Agent 对话的完整状态。

- **三层订阅模型**：全局事件 → 特定会话消息 → 工具事件定向回传
- **Session Key**：`agent:<agentId>:<type>:<uuid>` 格式，编码 Agent 身份、运行时类型、唯一 ID
- **响应式 Chat Buffers**：维护原始文本流和投影流，处理增量广播时的去重与 Delta 计算
- **Generation 机制**：`Shared Session Generation` 用于管理认证状态的平滑重连

### 3.2 Agent 引擎

Agent 引擎负责模型的调用循环、工具执行、上下文管理和子任务派发。

**核心文件**：`src/agents/pi-embedded-runner/run.ts`（嵌入式运行循环）、`src/agents/acp-spawn.ts`（ACP 派发）、`src/agents/pi-tools.ts`（工具包装）

#### 3.2.1 嵌入式运行循环 (`runEmbeddedPiAgent`)

这是 Agent 的**主执行循环**，位于 `src/agents/pi-embedded-runner/run.ts:815`：

```
while (true) {
  1. Prompt 组装 → 注入工具列表、会话历史、系统指令
  2. 模型调用 → 通过统一模型抽象层发起 API 请求
  3. 流式处理 → 解析 SSE/WS 流，实时回传增量文本
  4. 工具执行 → 解析 tool_use，执行并收集结果
  5. 上下文压缩 → 当 token 预算紧张时触发 Compaction
  6. 循环或终止 → 模型返回 stop_reason 则退出
}
```

关键机制：
- **重试守卫**：`runLoopIterations` 追踪总重试次数，超限后触发 Failover
- **认证重试**：认证过期时自动 `authRetryPending` 重新获取 token
- **跨提供商 Fallback**：主模型失败时自动切换到备用 Provider
- **Incomplete Turn 恢复**：API 返回不完整时断点续传

#### 3.2.2 ACP 派发 (`spawnAcpDirect`)

ACP (Agent Control Protocol) 允许 Agent 将任务**派发到外部 Agent Harness**（如 codex、claude、gemini 等）执行。

派发流水线（`src/agents/acp-spawn.ts:1124-1499`）：

| 阶段 | 操作 | 关键校验 |
|------|------|----------|
| 1. 策略校验 | 检查 `acp.enabled`、沙箱策略 | 沙箱会话禁止派发 ACP |
| 2. Agent 决议 | 解析 target agentId | 白名单 (`acp.allowedAgents`) 校验 |
| 3. 深度控制 | `maxSpawnDepth` + `maxChildrenPerAgent` | 防止无限递归派发 |
| 4. Session 创建 | `sessions.patch` + `initializeSession` | UUID 去重 |
| 5. Thread 绑定 | 绑定到频道线程（Discord/Slack/Telegram） | placement 决策 |
| 6. 任务派发 | `gateway.call({ method: "agent" })` | idempotencyKey 防重 |
| 7. 流中继 | `startAcpSpawnParentStreamRelay` | 子→父流式回传 |

错误处理：任一阶段失败时调用 `cleanupFailedAcpSpawn` 清理 Session、Transcript 和运行时资源，返回 11 种结构化错误码。

#### 3.2.3 工具系统

Agent 通过工具与外部世界交互。

**工具注册**（`src/agents/tool-catalog.ts`）：
- `CORE_TOOL_DEFINITIONS` 数组定义核心工具（read、write、edit、exec、sessions_spawn 等）
- 工具按组归类：`group:fs`（文件系统）、`group:runtime`（运行时）、`group:sessions`（会话）
- 每个工具有 `ToolProfileId`：`minimal | coding | messaging | full`，控制可见性

**工具执行**（`src/agents/pi-tools.ts`）：
- `createOpenClawTools()` 将核心工具包装为 Agent 可用的格式
- 应用模式清理、中止包装、Hook 拦截（`before-tool-call`）、沙箱策略（`sandbox-tool-policy.ts`）
- 工具结果后处理：文本清理、截断、媒体路径提取、错误分类（`pi-embedded-subscribe.tools.ts`）

### 3.3 消息路由

当频道收到一条消息，系统需要决定由哪个 Agent、哪个 Session 处理。

**路由解析**（`src/routing/resolve-route.ts`）：

```
Message → Extract (channel, account, peer) → Binding Resolution → AgentId + SessionKey
```

路由优先级（从高到低）：
1. **Per-Peer** — 特定用户/群聊绑定
2. **Per-Guild + Role** — 按 Discord 服务器 + 角色
3. **Per-Guild** — 按 Discord 服务器
4. **Per-Team** — 按团队
5. **Per-Account** — 按频道账号
6. **Per-Channel** — 按频道类型
7. **Default** — 默认 Agent

**消息分发**（`src/auto-reply/dispatch.ts`）：
- `dispatchInboundMessage()` 接收解析后的路由，调用 `dispatchReplyFromConfig()`
- 处理打字指示器、取消、`message_sending` Hook
- Heartbeat 消息被 Gateway 静默过滤（`shouldHideHeartbeatChatOutput`）

### 3.4 模型抽象

OpenClaw 通过统一抽象层屏蔽不同 AI 厂商的 API 差异。

**核心文件**：`src/agents/pi-embedded-runner/model.ts`、`src/agents/pi-embedded-runner/stream-resolution.ts`

#### 3.4.1 模型解析 (`resolveModelAsync`)

```
Config Model ID → Provider Plugin → Credential Resolution → Transport → Stream Function
```

- 支持静态路径（跳过 Provider 钩子）和完整运行时路径
- 通过插件运行时钩子（`applyProviderResolvedModelCompatWithPlugins`）集成第三方模型
- 内联 Provider：可在配置中直接声明模型凭证，无需独立 Provider 插件

#### 3.4.2 流式处理 (`resolveEmbeddedAgentStreamFn`)

不同厂商的流式协议各不同，`stream-resolution.ts` 按策略选择流函数：

| Provider | 流策略 |
|----------|--------|
| Anthropic | `streamSimple`（pi-ai SDK） |
| OpenAI | `streamSimple` 或 WS（Response API） |
| Google | `google-stream-wrappers.ts` |
| Moonshot | `moonshot-stream-wrappers.ts` |
| 代理/Vertax | `provider-transport-stream.ts` |

#### 3.4.3 跨提供商 Fallback

模型调用失败时自动触发 Fallback：
- 主模型故障 → 尝试同 Provider 的备用模型 → 尝试不同 Provider
- `failover-error.ts` 记录 Fallback 原因用于诊断
- `live-model-switch.ts` 支持运行时动态切换模型

---

## 4. 插件与扩展体系

OpenClaw 的功能边界由插件定义。核心只提供编排能力，频道、模型 Provider、记忆、工具均由插件提供。

### 4.1 插件生命周期

```
Discovery → Validation → Loading → Registration → Runtime
```

- **Discovery**（`src/plugins/discovery.ts`）：扫描配置的插件目录，返回 `PluginCandidate[]`
- **Validation**：校验 `openclaw.plugin.json` Manifest 文件（SDK 版本、入口点、权限声明）
- **Loading**（`src/plugins/loader.ts`）：动态加载插件模块，解析入口点
- **Registration**（`src/plugins/registry.ts`）：注册到全局 Registry，提供按 ID 查找
- **Runtime**：插件通过 Hook 系统、SDK API 与核心交互

### 4.2 Channel 插件契约

所有频道插件实现 `ChannelPlugin` 接口（`src/channels/plugins/types.plugin.ts`），包含约 25 个可选的适配器接口：

```
ChannelPlugin {
  id: ChannelId
  meta: ChannelMeta           # 名称、版本、能力标志
  config: ChannelConfigAdapter  # Schema + 持久化（必需）
  capabilities: ChannelCapabilities  # streaming, threading, media, approvals...

  # 可选适配器（按需实现）
  auth?: ChannelAuthAdapter           # OAuth / QR 登录
  setup?: ChannelSetupAdapter         # 初始化向导
  outbound?: ChannelOutboundAdapter   # 消息发送
  security?: ChannelSecurityAdapter   # 安全策略
  gateway?: ChannelGatewayAdapter     # 自托管网关
  directory?: ChannelDirectoryAdapter # 联系人/群组列表
  streaming?: ChannelStreamingAdapter # 流式输出定制
  threading?: ChannelThreadingAdapter # 线程/话题支持
  ...
}
```

每个频道插件是一个独立的 npm 包，位于 `extensions/<id>/`：
```
extensions/whatsapp/
├── openclaw.plugin.json     # 清单文件
├── index.ts                 # 入口点
├── src/
│   ├── channel.ts           # ChannelPlugin 实现（热路径）
│   ├── inbound/             # 消息接收 (baileys 协议)
│   ├── auto-reply/          # 自动回复逻辑
│   └── ...                  # 认证、Webhook 等
```

### 4.3 Provider 插件

模型 Provider 插件提供模型目录、认证、API 调用的实现。核心文件通常包含：
- `provider.ts`：模型列表、定价、能力声明
- `auth.ts`：API Key 解析、OAuth 流程
- 可选的流格式包装器（如 `anthropic-family-stream-wrappers.ts`）

### 4.4 Hook 系统

Hook 是插件影响核心行为的**事件驱动机制**。

**核心文件**：`src/plugins/hooks.ts`（`createHookRunner`）、`src/plugins/hook-runner-global.ts`

系统定义了 30+ 生命周期 Hook 节点：

| 分类 | Hook 示例 | 策略 |
|------|-----------|------|
| 消息处理 | `message_received`, `message_sending` | 可修改/可阻止 |
| 工具调用 | `before_tool_call`, `after_tool_call` | **Fail-Closed** 熔断 |
| Agent 生命周期 | `agent_start`, `agent_stop` | 通知 |
| 会话 | `session_create`, `session_delete` | 通知 |
| 配置 | `config_validate` | 校验增强 |

高风险 Hook（如 `before_tool_call`）采用 **Fail-Closed** 策略：Hook 异常时拒绝操作，而非静默放行。

---

## 5. 数据与持久化

OpenClaw 采用**文件级持久化**（非 SQLite），选择简洁透明的存储方案。

### 5.1 会话存储

**核心文件**：`src/config/sessions/store.ts`

- **格式**：每个 Agent 一个 `sessions.json` 文件，存储 `Record<string, SessionEntry>`
- **并发控制**：进程内写入锁（`store-lock-state.ts`）
- **磁盘预算**：`disk-budget.ts` 限制总存储大小
- **修剪策略**：按计数/年龄自动清理过期会话（`store-maintenance.ts`）
- **缓存**：可选的 LRU 内存缓存加速读取（`store-cache.ts`）

SessionEntry 结构（`src/config/sessions/types.ts`）：
```
SessionEntry {
  sessionId, sessionKey, agentId, channel, to, threadId,
  label, spawnedBy, spawnDepth, subagentRole,
  acp?: { identity, meta },
  ...
}
```

### 5.2 对话转录

- **格式**：每个会话一个 `.jsonl`（NDJSON）文件，按行追加
- **读取**：`transcript.ts` 提供分页读取接口
- **镜像**：`transcript-mirror.ts` 支持同步到备选路径

### 5.3 向量存储（记忆插件提供）

记忆检索由 `extensions/memory-core` 插件提供，不属核心：

- **引擎**：sqlite-vec 扩展（vec0 虚拟表）
- **存储**：`chunks` 表 + `chunks_vec` 表通过 rowid 关联
- **检索流水线**：KNN 候选集 → 业务过滤（Model/Source） → 余弦距离精确重排 → Top-K

---

## 6. 横切关注点

### 6.1 配置管理与热重载

**核心文件**：`src/config/io.ts`（加载/写入）、`src/gateway/config-reload.ts`（热重载调度）、`src/gateway/config-reload-plan.ts`（变更规划）

**配置加载流程**：
```
YAML File → Parse (JSON5) → $include 展开 → $ENV_VAR 替换 → Shell Env Fallback → Zod 校验 → Runtime Snapshot
```

**热重载机制**：
- 基于 `fs.watch` 监听配置文件变化，300ms 去抖动
- Hash 对比过滤自更新事件
- 三级响应策略：
  - **Fast-Path**：API Key 等内存值直接替换，无中断
  - **Channel-Restart**：频道配置变更，仅重载受影响插件
  - **Full-Restart**：端口、运行时变更，排队等待空闲后重启

```mermaid
sequenceDiagram
    participant FS as 配置文件
    participant W as Watcher (chokidar)
    participant P as Reload Plan
    participant R as Runtime

    FS->>W: 文件变化
    W->>W: 300ms debounce
    W->>P: 解析 + Zod 校验
    alt 校验通过
        P->>R: 分类变更 (fast/channel/full)
        R->>R: 热应用 fast-path 变更
        R->>R: 调度 channel/full 重启
    else 校验失败
        P-->>W: 保持旧配置运行
    end
```

### 6.2 心跳与保活

三层心跳架构确保 Agent 和频道连接的可靠性：

| 层次 | 核心文件 | 机制 |
|------|----------|------|
| **系统诊断** | `src/logging/diagnostic.ts` | 守护进程驱动，`performance.now()` 测量 Event Loop Lag |
| **频道保活** | 各频道插件（如 WhatsApp reconnect.ts） | 按需触发：监测 `lastTransportActivityAt`，仅在静默超时时发送协议探测；指数退避 + 随机抖动 |
| **Agent 隐形心跳** | `src/auto-reply/heartbeat.ts` + `src/infra/heartbeat-wake.js` | 事件驱动唤醒：异步任务完成时发信号强制 Agent 进入思考循环；静默过滤含 `HEARTBEAT_TOKEN` 的响应 |

```mermaid
sequenceDiagram
    participant CH as Channel
    participant GW as Gateway
    participant AG as Agent

    loop 动态保活
        CH->>GW: 检测链路静默
        GW->>AG: Heartbeat Wake 信号
        AG->>AG: 检查待处理任务/审批
        AG->>GW: Ack (含隐形 Token)
        GW->>GW: 静默过滤
        GW--x UI: 用户无感知
    end
```

### 6.3 安全与沙箱

**沙箱执行**（`src/agents/sandbox/`）：
- Backend 注册机制：Docker 容器 / SSH 远程 / 自定义
- `sandbox-tool-policy.ts` 控制文件系统和网络访问边界
- `workspace-mounts.ts` 管理宿主机目录到沙箱的映射

**执行审批**（`src/gateway/exec-approval-manager.ts`）：
- 高风险命令执行前需用户审批（iOS Push 通知）
- `ExecApprovalRecord` 含超时/过期机制，防权限篡改
- 15 秒宽限期支持 Late Consumer

### 6.4 日志与可观测性

**核心文件**：`src/logging/logger.ts`、`src/logging/subsystem.ts`

- **分级日志**：Trace → Debug → Info → Warn → Error → Fatal → Silent
- **子系统 Logger**：`createSubsystemLogger("agents/acp-spawn")` 创建层级命名空间
- **敏感信息 Redaction**：`redact.ts` 基于正则边界匹配自动脱敏 API Key、Token
- **文件轮转**：默认 100MB 最大，保留 5 个历史文件
- **诊断包**：`diagnostic-support-bundle.ts` 收集系统快照用于故障排查

---

## 7. 请求处理全链路追踪

以下追踪一条 WhatsApp 消息从接收到回复的完整路径，展示各层如何协作：

```mermaid
sequenceDiagram
    participant U as 用户 (WhatsApp)
    participant CH as WhatsApp 插件
    participant GW as Gateway
    participant RT as 路由器
    participant AG as Agent 引擎
    participant MD as 模型 API
    participant TL as 工具层

    U->>CH: 发送消息
    CH->>CH: baileys 协议解析
    CH->>CH: normalize + 策略过滤
    CH->>GW: agent_send RPC
    GW->>RT: 路由解析
    RT->>RT: Session Key → AgentId
    RT->>GW: 返回 Session
    GW->>AG: 派发到 Agent 运行循环

    loop 思考循环
        AG->>MD: 模型调用 (带历史 + 工具列表)
        MD-->>AG: 流式返回 (文本增量)
        AG-->>GW: 实时广播到 UI
        MD-->>AG: tool_use 指令
        AG->>TL: 执行工具
        TL-->>AG: 工具结果
    end

    AG->>GW: 最终回复
    GW->>CH: RPC Response
    CH->>U: sendMessage
```

关键路径文件：

| 步骤 | 核心代码 |
|------|----------|
| 消息接入 | `extensions/whatsapp/src/inbound/monitor.ts` → `handleMessagesUpsert` |
| 策略过滤 | `extensions/whatsapp/src/auto-reply/monitor/on-message.ts` |
| RPC 调用 | `src/gateway/call.ts` → `agent_send` |
| 路由解析 | `src/routing/resolve-route.ts` → `resolveAgentRoute` |
| 消息分发 | `src/auto-reply/dispatch.ts` → `dispatchInboundMessage` |
| Agent 循环 | `src/agents/pi-embedded-runner/run.ts` → `runEmbeddedPiAgent` |
| 模型调用 | `src/agents/pi-embedded-runner/model.ts` → `resolveModelAsync` |
| 工具执行 | `src/agents/pi-tools.ts` → `createOpenClawTools` |
| 消息回传 | `extensions/whatsapp/src/auto-reply/deliver-reply.ts` → `deliverWebReply` |

---

## 8. 多平台客户端架构

OpenClaw 提供 4 个原生客户端 + 1 个 Web 控制台：

| 平台 | 目录 | 技术栈 | 说明 |
|------|------|--------|------|
| **iOS** | `apps/ios/` | Swift + SwiftUI | 含 WatchApp、Widget、ShareExtension |
| **Android** | `apps/android/` | Kotlin + Gradle | 原生 Android 应用 |
| **macOS** | `apps/macos/` | Swift + Swift Package Manager | 桌面菜单栏应用 |
| **Web UI** | `ui/` | Vite + React | Web 控制台 SPA |
| **共享库** | `apps/shared/` | Swift | OpenClawKit 跨 Apple 平台共享代码 |

客户端通过 **WebSocket** 连接 Gateway，享受实时流式消息推送。iOS/macOS 客户端额外支持：
- Canvas (A2UI) 实时协作渲染
- 语音交互（macOS MLX TTS）
- iOS Push 通知（用于执行审批等场景）

---

## 9. 开发者扩展指南

### 9.1 扩展类型

| 扩展类型 | 核心接口 | 典型场景 |
|----------|----------|----------|
| **Channel** | `ChannelPlugin` | 接入新聊天平台（如飞书、钉钉） |
| **Provider** | Provider manifest + auth hooks | 接入新模型厂商（如 Grok、DeepSeek） |
| **Memory** | `MemoryPluginCapability` | 自定义记忆/向量存储后端 |
| **Agent Harness** | `AgentHarness` | 自定义 Agent 运行时（如 codex） |
| **Hook** | `HookEntry` | 注入自定义逻辑（如审计日志） |
| **Tool** | 工具注册 + 执行函数 | 新增 Agent 能力（如天气查询） |

### 9.2 关键参考

- **Plugin SDK 入口**：`packages/plugin-sdk/src/index.ts`
- **Channel 插件范例**：`extensions/whatsapp/`（最完整）、`extensions/telegram/`
- **Provider 插件范例**：`extensions/anthropic/`、`extensions/openai/`
- **Hook 范例**：`extensions/memory-core/`
- **Manifest Schema**：`src/plugins/manifest.ts`
- **开发文档**：`docs/` 目录下各领域 `AGENTS.md`

### 9.3 架构约束

- 插件代码**禁止**引用 `src/` 内部模块（仅可通过 `openclaw/plugin-sdk` 或 manifest 注入的运行时助手）
- 核心代码**禁止**硬编码特定插件 ID 或频道逻辑
- 新公共 API 必须**向后兼容**、文档化、版本化（第三方插件生态存在）

---

> 本文档基于 OpenClaw 源码分析生成（2026-05），架构细节以实际代码为准。
