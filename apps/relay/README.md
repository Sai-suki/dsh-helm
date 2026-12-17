# @helm/relay

掌舵中继服务：Fastify HTTP 接口、SQLite 持久化与身份/配对。

## 命令

```bash
pnpm --filter @helm/relay run typecheck
pnpm --filter @helm/relay run build
pnpm --filter @helm/relay run test
pnpm --filter @helm/relay run start
```

## 环境变量

见 `.env.example`。`ENROLL_TOKEN` 留空时登记接口返回 `ENROLL_DISABLED`；`PUBLIC_ORIGIN` 用于同源 Origin 校验与配对链接，生产下 Cookie 自动加 `Secure`。

## 接口

- `GET /healthz`
- `POST /api/agents/enroll`（`X-Enroll-Token`，只返回一次 `agentSecret`）
- `POST /api/agent/pairing-codes`（`Authorization: Bearer <agentSecret>`）
- `POST /api/pairing/redeem`（校验 Origin，设置 `helm_session` Cookie）
- `GET /api/me`（Cookie）
- `GET /api/devices`（Cookie）
- `DELETE /api/devices/:id`（Cookie + Origin + `X-CSRF-Token`）

## 安全约定

- 数据库只存 agentSecret、配对码、会话 token 与 CSRF token 的 SHA-256 哈希。
- Cookie 为 `HttpOnly; SameSite=Lax; Path=/`，生产追加 `Secure`。
- 所有响应默认 `Cache-Control: no-store`，错误经统一信封输出，不泄露秘密或堆栈。
- `createRelayApp` 暴露 `app.services` 与 `app.closeDatabase()`；后续 WS 与业务路由在 `app.ts` 的 `registerDeferredRoutes` 处注册。
