# Argus workbench

The root redirects to `/workbench`. [Console navigation](src/lib/pages.ts) groups the dashboard, personal sessions and keys separately from admin-only users, sessions, usage and settings. [AdminGate](src/components/admin-gate.tsx) prevents unauthorized pages from mounting. The gateway enforces access on every admin endpoint. The account menu, language switch and theme control remain available on narrow screens.

- [Access](src/components/admin-gate.tsx) handles sign-in, registration, expired credentials and sign-out.
- [Workbench](src/app/workbench/page.tsx) owns per-Session WebSockets, Codex RPCs, approval prompts and per-Thread state.
- [History and composer](src/app/workbench/workbench-view.tsx) display Sessions and Threads, including the mobile history drawer.
- [Deletion](src/components/argus-ui/use-session-deletion.ts) confirms the bound application identity and polls only GET after a DELETE.
- [Translations](src/lib/zh-CN.json) include Chinese strings. Keep the [Magic UI license](src/components/magicui/LICENSE.md) with the components.

Run `npm run check:ui`, `npm run typecheck`, `npm run lint`, `npm run build` and `npm run test:e2e` after changing the workbench. The tests use a local export and a protocol fixture.
