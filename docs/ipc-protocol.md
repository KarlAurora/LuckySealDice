# LuckySealDice IPC 协议规范 (`lucky-sealdice/rpc/v1`)

本文档定义了 LuckyLilliaBot 插件（**Host**）与内置 `PlatformAdapterLLBot` 的 `sealdice-core` 子进程（**Core**）之间的双向通信协议。

---

## 1. 传输层与安全约定

- **协议**：JSON-RPC 2.0 over WebSocket（全双工文本帧，UTF-8 JSON）。
- **监听地址**：由 Host 启动内部 WebSocket 服务端，仅绑定 `127.0.0.1:0`（OS 分配动态空闲端口），路径 `/rpc`。
- **认证**：每次启动由 Host 生成 32 字节加密随机令牌（Hex 编码），通过环境变量 `LLBOT_IPC_TOKEN` 传递给 Core（**不出现在命令行参数中**）。Core 握手时必须携带：
  ```http
  Authorization: Bearer <LLBOT_IPC_TOKEN>
  ```
- **进程启动参数约定**：
  ```bash
  sealdice-core \
    --hide-ui \
    --container-mode \
    --multi-instance \
    --address=127.0.0.1:<webuiPort> \
    --llbot-ipc=ws://127.0.0.1:<ipcPort>/rpc \
    --llbot-base-path=/api/lucky-sealdice/ui
  ```
- **附加环境变量**：
  - `LLBOT_IPC_TOKEN`：WebSocket Bearer Token
  - `LLBOT_PARENT_PID`：Host Node.js 进程 PID（用于 Core 在父进程异常消失时自检退出）
  - `LLBOT_EMBEDDED=1`：启用嵌入模式（关闭桌面托盘、关闭自动弹窗、信任本机 IPC 管理调用）

---

## 2. 通用消息结构与 WireElement

### 2.1 JSON-RPC 2.0 帧

```ts
interface RpcRequest {
  jsonrpc: '2.0'
  id: string | number
  method: string
  params?: Record<string, unknown>
}

interface RpcResponse {
  jsonrpc: '2.0'
  id: string | number
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

interface RpcNotification {
  jsonrpc: '2.0'
  method: string
  params?: Record<string, unknown>
}
```

### 2.2 统一消息元素 (`WireElement`)

用于在 LuckyLilliaBot 的 `@satorijs/element` 与 `sealdice-core` 的 `message.IMessageElement` 之间无损双向映射：

```ts
type WireElement =
  | { type: 'text'; text: string }
  | { type: 'at'; id: string; name?: string; all?: boolean }
  | { type: 'quote'; id: string; senderId?: string }
  | { type: 'image'; url?: string; file?: string; base64?: string; mime?: string }
  | { type: 'audio'; url?: string; file?: string }
  | { type: 'file'; url?: string; file?: string; filename?: string }
  | { type: 'face'; id: string; name?: string }
  | { type: 'poke'; target: string }
  | { type: 'tts'; text: string }
```

### 2.3 平台与 ID 规范

- `botSid`：LuckyLilliaBot 的唯一账号键，格式 `<platform>:<selfId>`（例如 `ntqq:12345678`、`qq:1020001`、`telegram:998877`）。
- 海豹内部平台映射：
  - `ntqq` → `QQ`（兼容海豹既有 `QQ-Group:<id>` / `QQ:<id>` 历史数据格式！）
  - `qq`（官方机器人）→ `QQ`（频道会话保持 `qqguild:` 原始 ID，群聊保持 openid）
  - `telegram` → `TG`
  - 其他平台 → 大写平台名（如 `DISCORD`、`KOOK`）

---

## 3. 生命周期与账号同步方法

### 3.1 `llbot.hello`（Core → Host, Request）

Core 连通 WebSocket 并完成 `DiceManager` 初始化后发送，通知 Host 核心已就绪并拉取当前在线账号列表。

- **Params**：
  ```json
  {
    "protocolVersion": "1.0",
    "coreVersion": "1.5.0-llbot",
    "pid": 12345,
    "webuiAddr": "127.0.0.1:13211",
    "capabilities": ["sync-execute", "forward", "referrer", "dice-roll", "dice-execute", "action-meta"]
  }
  ```
- **Result**：
  ```json
  {
    "ok": true,
    "instanceId": "default",
    "bots": [
      {
        "sid": "ntqq:12345678",
        "platform": "ntqq",
        "selfId": "12345678",
        "nickname": "小海豹",
        "online": true,
        "features": ["message.face", "message.forward", "guild.plain"]
      }
    ]
  }
  ```

### 3.2 `bot.sync`（Host → Core, Notification）

当 LLBot 侧 `bot/status` 变化（账号上线、下线、注册、注销）时下发最新账号快照；Core 幂等地创建、更新或停用对应的 `EndPointInfo`（`ProtocolType = "llbot"`）。

- **Params**：`{ "bots": BotSnapshot[] }`

### 3.3 `core.ping`（Host → Core, Request）

保活探测，返回 `{ "ts": 1733745600000 }`。

### 3.4 `core.shutdown`（Host → Core, Request）

Host 卸载插件或重启配置前调用，Core 立即落盘数据库、关闭扩展存储并退出进程，返回 `{ "ok": true }`。

---

## 4. 入站事件（Host → Core）

### 4.1 `event.message`（Host → Core, Request）

在 LLBot `ctx.on('bot/message', ...)` 中间件中调用，支持同步执行并返回是否命中消费，从而让 Host 精确决定是否调用 `await next()`。

- **Params**：
  ```json
  {
    "botSid": "ntqq:12345678",
    "platform": "ntqq",
    "selfId": "12345678",
    "messageId": "msg-001",
    "messageType": "group",
    "groupId": "987654321",
    "guildId": "987654321",
    "channelId": "987654321",
    "groupName": "跑团测试群",
    "sender": {
      "userId": "10001",
      "nickname": "调查员A",
      "groupRole": "member",
      "isRobot": false
    },
    "timestamp": 1733745600,
    "rawText": ".r 1d100",
    "strippedText": ".r 1d100",
    "atSelf": false,
    "elements": [{ "type": "text", "text": ".r 1d100" }],
    "referrerKey": "ref_a1b2c3d4"
  }
  ```
- **Result**：
  ```json
  {
    "handled": true,
    "replyCount": 1
  }
  ```

> **Referrer 透传机制**：Host 在收到包含 `session.event.referrer` 的事件时生成短期 `referrerKey` 并缓存（默认 TTL 10 分钟），通过 `event.message` 传给 Core。`PlatformAdapterLLBot` 在该 `MsgContext` 触发发送回复时原样回传 `referrerKey`，Host 还原出原始 `referrer` 传给 `bot.sendMessage(..., { referrer })`。

### 4.2 `event.notice`（Host → Core, Notification）

转发非消息类平台事件（进群、退群、成员加入/离开、好友申请、加群申请、消息撤回、戳一戳等）。

- **Params**：
  ```json
  {
    "botSid": "ntqq:12345678",
    "type": "guild-member-added",
    "groupId": "987654321",
    "channelId": "987654321",
    "userId": "10002",
    "operatorId": "10001",
    "messageId": "",
    "timestamp": 1733745605,
    "extra": {}
  }
  ```

---

## 5. 出站平台动作（Core → Host, Request）

所有由 `PlatformAdapterLLBot` 触发的平台调用均走以下 RPC 方法，Host 根据 `botSid` 定位 `ctx.bots.get(botSid)` 并执行通用方法或 `bot.internal` 扩展：

| Method | Params | Result |
|---|---|---|
| `action.sendMessage` | `{ botSid, targetType: "group"\|"private", targetId, channelId?, text?, elements?, quoteId?, referrerKey?, flag?, meta?: { commandInfo?, commandHideFlag?, ruleSystem?, playerName?, groupName? } }` | `{ messageIds: string[], finalText?: string }` |
| `action.sendForward` | `{ botSid, targetType: "group"\|"private", targetId, nodes: { name, uin, content }[], referrerKey? }` | `{ ok: boolean, messageIds?: string[] }` |
| `action.sendFile` | `{ botSid, targetType: "group"\|"private", targetId, path, filename?, referrerKey? }` | `{ ok: boolean }` |
| `action.setGroupCard` | `{ botSid, groupId, userId, cardName }` | `{ ok: boolean }` |
| `action.quitGroup` | `{ botSid, groupId }` | `{ ok: boolean }` |
| `action.memberBan` | `{ botSid, groupId, userId, durationSec }` | `{ ok: boolean }` |
| `action.memberKick` | `{ botSid, groupId, userId }` | `{ ok: boolean }` |
| `action.recallMessage` | `{ botSid, channelId, messageId }` | `{ ok: boolean }` |
| `action.editMessage` | `{ botSid, channelId, messageId, text }` | `{ ok: boolean }` |
| `action.getGroupInfo` | `{ botSid, groupId }` | `{ groupId, groupName, memberCount? }` |

---

## 6. 统一服务能力（Host → Core, Request）

供 LuckyLilliaBot 内其他插件通过 `ctx.sealdice` 服务直接调用：

| Method | Params | Result |
|---|---|---|
| `dice.status` | `{}` | `{ ready: boolean, coreVersion: string, uptimeSec: number, memoryAlloc: number, endpoints: Array<{ id, botSid, platform, userId, nickname, state, cmdExecutedNum }> }` |
| `dice.roll` | `{ expr: string, context?: { botSid?, groupId?, userId? } }` | `{ ok: boolean, result: string, detail: string, value?: number, error?: string }` |
| `dice.execute` | `{ botSid?: string, groupId?: string, userId: string, nickname?: string, message: string }` | `{ handled: boolean, replies: string[] }` |
