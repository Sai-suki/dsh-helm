# dsh-helm（掌舵）

掌舵（Helm）是面向 DeepSeek Harness（DSH）的开源远程控制插件：把运行 DSH 的电脑接入**你自己的** relay 服务，再用 iPhone App 配对，随时随地查看会话、下发任务。

- 开源协议：MIT（见 `LICENSE`）。
- 插件形式：DSH 插件（dshmarket 可搜索关键词：`dsh`、`dsh-plugin`、`deepseek-harness`、`remote`、`ios`）。
- 公开仓库：<https://github.com/Sai-suki/dsh-helm>。

插件本身不内置任何第三方服务器地址、不上报遥测。npm 发布状态以 npm registry 与 dshmarket 实际搜索结果为准。

## 安装

在已安装 DSH 的电脑上：

```bash
# 发布后：在支持 dshmarket 的 DSH 中搜索 “dsh-helm”
# 或按所用 DSH 版本的插件加载方式加载本地 tarball
```

安装后插件包内含自包含的 `host.js`（已内联 agent 逻辑）与 `cordis.patch.yml`，DSH 加载时会按 patch 插入 `dsh-helm-daemon`。

## 配置自托管 relay

插件默认不写死任何服务器地址或密钥。请先自行部署 relay（见主仓库 `deploy/` 与 `docs/DEPLOYMENT.md`），然后在插件配置中填写：

| 配置项 | 说明 | 默认值 |
| --- | --- | --- |
| `relayUrl` | 你自己部署的 relay 地址，例如 `https://relay.example.com` | 空字符串 |
| `enrollToken` | 首次登记电脑用的令牌，由 `scripts/gen-enroll-token.sh` 或 relay 运维生成 | 空字符串 |
| `computerName` | 电脑显示名，留空则使用主机名 | 空字符串 |
| `credentialsPath` | 本机凭据保存路径（权限 0600），留空则用 DSH 默认数据目录 | 空字符串 |
| `autoStart` | DSH 启动时是否自动连接 relay | `false` |

配置示例（`cordis.patch.yml` 或 DSH 配置中覆盖 `dsh-helm-daemon.config`）：

```yaml
insert:
  - id: dsh-helm-daemon
    name: dsh-helm
    config:
      relayUrl: "https://relay.example.com"
      enrollToken: "<由你的 relay 生成>"
      computerName: "我的 Mac"
      credentialsPath: ""
      autoStart: true
```

缺少 `relayUrl` 或登记令牌时插件不会崩溃，而是通过状态工具给出清晰的配置指引。

## 生成配对码与 App 配对

1. 启动 DSH 并加载本插件。
2. 在 DSH 中调用工具 `helm_pair`，得到 5 分钟有效的配对码与配对地址（不包含长期密钥）。
3. 打开 iPhone App（后续提供），输入该配对码即可完成配对。
4. 调用 `helm_status` 可查看连接状态、电脑名与驱动能力（不会打印令牌或本机路径细节）。

## 当前支持的操作与边界

- 已实测能力：`sessions.read`、`workspaces.read`、`workspaces.create`、`message.send`、`session.create`、`session.rename`、`run.cancel`、`questions.answer`（结构化回答，见 `docs/QUESTIONS_ANSWER_RECEIPT.md`）。
- 明确不支持：`session.delete`（真实 `dsh` CLI 没有删除/归档命令，见 `docs/DELETE_SESSION_GAP.md`）、`session.create.title`（`dsh send --workspace` 不支持设置标题）。
- 插件通过 hello 的 `unsupportedCapabilities` 声明这些限制，relay 会从 `/api/me` 的 `capabilities` 中剔除它们，手机端据此隐藏对应操作。

## 隐私与安全边界

- 所有流量只经过你自己配置的自托管 relay，不经过掌舵作者的任何服务器。
- 插件只通过公开的 DSH CLI 与工具接口工作，不读取 Harness 私有数据库，也不依赖 `dsh-im-bridge`。
- 凭据保存在本机且权限为 0600；配对码一次性、短时有效。
- 配置文件中不要把 `enrollToken` 等秘密提交到公开仓库。

## 开发与打包

插件源码位于 `apps/agent/src/plugin-entry.ts`，由仓库构建脚本打包为自包含的 `plugins/dsh-helm/host.js`：

```bash
pnpm run plugin:build   # 构建 apps/agent 并生成自包含 host.js（仅 ws/zod 为外部依赖）
pnpm run plugin:verify  # 构建 + npm pack 到临时目录 + 解包导入校验，可重复执行
pnpm run plugin:pack    # 额外把 tarball 输出到 artifacts/（本地打包，不发布）
```

`pnpm run plugin:verify` 会校验：包元数据（`license`、`keywords`、`repository`、`files`、`dsh`）完整；tarball 只包含 `host.js`、`cordis.patch.yml`、`icon.svg`、`README.md`、`LICENSE`、`package.json`；解包后的 `host.js` 可独立导入并导出 `name`、`apply(ctx, config)` 与 `helm_pair` / `helm_status` 工具，且每个工具都提供 `parameters` 与 `output: { schema, render(args, value) }`。仓库当前没有完整的设置页客户端，因此不包含 `client.js`。
