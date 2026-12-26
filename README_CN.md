# Argus

Argus 是一个托管持久化 Codex 工作区的轻量网关。

用户创建一个 Session 后，Fugue 为它提供一个独立 Pod 和持久化工作区。Argus 只负责鉴权、Session 归属、WebSocket 转发和模型代理。Codex 负责 Thread、历史、文件、Shell 和工具调用。Fugue 负责 Pod 生命周期、CPU、内存、容量、迁移和网络隔离。

Argus 不再运行 Agent 调度器，不包含 heartbeat、cron、system event、记忆同步、人格注入、MCP 服务、Telegram、Node Host、内置 SSH 服务或 Docker runtime 调度器。

## 架构

```text
客户端 -> Argus Gateway -> Fugue -> Session Pod
                                      |- Codex app-server
                                      |- 必要开发工具
                                      `- 持久化 /workspace
```

网关通过 `/ws` 转发 Codex JSON-RPC。第一次连接不带 `session` 参数时创建 Session。之后使用 `?session=<id>` 重新连接同一工作区。没有客户端请求时，Argus 不会主动发起 turn。

## Fugue 部署

[fugue.yaml](./fugue.yaml) 定义网关、PostgreSQL、运行时镜像来源和 Web 工作台。新部署时将仅含注释的 [.env.fugue.example](./.env.fugue.example) 复制为私有的 `.env.fugue`。Fugue 源码导入时传入 `--service-env-file gateway=.env.fugue`，只为网关设置私有变量。清单引用空示例，避免 CLI 自动把本地 Docker 的 `.env` 应用到全部服务。7777 端口仅限内网使用。

网关需要以下部署变量。

- `ARGUS_FUGUE_BASE_URL`
- `ARGUS_FUGUE_TOKEN`
- `ARGUS_FUGUE_PROJECT_ID`
- `ARGUS_FUGUE_GATEWAY_COMPOSE_SERVICE=gateway`
- `ARGUS_FUGUE_RUNTIME_COMPOSE_SERVICE=runtime`
- `ARGUS_FUGUE_HOME_PATH=/data/argus`

`ARGUS_OPENAI_TOKEN` 或 `ARGUS_TOKEN` 用于派生 Session 级模型代理令牌，真实模型密钥只绑定到网关。对外开放共享模型前，建议设置邀请码或关闭注册。

## 通过托管 SSH 连接 Codex

对于已在 Fugue 开通托管 SSH 的 Session，在 Codex 桌面端选择对应的 SSH 主机即可。运行时将登录主目录设为 `/workspace`，在首次 WebSocket 连接前准备好模型配置。SSH 与网关共用 `/workspace/.codex` 中的配置和历史。Pod 只监听内网网关端口 7777，升级镜像不会自动开通 SSH 权限。

## 存量升级

沿用原数据库、状态目录、令牌和加密密钥。网关原地读取账号、Session、工作区和模型绑定。旧自动化数据不再执行。网关保留缺少映射的应用，仅继续处理已有明确删除请求且已绑定应用 ID 的任务。升级镜像来源后，新创建的 Pod 使用新镜像。存量 Pod、旧接入服务及原有项目级环境绑定需要单独核对。

新运行时保留 `/workspace/.codex` 和用户文件。只有与已知 Argus 模板逐字节一致的工作区根目录 `AGENTS.md` 会在原卷改存为 `.argus-legacy-instructions-<sha256>.md`。仅移除可精确识别的旧 Argus MCP 配置，保留用户改写的指令和自定义工具。历史对话仍包含旧上下文，可新建 Thread 从空白上下文开始。

## 本地调试和检查

仅在本地将 `.env.example` 复制为 `.env`。运行 `docker compose up --build`，工作台和网关分别监听 localhost 的 3000、8080 端口。Compose 使用单独的开发卷。真实创建 Pod 需要独立的 Fugue 开发项目、可用的运行时镜像及网关与 Pod 间的内网连通性。

使用 Python 3.12 及以上版本和 Node 22。单元测试使用临时状态。可选的 `tests.codex_smoke` 需要 PATH 中有 Codex CLI 0.174.0，它在本机运行真实网关、TCP 桥接器和 Codex，使用模拟 Fugue 和流式模型，并在重启后验证对话恢复。

```bash
python3 -m pip install -r tests/requirements.txt
python3 -m unittest discover -s tests
python3 -m tests.codex_smoke
cd apps/web
npm ci
npx playwright install chromium firefox webkit
npm run check:ui
npm run typecheck
npm run lint
npm run build
npm run test:e2e
```

## 客户端协议

最小 HTTP 和 WebSocket 合约见 [REMOTE_CLIENT_GUIDE.md](./REMOTE_CLIENT_GUIDE.md)。

## Fugue Sandbox

从 App 或 Compose 运行时模板创建会话时，网关使用稳定的会话键调用 POST /v1/sandboxes。网关需要本项目的 app.read、app.write、app.deploy 以及原有的文件和删除权限。新工作区只声明容量和挂载目录。Fugue 按项目默认运行时和存储策略分配独立卷。可用 ARGUS_FUGUE_RUNTIME_ID 显式选择运行时。旧的存储类、模式和共享子目录变量已停用。返回的工作区 ID 与底层 App ID 相同，重连时使用已绑定的 ID。断线保留工作区。已有 App 会话和显式配置的静态镜像仍受支持。Sandbox 创建失败时不会另起导入或重建模板。
