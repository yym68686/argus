# Argus (repo root) — Agent Notes

<INSTRUCTIONS>
## Skills
A skill is a set of local instructions to follow that is stored in a `SKILL.md` file. Below is the list of skills that can be used. Each entry includes a name, description, and file path so you can open the source for full instructions when using a specific skill.
### Available skills
- skill-creator: Guide for creating effective skills. Use when users want to create a new skill (or update an existing skill) that extends the agent's capabilities with specialized knowledge, workflows, or tool integrations.
- skill-installer: Install skills from a curated list or a GitHub repo path. Use when a user asks to list installable skills, install a curated skill, or install a skill from another repo (including private repos).
### How to use skills
- Discovery: The list above is the skills available in this session (name + description + file path). Skill bodies live on disk at the listed paths.
- Trigger rules: If the user names a skill (with `$SkillName` or plain text) OR the task clearly matches a skill's description shown above, you must use that skill for that turn. Multiple mentions mean use them all. Do not carry skills across turns unless re-mentioned.
- Missing/blocked: If a named skill isn't in the list or the path can't be read, say so briefly and continue with the best fallback.
- How to use a skill (progressive disclosure):
  1) After deciding to use a skill, open its `SKILL.md`. Read only enough to follow the workflow.
  2) If `SKILL.md` points to extra folders such as `references/`, load only the specific files needed for the request; don't bulk-load everything.
  3) If `scripts/` exist, prefer running or patching them instead of retyping large code blocks.
  4) If `assets/` or templates exist, reuse them instead of recreating from scratch.
- Coordination and sequencing:
  - If multiple skills apply, choose the minimal set that covers the request and state the order you'll use them.
  - Announce which skill(s) you're using and why (one short line). If you skip an obvious skill, say why.
- Context hygiene:
  - Keep context small: summarize long sections instead of pasting them; only load extra files when needed.
  - Avoid deep reference-chasing: prefer opening only files directly linked from `SKILL.md` unless you're blocked.
  - When variants exist (frameworks, providers, domains), pick only the relevant reference file(s) and note that choice.
- Safety and fallback: If a skill can't be applied cleanly (missing files, unclear instructions), state the issue, pick the next-best approach, and continue.
</INSTRUCTIONS>

## 项目目标

Argus 通过 Fugue 托管 Codex。每个 Session 对应一个 Pod 和一个持久化工作区，支持多个 Codex Thread。

- `Dockerfile` 构建 Codex app-server 和 TCP JSONL 桥接器，端口为 `7777`。
- `apps/api/` 提供鉴权、Session 管理、模型代理和 WebSocket 转发。通过 Fugue 供应 Pod，断开连接后保留工作区。
- `apps/web/` 提供 Next.js 工作台。客户端使用 Codex 原生协议，消息由用户发起。
- `docker-compose.yml` 用于本地调试网关和工作台。工作区供应仍走隔离的 Fugue 开发项目。
- `REMOTE_CLIENT_GUIDE.md` 记录外部客户端接入协议。

## 文档职责（避免重复）

- `REMOTE_CLIENT_GUIDE.md` 的职责是：让“另一个 Agent / 同伴”拿到后，能以**最快速度**把当前暴露的外部服务（HTTP/WSS + JSON-RPC/JSONL 语义）适配到任意客户端（Web/Node/Python/移动端等）。
  - 尽量包含：端点、认证方式、最小握手/消息流程、断线重连/恢复 thread 的方式、常见错误速查。
  - 尽量避免：服务端部署细节、Docker 构建细节、与客户端适配无关的长篇背景。
- `README.md` 的职责是：说明如何**构建/运行/调试服务端**（网关与镜像），并指向 `REMOTE_CLIENT_GUIDE.md`（不要重复客户端接入说明）。

## 关键约定 / 易踩坑

- 环境变量文件分工必须区分清楚：
  - `.env.fugue`：仅用于 Fugue 远程部署的 Argus 网关/项目环境变量来源。
  - `.env`：仅用于本地 Docker / `docker compose` 版 Argus。
  - 排查或修复 Fugue 线上配置时，默认以 `.env.fugue` 为准，不要把 `.env` 里的本地部署变量写回 Fugue 线上 app。
- runtime 容器内默认以 `root` 用户运行（UID `0`）
  - 挂载目录通常不会再遇到 “UID `1000` 不可写” 的问题，但会产生 root-owned 文件；如果你希望宿主机的非 root 用户可直接读写，建议改成宿主机同 UID/GID 或显式调整权限。
- Fugue 源码部署使用 `--service-env-file gateway=.env.fugue`。共享模板 `.env.fugue.example` 只保留注释，Session Pod 只接收自身的模型代理令牌。

## Argus Web 前端开发

- 优先复用现有组件。第三方源码保留许可证和来源记录，接入方式见 `apps/web/COMPONENTS.md`。
- 保留数据表格和 Markdown 表格的原生语义。宽表在自身容器内滚动，关闭弹窗后焦点回到触发操作的控件。
- 修改页面或组件后，在 `apps/web` 运行 `npm run check:ui`、`npm run lint`、`npm run typecheck`、`npm run build` 和 `npm run test:e2e`。检查深浅主题、键盘导航和窄屏布局。
