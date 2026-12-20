# Argus Web 组件

## 来源和许可

本项目从 [Magic UI](https://github.com/magicuidesign/magicui/tree/1a684cb05da6194f3658c143435fb223cfbcf20d) 选取组件源码并在本地维护。上游版本为 `1a684cb05da6194f3658c143435fb223cfbcf20d`，随源码保留 [MIT 许可](src/components/magicui/LICENSE.md)。

| 本地目录 | 上游目录 | 用途 |
| --- | --- | --- |
| [magicui](src/components/magicui) | [registry/magicui](https://github.com/magicuidesign/magicui/tree/1a684cb05da6194f3658c143435fb223cfbcf20d/apps/www/registry/magicui) | 动画、状态展示、图案、终端 |
| [ui](src/components/ui) | [components/ui](https://github.com/magicuidesign/magicui/tree/1a684cb05da6194f3658c143435fb223cfbcf20d/apps/www/components/ui) | Button、Input、Badge、Skeleton、Dialog、DropdownMenu、Popover、Tabs 和 Command |
| [argus-ui](src/components/argus-ui) | Argus 本地实现 | 业务控件、对话框焦点、剪贴板、会话目录、用量表和连接地址编辑 |

## 页面组合

- 登录和注册使用 BlurFade、ShimmerButton、OrbitingCircles 搭配项目自制的 [轨道背景](src/app/orbit.webp)。
- 导航使用 Command、Dialog、DropdownMenu 和 AnimatedThemeToggler。页面名称、访问范围与搜索入口共用 [页面清单](src/lib/pages.ts)。
- 概览、会话与用量统计使用 MagicCard、NumberTicker、AnimatedCircularProgressBar 和 StripedPattern。辅助技术读取最终数值，开启减少动态效果时直接显示最终数值。
- 设备配对使用 AnimatedBeam 与 GridPattern。智能体、密钥和工作台用 BorderBeam 标出进行中的操作或新签发的密钥。
- 空状态使用 Ripple，工作台和错误页还使用 GridPattern。节点输出通过 Terminal 展示，保留完整的可选择文本。
- 页面共用 [布局和导航](src/components/console-shell.tsx)、[状态和数据组件](src/components/console-primitives.tsx) 以及 [主题变量](src/app/globals.css)。登录布局单独放在 [access.css](src/app/access.css)。

## 页面交互

- 列表用 [DataTable、DirectoryTools 和 FilterMenu](src/components/argus-ui/directory.tsx) 展示搜索命中数、状态筛选与列排序。窄屏保留名称、关键结果和常用操作，名称按钮打开完整详情。用户页按视口中实际能放下的行数分页，先筛选、排序，再分页。
- [Status](src/components/argus-ui/status.tsx) 统一归并同义状态，保留文字。用量、会话和账号页的详细字段按需展示，[FormDialog](src/components/argus-ui/form-dialog.tsx) 在关闭后把焦点还给原入口。
- 控制台首次按浏览器语言选择中文或英文。用户的手动选择保存在 `argus-language`，可在不刷新页面的情况下切换。用 [useT](src/lib/i18n.ts) 和 [中文词典](src/lib/zh-CN.json) 翻译界面文字，动态值按 `{0}`、`{1}` 插入。保留用户输入、模型回复、命令与标识符的原文。
- 首次加载在内容对应位置放骨架，刷新时保留可用记录。将接口失败、查询无匹配、列表为空分别处理，未拿到的统计值显示为 `—`。

## 升级时检查

本地版本适配了组件导入路径、Radix 包、主题变量和响应式轨道半径。Command 的标题位于对话框内部，Badge 使用行内元素。Terminal 直接显示命令结果，避免逐字动画延迟复制。升级时按组件对照上游差异，保留这些行为和许可。

在 `apps/web` 下运行以下命令。端到端测试使用构建后的静态文件、模拟 HTTP 接口和模拟 WebSocket，不需要连接线上网关。

```sh
npm ci
npm run check:ui
npm run lint
npm run typecheck
npm run build
npx playwright install chromium firefox webkit
npm run test:e2e
```

`check:ui` 验证图标按钮的可访问名称、图片替代文字、静态翻译键、文案占位符和引入源码的版权声明。浏览器测试覆盖权限入口、键盘和触屏、焦点恢复、语言切换、主题、窄屏、加载与重试、列表筛选排序、会话和工作台请求顺序。静态路由变更还应在实际 Nginx 镜像上检查根路径、尾斜杠、404 和静态资源的响应。
