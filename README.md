# dsh-helm（掌舵）

掌舵是 DeepSeek Harness（DSH）的开源远程控制插件与自托管接入层。它把指定电脑上的真实 DSH 会话安全接到由你控制的 relay，让上的掌舵 App 可以查看任务、追加指令、停止运行并回答公开 CLI 支持的问题。

本仓库只包含 DSH 插件、电脑端接入程序、共享协议、自托管 relay 和测试；不包含商业 iOS App 源码。

## 界面预览

| 首页与电脑状态 | 剧场角色卡/剧情卡 | 真机深色模式 |
| --- | --- | --- |
| ![首页](docs/screenshots/ios-home.png) | ![剧场](docs/screenshots/ios-theatre.png) | ![真机深色模式](docs/screenshots/ios-device-dark.png) |

## 能力

- 真实 DSH CLI 驱动：读取工作区与会话、创建与发送、followup/steer、取消运行。
- 通过 `dsh new-workspace` 在电脑上创建目录并登记新工作区。
- 已验证的结构化问题回答：单选、多选、文本与跳过。
- 一次性配对码与短期票据；原生 access token 和单次轮换 refresh token。
- 配对、兑换、刷新等敏感接口具有界限流。
- 命令结果持久化、幂等重试、断线 uncertain 状态，不伪造电脑确认。
- 明确隐藏未获得公开 CLI 回执的能力，例如会话删除与会话自定义标题。
- 插件包自包含 `host.js`，发布包只依赖 `ws` 与 `zod`。

## 安装插件（发布到 npm 后）

插件包名：`dsh-helm`

发布后可在 DSH 插件市场搜索 `dsh-helm` 或关键词 `deepseek-harness remote`。本地开发包可用：

当前 `v0.2.0` 已通过 GitHub Release 提供可下载包与校验和：

- [dsh-helm-0.2.0.tgz](https://github.com/Sai-suki/dsh-helm/releases/download/v0.2.0/dsh-helm-0.2.0.tgz)
- [SHA-256 校验和](https://github.com/Sai-suki/dsh-helm/releases/download/v0.2.0/dsh-helm-0.2.0.tgz.sha256)

`v0.2.0` 的 SHA-256：`f6f7bc2707be2e788fe5bf7e6d7600f85e7524ae3502fa05cceb6e0643868874`。

GitHub Release 不等于 npm/dshmarket 已发布；后者仍需 npm 账号认证。

> npm registry 提示：无作用域的 `dsh-helm@0.0.1` 目前由其他维护者持有（`dushaobindoudou`），因此本项目不能直接覆盖该包。若要发布到 npm/dshmarket，需要先解决包名转移，或由项目维护者决定采用可验证归属的 scoped 包名。

```bash
npm run plugin:verify
pnpm run plugin:pack
```

生成的 `artifacts/dsh-helm-0.2.0.tgz` 可交给 DSH 插件加载器或 npm 发布流程。不要只执行 `npm install dsh-helm` 就假定 DSH 已经自动启用插件；是否自动登记取决于 DSH 版本的插件加载方式。

## 配置

先自行部署 relay，再配置 `relayUrl`、一次性 `enrollToken`、电脑名与可选凭据路径。详细字段见 [插件 README](./plugins/dsh-helm/README.md)。

无需服务器地址的本地构建与验证：

```bash
corepack enable
pnpm install
pnpm run typecheck
pnpm run build
pnpm run test
pnpm run plugin:verify
```

## 安全边界

- 不包含任何真实服务器地址、账号、密钥或用户会话。
- 只通过公开 DSH CLI 与正式插件接口工作。
- 不读取或修改 Harness 私有数据库。
- 不实现没有公开回执的会话删除操作。
- 自托管部署必须使用 HTTPS，并替换示例中的全部凭据。

## 协议与致谢

项目使用 MIT License。DSH 是 DeepSeek Harness 的缩写；本项目不是 DeepSeek 官方产品。
