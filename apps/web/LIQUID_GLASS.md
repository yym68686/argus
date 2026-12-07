# Liquid Glass migration

- Official React source: [Liquid Glass UI at 240f035](https://github.com/bilalgursen/liquid-glass/tree/240f035e2157ef829b8855ea11abe10dda4d57c6/src/components/liquid-glass), copied verbatim into `src/components/liquid-glass` with its MIT license. Update the official files and their UI SDK dependencies together; do not edit the renderer in this repository.
- `src/components/argus-ui` adapts props and business semantics. Argus uses a single vertical column at every width, with headings and dividers between sections. The official screen guidance covers the interaction components and their spacing. [Building a screen](https://liquidglass.onemorethink.dev/docs/layout)
- Native HTML provides labeled records, Markdown, inline errors, loading placeholders and multiline editing. Markdown tables keep their headers and present each row vertically. Chat messages and multiline fields use the flat styles in `editor-surfaces.css`.

| Surface | Official interaction components |
| --- | --- |
| Sign-in and shell | Select, Input, Button, Dialog for navigation, one Toaster |
| Dashboard and Devices | Button, Input |
| API Keys and Agents | Button, Input, Dialog, entity selection with Button |
| My Sessions and All Sessions | Button, Dialog, sharing Popover with Input and Button |
| Users, Usage, Settings | Input, Select, Button, Dialog |
| Nodes | Button, Select, Input, Checkbox |
| Workbench | Input, Select, Button, DropdownMenu, Dialog |

Verify from `apps/web` with `npm ci`, `npm run check:ui`, `npm run lint`, `npm run typecheck`, `npm run build`, and `npm run test:e2e` after installing the Playwright browsers. Browser tests use only local mocked accounts, HTTP and WebSocket responses.
