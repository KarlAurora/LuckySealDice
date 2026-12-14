# LuckySealDice

将新一代 TRPG 骰点机器人核心 **[SealDice (`sealdice-core`)](https://github.com/sealdice/sealdice-core)** 以 **方案 B（受管定制 Sidecar + 专用 `PlatformAdapterLLBot` 双向 JSON-RPC 2.0 IPC 适配器）** 深度接入 **[LuckyLilliaBot](https://github.com/LuckyLilliaDev/LuckyLilliaBot)**，实现多平台账号、消息中间件、生命周期、数据目录、WebUI 与骰点服务的统一管理与调用。

## 架构概览

```text
LuckySealDice/
├── src/                        # LuckyLilliaBot 插件后端 (TypeScript / Cordis)
│   ├── index.ts                # 插件入口 (Config, inject, apply)
│   ├── service.ts              # Cordis Service: ctx.sealdice (roll / execute / status / 生命周期)
│   ├── webui-proxy.ts          # ctx.webuiServer 路由：状态/控制 API + 海豹 WebUI 反向代理
│   ├── protocol/               # 本地 Loopback WS JSON-RPC 2.0、Satori↔WireElement 转换、Referrer 映射
│   ├── runtime/                # 跨平台 Release 二进制自动下载/缓存 + 子进程托管与退避重启
│   └── bridge/                 # ctx.bots 账号同步、bot/message 精准消费判定、action.* 出站执行
├── webui/index.js              # 免构建 ESM React 前端：侧边栏控制台、Dashboard 状态卡片、设置页
├── go-bridge/                  # sealdice-core 最小侵入 Go 扩展层 (PlatformAdapterLLBot + 嵌入入口)
├── scripts/
│   └── apply-sealdice-patch.mjs # 一键拉取上游 sealdice-core 并应用 go-bridge 扩展与入口钩子
├── docs/
│   ├── architecture-options.md # 技术途径调研与 4 套方案对比分析
│   └── ipc-protocol.md         # lucky-sealdice/rpc/v1 双向 JSON-RPC 2.0 协议规范
├── test/                       # 单元测试 + 基于 @luckylillia-dev/plugin-sdk/testing 的端到端集成测试
└── .github/workflows/          # Node CI + Go 编译校验 + 多平台 Release 交叉编译工作流
```

## 核心特性

- **100% 保留海豹生态**：完整运行 `sealdice-core` 的 `dicescript`、规则扩展（COC/DND 等）、Goja JS 插件、牌堆、帮助文档、人物卡与跑团日志。
- **零端口手配与跨平台统一同步**：通过仅监听 `127.0.0.1:0` + 一次性随机 Bearer Token 的本地 WebSocket JSON-RPC 2.0 通信，`ctx.bots` 下所有账号（NTQQ / 官方 QQ / Telegram 等）自动同步至海豹。
- **精准的中间件消费控制**：`event.message` 同步返回 `{ handled, replyCount }`，命中骰子指令时自动拦截不穿透，普通聊天继续 `next()` 交给其他 LLBot 插件。
- **官方 QQ 被动回复透传**：内置 `ReferrerStore` 短时映射，完整透传 `session.event.referrer`。
- **统一服务调用 (`ctx.sealdice`)**：声明 `implements: ["sealdice"]`，供其他 LLBot 插件通过 `ctx.inject(['sealdice'], ...)` 直接调用 `roll()` / `execute()` / `getCoreStatus()`，或通过 `registerRollNarrator()` 接管掷骰与检定文案生成。
- **可选 AI 掷骰自定义文案**：默认关闭，开启后在完整保留海豹真实掷骰与检定结果的前提下由 AI 生成个性化旁白/点评：
  - **原生兼容 LuckyGemini `ctx.ai` 与统一角色人设**：自动注入可选的 `ctx.ai` 服务（兼容 LuckyGemini `AgyAiProviderService` 与 `@luckylillia/plugin-aiprovider`），并内置 LuckyGemini 人设兼容层——自动同步全局及分群工作区的角色设定、语言风格、口癖禁忌、对话示例与世界书词条，确保机器人跑团掷骰与日常群聊人设完全一致；
  - 支持在 WebUI 设置中通过 `.role('ai-model')` 直接下拉选择 LuckyGemini / `agy-cli` 模型，零 API Key 即可开箱即用；同时支持内置 OpenAI 兼容接口（含无鉴权本地桥）以及 `ctx.sealdice.registerRollNarrator(name, handler)` 外部接管；
  - 支持两种输出模式：默认「保留海豹原始结果 + 附带 AI 文案」（数值 100% 不走样）与「AI 融合改写」（自带关键数值保留校验与原结果兜底）；
  - 支持 `.aidice on/off/mode/style/status/reset` 按群开关与定制风格，可选附带最近群聊上下文，超时/失败自动回退海豹原回复且绝不泄露暗骰结果。
- **统一 WebUI 与多实例隔离**：数据目录自动落在 `ctx.storage.dir('global')`，二进制缓存共享于 `ctx.storage.dir('host')`；通过 `ctx.webuiServer.route('/api/lucky-sealdice', ...)` 统一鉴权反代海豹原生控制台，并提供 AI 文案实时预览测试。

## 安装到 LuckyLilliaBot（统一安装方式）

需要 Node.js ≥ 22.15.0 与 LuckyLilliaBot (LLBot 9.x)，本插件遵循统一的 LuckyLilliaBot 插件安装规范，支持以下两种等价方式：

### 方式一：一键本地部署（开发调试推荐）

```bash
npm install
npm test
npm run deploy:local
```

- 自动构建并将 `package.json` 中 `files` 声明的运行产物部署到标准路径 `<LuckyLilliaBot>/data/plugins/luckylillia-plugin-sealdice/`，仅安装运行时依赖（`--omit=dev`），并通过 `scripts/post-deploy.mjs` 自动同步本地编译的 `sealdice-core` 二进制（若存在于 `bin/`）。
- 可通过参数 `--llbot <LLBot根目录>` 或环境变量 `LLBOT_ROOT` 指定自定义 LLBot 路径（默认 `D:\LuckyLillia\bin\llbot`）。
- 若位于多插件工作区根目录（`d:\llbot-plugin`），也可直接运行 `npm run deploy -- LuckySealDice` 或 `npm run deploy`。
- 随后在 LuckyLilliaBot WebUI -> **插件** -> 扫描本地插件，信任并启用 **海豹骰核心 (LuckySealDice)** 即可。

### 方式二：打包标准 `.tgz` 后通过 WebUI「本地安装」（分发安装推荐）

```bash
npm install
npm run pack:plugin
```

- 将自动构建并在 `dist/`（工作区根目录 `npm run pack -- LuckySealDice` 则输出到 `dist-packages/`）生成经校验的标准 `luckylillia-plugin-sealdice-<version>.tgz`。
- 在 LuckyLilliaBot WebUI -> **插件** -> **本地安装** 中上传该 `.tgz` 即可自动校验、安装并重载。

## 本地开发与源码挂载调试

在 LuckyLilliaBot 源码或发布版中挂载本插件目录热重载调试：

```bash
# 终端一（插件目录）
npm run dev

# 终端二（LLBot 目录，传入本仓库的上一级目录）
node llbot.js --plugin-dir /path/to/parent-of-LuckySealDice --plugin-hmr
```

## 构建定制版 `sealdice-core`（含 `PlatformAdapterLLBot`）

本机安装 Go 工具链后，可执行：

```bash
# 拉取上游 sealdice-core 并注入 go-bridge 扩展
npm run sealdice:patch -- --clone --target .sealdice-upstream

# 下载内置前端资源并编译二进制（产物路径可在插件设置 binaryPath 中指定）
cd .sealdice-upstream
go generate ./static/...
go build -o ../bin/sealdice-core-llbot-windows-amd64.exe .
```

或直接推送 `v*` 标签 / 手动触发 GitHub Actions [build-sealdice-core.yml](.github/workflows/build-sealdice-core.yml)，自动交叉编译 Windows / Linux / macOS 二进制并发布到 GitHub Releases，插件开启自动下载模式即可零配置拉取。

## 文档

- [架构方案分析与对比](./docs/architecture-options.md)
- [IPC JSON-RPC 2.0 协议规范](./docs/ipc-protocol.md)
- [Go 扩展层说明](./go-bridge/README.md)
