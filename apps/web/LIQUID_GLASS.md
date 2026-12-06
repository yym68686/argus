# Liquid Glass migration

- Official React source: [Liquid Glass UI at 240f035](https://github.com/bilalgursen/liquid-glass/tree/240f035e2157ef829b8855ea11abe10dda4d57c6/src/components/liquid-glass), copied verbatim into `src/components/liquid-glass` with its MIT license. Update the official files and their UI SDK dependencies together; do not edit the renderer in this repository.
- `src/components/argus-ui` adapts props and business semantics. The shared shell follows the [official screen layout](https://liquidglass.onemorethink.dev/docs/layout): plain panels, consistent spacing, and glass controls. The app has no separate theme stylesheet.
- Native exceptions: table semantics and Markdown; real router links (GlassButton uses the documented `asChild` pattern for navigation controls); persistent inline errors, loading placeholders and long status text; native multiline editing for chat and Nodes. The only custom surfaces are tables, chat messages and multiline fields, in `editor-surfaces.css`. They reuse the kit's CSS fallback palette and focus color, with no local glass renderer or per-message optical layer.

| Surface | Official interaction components |
| --- | --- |
| Sign-in and shell | Tabs, Input, Button, Dialog for mobile navigation, one Toaster |
| Dashboard and Devices | Button, ButtonGroup, Input, Card for independent KPIs |
| API Keys and Agents | Button, Input, Dialog, entity selection with Button |
| My Sessions and All Sessions | Button, Dialog, sharing Popover with Input and Button |
| Users, Usage, Settings | Input, Select, Button, Dialog, Accordion |
| Nodes | Button, Select, Input, Checkbox |
| Workbench | Tabs, Input, Select, Button, DropdownMenu, Dialog, Accordion |

Verify from `apps/web` with `npm ci`, `npm run check:ui`, `npm run lint`, `npm run typecheck`, `npm run build`, and `npm run test:e2e` after installing the Playwright browsers. Browser tests use only local mocked accounts, HTTP and WebSocket responses.
