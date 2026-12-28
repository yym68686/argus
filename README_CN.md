# Argus

Argus 是一个托管持久化 Codex 工作区的轻量网关。

用户创建一个 Session 后，Fugue 为它提供一个独立 Pod 和持久化工作区。Argus 只负责鉴权、Session 归属、WebSocket 转发和模型代理。Codex 负责 Thread、历史、文件、Shell 和工具调用。Fugue 负责 Pod 生命周期、CPU、内存、容量、迁移和网络隔离。

Argus 不再运行 Agent 调度器，不包含 heartbeat、cron、system event、记忆同步、人格注入、MCP 服务、Node Host、内置 SSH 服务或 Docker runtime 调度器。

## 架构

```text
客户端 -> Argus Gateway -> Fugue -> Session Pod
                                      |- Codex app-server
                                      |- 必要开发工具
                                      `- 持久化 /workspace
```

网关通过 `/ws` 转发 Codex JSON-RPC。第一次连接不带 `session` 参数时创建 Session。之后使用 `?session=<id>` 重新连接同一工作区。没有客户端请求时，Argus 不会主动发起 turn。

## 控制台与 Telegram

登录后可从工作台前往概览、我的会话和 API 密钥。自定义模型渠道使用公网 HTTPS 地址。管理员菜单提供用户、全部会话、总览和设置。网关对管理接口单独鉴权。

管理员的「全部会话」显示 Fugue 采集的工作区磁盘已用量、CPU 和内存。「用户」按所有者合计。「总览」显示全平台会话数及资源合计，包含无所有者会话。用户和时间筛选只影响下方的用量记录。点「刷新」更新数据。「—」表示暂无采样，括号中的 2/3 表示 3 个会话里仅 2 个有采样并计入合计。

管理员可在「设置 → 模型设置」从自己的工作区导入模型或手动添加模型 ID，调整顺序并选择全局默认模型，保存后生效。Telegram 优先展示已排序且当前渠道可用的模型，其他模型保持原顺序。取消置顶不会禁用模型。全局默认适用于 Telegram 和网页工作台的新对话，用户手动选择优先。默认模型不可用时沿用工作区默认值，已有网页对话和 SSH 配置不变。

在概览页生成十分钟内有效的一次性绑定指令，私聊发送给机器人。原有绑定继续有效。首次私聊时，在确认归属和运行状态后续接旧版私聊选中的工作区及主对话，已有新选择优先。点击 Telegram 左下角的菜单入口，或点已有菜单的「刷新」。直接点击工作区名称切换，✓ 标记当前工作区。切回时续接原对话。点「新对话」并确认，下条消息会在当前工作区开启新对话。旧命令仍可使用。创建工作区和处理交互式授权请使用 Web 工作台。概览页也可解除绑定。

在会话菜单点「切换模型」或「思考级别」，选择当前工作区的 Codex 选项。设置从下一条消息生效，续聊和新对话都适用。切换服务商后会重新核对目录。在模型菜单点「刷新」会在工作区空闲时重新连接 Codex 并返回模型首页。已连接的客户端、正在进行的任务和待审批请求会阻止刷新。普通翻页不会重新连接。「恢复默认」依次使用可用的全局默认模型、工作区配置或目录默认值。Bot 不改写工作区配置文件。

私聊可以发文字、图片或文件，在附件说明里写问题。多选后成组发送，Bot 会把同组内间隔小于 1.2 秒的附件合并为一次请求。每组最多 10 个，单个不超过 10 MiB，合计不超过 40 MiB。附件保存在当前工作区独立的 `/workspace/telegram-<id>/` 目录下，JPEG、PNG 和 WebP 也会作为图片交给模型。点 Telegram 命令菜单里的「停止当前回复」或发送 `/cancel` 可停止当前私聊任务，包括持续模式。停止不会撤销已经完成的操作。

支持持续模式的模型会在思考级别中显示「∞ 持续模式」。长任务可能消耗更多用量，选择其他级别即可从下一轮关闭。Bot 对已启动的持续模式任务最多等待 24 小时 15 分钟，机器人重启或连接中断仍可能影响回复送达。

管理员可在「用户 → 管理 → API 设置」中为单个用户创建、编辑、切换或删除自定义渠道。密钥仅显示掩码，留空保留原值。已配置密钥的渠道更换基础地址时需重新输入密钥。共享网关的地址和密钥在管理员设置中维护，0-0 由用户本人授权。

## 模型目录

通过托管 SSH 或网关启动 Codex 时，运行时用 Session 令牌向网关发送 `HEAD /openai/v1/models`，确认当前渠道是否支持模型目录。接入受支持的 0-0 渠道后，Codex 通过网关获取原生模型目录。切换渠道或更换密钥会改变目录地址，让 Codex 区分缓存。其他渠道使用内置模型列表。保留用户自定义的供应商、目录和显式关闭模型发现的设置。

切换渠道后，重新打开远程 Codex，或在 Session 空闲后重新连接工作台以刷新列表。进行中的任务和待审批请求会保持连接。每次模型请求仍按当前渠道鉴权。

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

启用 `telegram-bot` 时，将同一个 `ARGUS_TOKEN` 私下绑定到网关和 Bot，在网关配置 `TELEGRAM_BOT_TOKEN`。数据库中可读取的原有 Bot 令牌优先。单独给 Bot 绑定所需变量，避免传入模型和 Fugue 凭据。Bot 使用内网网关，通过 Telegram 长轮询主动收取消息，无需公网回调。升级时只解除与旧版 `FUGUE_APP_URL` 下的 `/telegram/webhook` 或显式配置的 `TELEGRAM_WEBHOOK_URL` 完全匹配的回调。切换时保留待投递更新。超过 30 分钟的旧消息不再执行，避免误触发任务。网关和 Bot 各使用一个副本，先升级网关。一次性连接票据在网关内存中保留 45 秒。无需 TG 时只部署核心服务。

在 `apps/telegram-bot` 执行 `npm ci && npm test`。运行 `tests/codex_smoke.py` 时设置 `ARGUS_TEST_TELEGRAM=1` 可在本地使用模拟模型和真实 Codex 进程验证持续模式、切换思考级别和恢复默认模型，无需向 Telegram 发消息。

## 通过托管 SSH 连接 Codex

对于已在 Fugue 开通托管 SSH 的 Session，在 Codex 桌面端选择对应的 SSH 主机即可。运行时将登录主目录设为 `/workspace`，在首次 WebSocket 连接前准备好模型配置。SSH 与网关共用 `/workspace/.codex` 中的配置和历史。Pod 只监听内网网关端口 7777，升级镜像不会自动开通 SSH 权限。

## 存量升级

沿用原数据库、状态目录、令牌和加密密钥。网关原地读取账号、Session、工作区和模型绑定。旧自动化数据不再执行。网关保留缺少映射的应用，仅继续处理已有明确删除请求且已绑定应用 ID 的任务。升级镜像来源后，新创建的 Pod 使用新镜像。存量 Pod、旧接入服务及原有项目级环境绑定需要单独核对。

新运行时保留 `/workspace/.codex` 和用户文件。只有与已知 Argus 模板逐字节一致的工作区根目录 `AGENTS.md` 会在原卷改存为 `.argus-legacy-instructions-<sha256>.md`。仅移除可精确识别的旧 Argus MCP 配置，保留用户改写的指令和自定义工具。历史对话仍包含旧上下文，可新建 Thread 从空白上下文开始。

先发布网关，再更新存量 Session 镜像以启用自动发现。新运行时无需 `ARGUS_CODEX_MODEL_CATALOG`。对于暂时无法重启的 0.174.0 工作区，可在新版仓库根目录执行 `ssh HOST 'python3 - /workspace/.codex --catalog-only' < scripts/seed_codex_config.py`，将 HOST 换成该 Session 的托管 SSH 别名。该操作仅刷新受管模型目录，重新打开 Codex 即可读取。升级镜像前，切换渠道或更换密钥后需重新执行。

## 删除会话

控制台用会话 ID 和已确认的容器 ID 提交删除。网关核对已保存的绑定，将请求持久化后返回 202，拒绝新的会话连接和模型调用。控制台将其从可用列表移到“正在删除容器”。旧会话缺少可靠绑定时，网关会先通过 Fugue 查明唯一的应用。

后台任务断开 Argus 客户端，重新核对应用身份，直接请求 Fugue 删除应用。删除过程不会启动已停用的容器，也不会读取或复制工作区文件。应用删除完成后才移除会话记录。失败时保留原绑定供显式重试，网关重启会继续未完成的请求。Fugue 按自己的策略保留或回收底层卷。

日志中的 `session_delete_accept` 记录受理耗时，`session_delete` 记录从后台任务开始到确认应用删除的耗时。

## 本地调试和检查

仅在本地将 `.env.example` 复制为 `.env`。运行 `docker compose up --build`，工作台和网关分别监听 localhost 的 3000、8080 端口。Compose 使用单独的开发卷。真实创建 Pod 需要独立的 Fugue 开发项目、可用的运行时镜像及网关与 Pod 间的内网连通性。

使用 Python 3.12 及以上版本和 Node 22。单元测试使用临时状态。可选的 `tests.codex_smoke` 需要 PATH 中有 Codex CLI 0.180.0。它在本机运行真实网关、TCP 桥接器和 Codex，通过模拟 Fugue 和流式模型验证对话恢复、目录发现、密钥轮换和内置列表回退。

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
