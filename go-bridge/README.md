# `go-bridge`: `sealdice-core` 方案 B 扩展层

本目录存放面向 [`sealdice/sealdice-core`](https://github.com/sealdice/sealdice-core) 的最小侵入式 Go 扩展代码，**不引入任何新的第三方 Go 依赖**（直接复用海豹已有的 `gorilla/websocket`、`google/uuid` 与标准库）。

## 文件说明

| 文件 | 作用 |
|---|---|
| `dice/platform_adapter_llbot.go` | 实现 `dice.PlatformAdapter` 与 `dice.forwardMsgSender`，并通过同步执行计数与 `referrerKey` 追踪支撑中间件消费回执与官方 QQ 被动回复 |
| `dice/platform_adapter_llbot_rpc.go` | `LLBotIPCClient`：双向 JSON-RPC 2.0 WebSocket 客户端，处理 `llbot.hello`、`bot.sync`、`event.message`、`event.notice`、`dice.status`、`dice.roll`、`dice.execute`、`core.shutdown` |
| `dice/platform_adapter_llbot_message.go` | `LLBotWireElement` ↔ `message.IMessageElement` 与平台/账号 ID 归一化转换 |
| `main_llbot_embedded.go` | 嵌入运行入口 `runLLBotEmbedded`：跳过桌面托盘、监控 `stdin` 管道 EOF 与信号并优雅落盘退出 |

## 本地应用补丁与构建（需要 Go 工具链）

```bash
# 1. 自动浅克隆 sealdice-core 并应用 go-bridge 扩展与最小入口钩子
node scripts/apply-sealdice-patch.mjs --clone --target .sealdice-upstream

# 2. 下载内置前端资源并编译定制版二进制
cd .sealdice-upstream
go generate ./static/...
go build -o ../bin/sealdice-core-llbot-windows-amd64.exe .
```

也可直接通过 GitHub Actions 工作流 `.github/workflows/build-sealdice-core.yml` 跨平台自动编译全部目标产物并发布到 GitHub Releases。
