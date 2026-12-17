# @helm/shared

`docs/PROTOCOL.md` 的 TypeScript 类型与无框架运行时辅助。该包不依赖 Node 专有 API，可同时用于 web、relay 与 agent。

## 导出内容

- `src/types.ts`：领域对象、REST 输入/输出、错误信封、手机实时消息、relay ↔ agent RPC 与状态消息。
- `src/protocol.ts`：协议限制、运行/指令状态机、问题答案校验、会话事件顺序判定。
- `src/index.ts`：统一入口。

## 协议的保守扩展约定

以下细节协议未完全规定，类型采用向后兼容的保守选择：

- 错误信封中的 `details` 为 `Record<string, unknown>`；业务代码只向其中放入经过校验、可公开展示的数据。
- `Device` 在协议字段之外保留 `computerId`、`createdAt` 与可选 `lastSeenAt`，便于 `GET /api/devices` 返回可撤销的设备记录。
- `SessionSummary.lastActivity` 定义为简短文本；`SessionDetail.participants` 定义为可选 `{ id, name?, role? }[]`，后续需要更丰富结构时可追加字段。
- 会话事件 `SessionEvent` 仅要求字符串 `type`，其余载荷可扩展；服务端在接入具体事件时再收窄类型。
- RPC 的 `payload` 与 `result` 在共享包中暂为 `unknown`，由各 action 的处理器做运行时校验，避免共享层绑定 dsh CLI 细节。
- agent 版本协商采用 `hello` / `hello.ack`，携带 `protocolVersion`、能力列表与可读拒绝原因；握手完成前不得发送 RPC 或事件。
- `Command` 状态机中 `uncertain` 只能通过只读同步或幂等查询收敛到 `applied` / `rejected`；`queued` 可直接被拒绝或标记为不确定（投递前电脑离线/断线），但不能直接跳到 `applied`。
- 跳过问题必须使用 `{ questionId, skip: true }`，且不能同时携带选项或文本；提交时必须为每个当前待回答问题各提供一个答案对象。
- 消息、标题、设备名长度按 Unicode 码点计数，并拒绝空字符串或纯空白；问题文本答案同样受 12,000 字符限制。

## 脚本

```sh
pnpm --filter @helm/shared typecheck
pnpm --filter @helm/shared build
pnpm --filter @helm/shared test
```
