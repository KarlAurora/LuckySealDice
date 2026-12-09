# LuckySealDice 技术实现途径与可选方案分析

本文档基于对 **[LuckyLilliaBot](https://github.com/LuckyLilliaDev/LuckyLilliaBot)** 与 **[sealdice-core](https://github.com/sealdice/sealdice-core)** 最新源码与插件规范的调研，分析将海豹骰核心以插件形式兼容进 LuckyLilliaBot 统一管理与调用的关键约束、可选技术方案及演进建议。

---

## 1. 双框架核心现状与契合点

### 1.1 LuckyLilliaBot 插件能力基线

LuckyLilliaBot 是基于 **Node.js (≥ 22.15) + TypeScript + Cordis** 的多协议机器人开发框架，官方通过 `@luckylillia-dev/plugin-sdk`（v1.2+）提供完整的插件扩展能力：

| 能力域 | 框架机制 | 对集成海豹骰的价值 |
|---|---|---|
| **中立 Bot 与消息层** | `ctx.bots`、`bot/message`（顺序中间件）、`bot/event`（成员变动/撤回/申请等）、`bot/status`（账号上下线）、`@satorijs/element` (`h`) | 无需绑定单一协议，可统一接管 NTQQ、官方 QQ 机器人、Telegram 等多种平台账号，并自然继承 LLBot 的生效范围过滤与插件优先级顺序 |
| **底层平台扩展接口** | `bot.internal`（NTQQ 原生能力组）与通用方法（`muteGuildMember`、`kickGuildMember`、`deleteMessage` 等） | 可补齐群名片修改、合并转发、戳一戳、本地文件发送等骰娘高频能力 |
| **内置与官方协议适配器** | 内置 **Satori** 适配器；官方独立插件 `plugin-onebot11`、`plugin-milky` | 与海豹现有协议适配器天然存在交集 |
| **生命周期与资源托管** | `ctx.effect(() => () => cleanup)`、配置变更自动热重启、多实例隔离 | 可可靠托管外部子进程、本地端口/Socket 与文件句柄，避免僵尸进程 |
| **持久化与目录隔离** | `ctx.storage.dir('global')`（实例独占）、`ctx.storage.dir('host')`（跨实例共享） | 实例数据（海豹 `./data`）放 `global`，海豹二进制缓存放 `host`，天然兼容 LLBot 多实例管理器 |
| **WebUI 深度扩展** | `llbot.webui`、`ctx.page()`、`ctx.slot('dashboard.cards', ...)`、`ctx.webuiServer.route('/api/...', ...)` | 可将海豹管理面板/状态卡片整合进 LLBot 侧边栏，并通过后端反向代理复用 LLBot 登录鉴权与多实例 `/i/<实例名>/` 路径前缀 |
| **跨平台二进制分发** | `optionalDependencies` 分平台包范式（参考 `@luckylillia-dev/plugin-ffmpeg`）或运行时按需下载 + `PathInput` | 解决 Go 二进制在 Windows / Linux / macOS / Android(Termux) 的分发问题 |

### 1.2 SealDice Core 架构现状

`sealdice-core` 是基于 **Go** 编写的完整 TRPG 骰点核心，关键特征如下：

- **重度 Go 生态耦合**：包含 `dicescript` 骰点引擎、`goja` JS 插件虚拟机 + `esbuild`、SQLite/GORM/bbolt/`bluge` 全文检索引擎（牌堆、帮助文档、人物卡、跑团日志）、`echo/v4` + `huma/v2` WebUI & OpenAPI 管理服务。
- **受管运行友好**：`main.go` 已原生提供 `--hide-ui`（不弹桌面界面）、`--container-mode`（禁用内置 gocq/lagrange 客户端）、`--multi-instance`（允许 Windows 多开）、`--address=127.0.0.1:<port>`（自定义 WebUI 监听地址）、`--log-level` 等参数；通过进程 `cwd` 控制 `./data/` 与 `sealdice-lock.lock`。
- **统一 IM 适配接口 (`dice.PlatformAdapter`)**：约 16 个核心方法（收发私聊/群聊纯文本与消息段、发文件、改群名片、退群、禁言/踢人、异步取群信息、撤回/编辑消息）外加 `forwardMsgSender` 合并转发接口。已内置 `PlatformAdapterOnebot`、`PlatformAdapterMilky`、`PlatformAdapterSatori`、`PlatformAdapterHTTP` 等。
- **完整的 HTTP 管理接口**：`api/` 与 `api/v2/` 暴露了连接增删启停（`ImConnectionsAddMilky`、`ImConnectionsAddSatori`、`ImConnectionsAddReverseWs`、`ImConnectionsSetEnable` 等）、骰子配置、牌堆、JS 扩展、备份等接口；内置 `/v2ui/` 与 `/old-ui/` 两套前端。

---

## 2. 核心需要解决的 5 个工程问题

1. **运行时承载**：Go 编写的 `sealdice-core` 如何安全稳定地运行在 Node.js 宿主环境中，并支持 LLBot 插件停用、改配置重启与热重载？
2. **消息与指令链路融合**：如何接入 LLBot 的 `ctx.bots` 中立层，使其同时遵循 LLBot 的**群/账号生效范围**、**`bot/message` 中间件消费顺序**，并支持跨平台？
3. **零配置账号自动同步**：当 LLBot 新增/上线/下线账号时，如何免去用户在海豹里手动填端口、填 Token、配连接地址的繁琐步骤？
4. **WebUI 统一体验**：如何在 LLBot 统一 WebUI 与鉴权体系下管理海豹（含多实例 `/i/<实例名>/` 路径前缀），避免双端口、双密码割裂？
5. **插件间能力复用与上游同步**：其他 LLBot 插件能否调用海豹能力（如骰点/人物卡），同时如何低成本跟进 `sealdice-core` 上游迭代？

---

## 3. 可选技术实现方案

### 方案 A：Sidecar 子进程托管 + 内置虚拟协议桥（推荐起步方案）

#### 核心架构

不修改 `sealdice-core` 上游源码，由 LuckyLilliaBot 插件以受管子进程（Sidecar）方式拉起官方 `sealdice-core` 二进制；同时在插件内部基于 `ctx.bots` 启动一个**仅监听本机回环（`127.0.0.1:0` 动态随机端口 + 一次性随机 Token）的轻量虚拟协议服务端**（例如虚拟 Milky / OneBot 11 / Satori），让海豹通过其原生适配器连接该虚拟端点。

```mermaid
flowchart LR
  subgraph LLBot["LuckyLilliaBot 宿主 (Node.js / Cordis)"]
    Bots["ctx.bots (NTQQ / 官方QQ / TG...)"]
    Plugin["LuckySealDice 插件"]
    VBridge["内置 Loopback 虚拟协议桥\n(Milky / OneBot11 / Satori)"]
    Proxy["webuiServer 反向代理\n/api/lucky-sealdice/*"]
    UI["LLBot WebUI 侧边栏页面 &\nDashboard 状态卡片"]

    Bots <-->|"bot/message, bot/event, bot/status"| Plugin
    Plugin <--> VBridge
    UI <--> Proxy
  end

  subgraph SD["sealdice-core 受管子进程 (官方二进制)"]
    Adapter["原生 PlatformAdapter\n(Milky / OneBot / Satori)"]
    Core["DiceManager / dicescript\nGoja JS插件 / SQLite / Bluge"]
    SDWeb["Echo WebUI & Huma API\n(127.0.0.1:随机端口)"]

    Adapter <--> Core
    SDWeb <--> Core
  end

  VBridge <-->|"本地 WS / HTTP\n(动态端口 + 随机 Token)"| Adapter
  Proxy <-->|"本地 HTTP 代理 + 路径重写"| SDWeb
```

> **子变体 A-Lite（纯编排外部协议模式）**：不自建虚拟协议桥，而是读取/引导连接 LLBot 已开启的 Satori / Milky / OneBot 11 服务端口。实现最快，但**无法享受 LLBot 的插件生效范围过滤、无法控制 `bot/message` 中间件消费顺序、且依赖用户额外安装/开放协议插件**。因此方案 A 强烈建议采用**内置 Loopback 虚拟协议桥**形态。

#### 关键实现要点

- **进程托管与隔离**：
  - 使用 `child_process.spawn` 启动 `sealdice-core --hide-ui --container-mode --multi-instance --address=127.0.0.1:<port>`。
  - 子进程 `cwd` 固定到 `await ctx.storage.dir('global')`（实现 LLBot 多实例完全隔离）；二进制包缓存在 `await ctx.storage.dir('host')` 或通过 npm `optionalDependencies` 分平台分发。
  - 通过 `ctx.effect` 注册清理钩子（先发优雅退出信号，超时兜底 `SIGTERM`/`SIGKILL`），并接入异常重启退避策略。
- **协议选择策略（虚拟协议桥）**：
  - **虚拟 Milky（NTQQ 优先）**：海豹的 `PlatformAdapterMilky` 支持合并转发（`forwardMsgSender`）、群名片、文件发送等 QQ 完整特性，协议结构清晰、无旧版 CQ 码历史包袱。
  - **虚拟 OneBot 11（兼容性备选）**：生态成熟，海豹的 `PlatformAdapterOnebot` 同样支持合并转发、群名片、禁言/踢人等。
  - **虚拟 Satori（跨平台统一）**：与 LLBot 中立层元素（`@satorijs/element`）几乎零转换损耗，天然支持官方 QQ、Telegram 等多平台；但海豹当前 `PlatformAdapterSatori` 对部分 QQ 特色动作（如合并转发、改群名片）覆盖度不如 Milky/OneBot。
  - 可在虚拟桥内按 Bot 平台自动分流（NTQQ 走 Milky/OneBot，非 NTQQ 走 Satori），并通过海豹 `api/conn.go` 接口在插件启动或 `bot/status` 变化时自动同步连接。
- **WebUI 统一接入**：
  - 后端通过 `ctx.webuiServer.route('/api/lucky-sealdice', ...)` 代理海豹的管理 API 与前端资源，外部不暴露海豹独立端口，鉴权全部收口到 LLBot WebUI。
  - 前端提供 LLBot 风格的状态概览与基础配置页（`SchemaSettings` + Dashboard 卡片），并提供嵌入式面板（iframe 经由反代路径打开海豹原生 `/v2ui/` 或 `/old-ui/`）满足牌堆/JS 插件/跑团日志等深度管理需求。

#### 优缺点评估

- **优点**：
  - **100% 保留海豹完整能力与生态**（dicescript、Goja JS 扩展、牌堆、帮助文档、跑团日志、既有数据目录直接迁移）。
  - **零侵入 `sealdice-core` 上游源码**：直接复用官方 Release 二进制，上游发版即可升级，维护成本最低。
  - **进程级故障隔离**：海豹内存泄漏或 panic 不会导致 LuckyLilliaBot 宿主掉线。
  - **开箱即用**：用户无需手动安装配置 OneBot/Milky 外部连接。
- **缺点**：
  - 额外常驻一个 Go 进程（典型内存占用约 40–100 MB）。
  - 无法精准获知“某条消息是否被海豹指令消费”，`bot/message` 中间件通常只能旁路投递（或用启发式前缀判断），与 LLBot 其他指令插件存在并发响应风险。
  - LLBot 特有能力（如 QQ 官方机器人的被动回复 `referrer`、流式 Markdown、原生交互按钮）受限于标准协议字段，较难无损透传。
  - 反代海豹原生 WebUI 时，需处理其根路径重定向（`/` → `/old-ui/` 或 `/v2ui/`）及静态资源绝对路径改写。

---

### 方案 B：定制版 Sidecar + 专用 `PlatformAdapterLLBot`（深度融合方案）

#### 核心架构

在方案 A 的进程托管基础上，对 `sealdice-core` 做极薄、模块化的源码扩展（理想情况向海豹上游提 PR，前期维护最小 Patch 分支）：新增专用适配器 **`PlatformAdapterLLBot`** 与嵌入模式支持，让海豹核心与 LuckyLilliaBot 插件通过 **Unix Domain Socket / Windows Named Pipe（或本地 WebSocket）+ 结构化 RPC 协议** 直接对话。

```mermaid
flowchart LR
  subgraph LLBot["LuckyLilliaBot 宿主 (Node.js / Cordis)"]
    Bots["ctx.bots & bot.internal"]
    Other["其他 LLBot 插件"]
    Svc["LuckySealDice Service\n(implements: ['sealdice'])"]
    RPCClient["双向 JSON-RPC / Protobuf\n(Named Pipe / UDS)"]
    Proxy["webuiServer 代理\n(原生 basePath 支持)"]

    Bots <--> Svc
    Other -->|"ctx.sealdice.roll() / attrs"| Svc
    Svc <--> RPCClient
  end

  subgraph SD["sealdice-core (含 PlatformAdapterLLBot)"]
    LLAdapter["PlatformAdapterLLBot\n(实现 PlatformAdapter + forwardMsgSender)"]
    Core["DiceManager / IMSession / Ext"]
    SDWeb["Echo WebUI\n(支持 --base-path / --embedded)"]

    LLAdapter <--> Core
    SDWeb <--> Core
  end

  RPCClient <-->|"IPC 双向长连接\n(含消费回执 & referrer 映射)"| LLAdapter
  Proxy <--> SDWeb
```

#### 相对方案 A 的核心增强

1. **精准的中间件消费协作**：消息发送给 `PlatformAdapterLLBot` 后，海豹侧执行指令匹配并返回 `{ matched: boolean, handled: boolean }`，插件据此决定在 `bot/message` 中消费消息还是调用 `await next()` 交由后续 LLBot 插件处理，彻底消除双响应冲突。
2. **原生透传平台专有能力**：
   - 将 LLBot 的 `session.event.referrer` 与消息 ID 建立短期映射，海豹异步回复时自动携带对应 `referrer`，完整兼容 **QQ 官方机器人**的被动回复额度机制。
   - 完整映射 `bot.features` 与 `bot.internal`（NTQQ 群名片、合并转发、撤回、禁言、踢人、文件发送、扩展元素降级）。
3. **对外提供 Cordis 服务（`implements: ['sealdice']`）**：
   - 允许 LLBot 内其他插件（例如 AI 对话插件、群管插件）通过 `ctx.inject(['sealdice'], ...)` 直接调用海豹的骰点表达式计算、人物卡读写或牌堆抽取能力，实现真正意义上的「统一调用」。
4. **更优雅的嵌入与 WebUI 融合**：
   - 为海豹新增 `--embedded`（通过 stdin EOF/心跳自动退出、禁用托盘与自更新、免二次登录令牌）与 `--base-path`（原生适配 `/i/<实例名>/api/lucky-sealdice/ui/` 挂载前缀，免去脆弱的 HTML/JS 路径改写）。

#### 优缺点评估

- **优点**：
  - 集成度与用户体验最高（精准中间件路由、支持官方 QQ `referrer`、支持导出 `ctx.sealdice` 服务、WebUI 反代无 hack）。
  - 依然保持进程隔离和 100% 海豹生态兼容性。
- **缺点**：
  - 需要维护一个轻量的 `sealdice-core` Patch 分支（直到相关扩展被上游接受），并配置 GitHub Actions 交叉编译多平台二进制产物（Win/Linux/macOS/Android）。
  - 前期研发工作量高于方案 A。

---

### 方案 C：进程内原生桥接（Go `c-shared` + Node-API `.node` / Go WASM）

#### 核心思路

尝试把 `sealdice-core` 直接编译进 Node.js 同一进程，彻底消除子进程：

- **C1（Go `c-shared` + N-API）**：参考 `@luckylillia-dev/plugin-ffmpeg` 的跨平台 `.node` 分发模式，将海豹 `DiceManager` 封装为 C ABI 动态库，再用 C/C++ Node-API 壳暴露给 Node.js。
- **C2（Go 编译为 WASI/WASM）**：用 `GOOS=wasip1 GOARCH=wasm` 编译运行于 Node.js WASI 沙箱。

#### 关键阻塞点分析（为什么不推荐用于完整核心）

1. **C2（WASM）对完整 `sealdice-core` 实际不可行**：海豹重度依赖 SQLite（文件锁 `flock`）、`bluge` 磁盘索引、`echo/v4` HTTP 监听服务、`esbuild`、`goja` 及 OS 级系统调用，WASI 运行时无法完整承载。仅适合拆分出无状态的纯表达式子库 `sealdice/dicescript`。
2. **C1（`c-shared` + N-API）与 LLBot 插件生命周期严重冲突**：
   - LLBot 插件支持**热重载、改配置自动重启、停用再启用与同包多实例**；但 Go 运行时（GC、goroutine 调度器、信号处理器）一旦通过动态库加载进进程，**无法通过 `dlclose` 安全卸载或二次初始化**。
   - `sealdice-core` 源码中存在大量包级全局状态（如 `api.myDice`、`api.dm`、`sealLock`、相对路径 `./data` 假设及部分 `os.Exit` 调用），多实例或重载时极易发生状态污染。
   - Go runtime 信号抢占（如 `SIGURG`）与 V8/libuv 同进程共存存在隐蔽崩溃风险，且任何 panic/segfault 都会直接拖垮整个 LuckyLilliaBot 进程。
   - 跨平台 CGO + C++ N-API 编译矩阵维护成本极高。

#### 结论

**不推荐**作为完整 `sealdice-core` 的承载方案；仅当未来需要把纯计算组件 `dicescript` 轻量化嵌入进程内时可考虑 WASM。

---

### 方案 D：TypeScript 原生重构（仅复用 `dicescript` 与数据规范）

#### 核心思路

放弃直接运行 `sealdice-core`，使用 TypeScript 基于 `@luckylillia-dev/plugin-sdk`、`ctx.database`、`ctx.command` 从零实现一套原生骰娘插件，仅引入 `dicescript`（编译为 WASM 或轻量移植）并尝试兼容海豹的牌堆文件格式和常用指令语法。

#### 优缺点评估

- **优点**：纯 TS/Node.js 单栈、零多语言二进制分发问题、内存占用极低、与 LLBot 数据库/指令/WebUI 风格完全一致。
- **缺点**：**难以实现真正兼容**。海豹多年积累的规则系统（COC7/DND5E/FATE 等）、自定义文案模板、Goja JS 插件 API 生态、帮助文档全文检索、跑团染色日志、黑名单/审查/备份体系极其庞大，重写成本以人年计且无法与社区既有海豹插件/数据库保持兼容。实质上属于“新建一个类海豹骰插件”，偏离“兼容 `sealdice-core` 核心”的目标。

---

## 4. 综合对比矩阵

| 维度 | 方案 A（Sidecar + 内置虚拟协议桥） | 方案 B（定制 Sidecar + `PlatformAdapterLLBot`） | 方案 C（`c-shared` N-API / WASM） | 方案 D（TS 原生重写） |
|---|---|---|---|---|
| **海豹生态兼容性** | ★★★★★（100%） | ★★★★★（100%） | ★★★☆☆（热重载/多实例隐患） | ★★☆☆☆（仅局部兼容） |
| **LLBot 体系融合度** | ★★★★☆（生效范围/多实例/WebUI） | ★★★★★（含中间件消费/referrer/Service） | ★★★☆☆（无进程隔离） | ★★★★★（完全原生） |
| **上游同步成本** | ★★★★★（零源码修改，极低） | ★★★☆☆（需维护薄补丁或推 PR） | ★☆☆☆☆（重度重构全局状态） | ★☆☆☆☆（长期人工追赶） |
| **稳定性与崩溃隔离** | ★★★★★（进程隔离） | ★★★★★（进程隔离） | ★☆☆☆☆（单点崩溃拖垮宿主） | ★★★★★ |
| **跨平台分发难度** | ★★★★☆（直接拉官方二进制） | ★★★☆☆（需自建 CI 编译） | ★☆☆☆☆（CGO + N-API 矩阵） | ★★★★★（纯 JS） |
| **内存开销** | ★★★☆☆（+40~100 MB） | ★★★☆☆（+40~100 MB） | ★★★★☆ | ★★★★★（极低） |
| **首期落地周期** | **最快（1~2 周出 MVP）** | 中等（3~5 周） | 长且风险高 | 极长（数月+） |
| **推荐程度** | **强烈推荐（Phase 1 首选）** | **强烈推荐（Phase 2 终态）** | 不推荐 | 仅适合独立轻骰项目 |

---

## 5. 推荐实施路线：A → B 渐进式演进

综合工程风险、落地速度与最终体验，推荐采用 **“Phase 1 落地方案 A（内置虚拟协议桥），Phase 2 演进至方案 B（`PlatformAdapterLLBot` + 服务导出）”** 的渐进架构，两者在 LLBot 插件侧的目录管理、生命周期托管、WebUI 框架与配置 Schema 可 **90% 以上复用**。

### Phase 1：最小可行闭环（方案 A — 零侵入上游）

1. **插件骨架与生命周期管理**：
   - 使用 `@luckylillia-dev/plugin-sdk` 搭建插件包（建议包名 `luckylillia-plugin-sealdice` 或仓库内 monorepo 结构）。
   - 实现 `SealDiceProcessManager`：托管 `sealdice-core` 启停、工作目录隔离（`ctx.storage.dir('global')`）、二进制管理（自动下载官方 Release 至 `ctx.storage.dir('host')` 或支持用户通过 `PathInput` 指定本地二进制）、日志桥接到 `ctx.logger('sealdice')`。
2. **内置 Loopback 虚拟协议桥（核心模块）**：
   - 优先实现**虚拟 Milky（或 OneBot 11）服务端**监听 `127.0.0.1:0`，将 `ctx.bots` 的 `bot/message`、`bot/event`、`bot/status` 转换为协议事件推送给海豹，并将海豹下发的发消息/合并转发/改群名片/发文件请求翻译回 `bot.sendMessage` / `bot.internal`。
   - 启动完成后自动调用海豹 HTTP API 注册/启用对应连接，做到用户零端口配置。
3. **WebUI 统一入口**：
   - 注册 `ctx.webuiServer.route('/api/lucky-sealdice', ...)` 代理海豹 API 与 WebUI。
   - 注册侧边栏页面（设置页 + 海豹控制面板入口）与 `dashboard.cards` 运行状态卡片。

### Phase 2：深度融合（向方案 B 演进）

1. **在 `sealdice-core` 侧扩展 `PlatformAdapterLLBot`**：
   - 通过独立 adapter 文件 + 最小启动参数改动（`--embedded`、`--base-path`）实现与 LLBot 的 IPC 双向 RPC，争取向上游提交 PR 减少分支维护负担。
2. **补齐深度体验**：
   - 精确的 `bot/message` 消费控制（命中海豹指令则拦截，否则 `next()`）。
   - QQ 官方机器人 `referrer` 映射透传与全平台（NTQQ / 官方 QQ / Telegram）无差别接入。
   - 导出 Cordis `sealdice` 服务（`llbot.service.implements: ["sealdice"]`），开放给 LLBot 生态其他插件统一调用。

---

## 6. 待决策问题（进入编码前确认）

1. **起步路线选择**：直接采用 **Phase 1（方案 A：零修改海豹二进制 + 内置虚拟协议桥）** 快速打通，还是一步到位进入 **方案 B（维护海豹分支新增 `PlatformAdapterLLBot`）**？
2. **Phase 1 虚拟协议桥优先协议**：若选方案 A，优先对接 **Milky**（对 NTQQ 合并转发/现代协议最友好）、**OneBot 11**（海豹侧最久经考验），还是 **Satori**（跨平台最简洁，可覆盖官方 QQ）？
3. **二进制分发形态**：优先采用「**运行时按平台自动下载官方 Release 到 `ctx.storage.dir('host')` + 支持手动指定路径**」（npm 包体积极小，适合快速发布），还是像 `@luckylillia-dev/plugin-ffmpeg` 一样发布分平台 npm `optionalDependencies` 子包？
4. **WebUI 形态预期**：首期采用「**LLBot 原生配置/状态页 + 内嵌反代海豹原生 WebUI**」，还是希望逐步用 React 重写高频功能（如开关、群配置、牌堆、日志）为原生 LLBot 风格页面？
