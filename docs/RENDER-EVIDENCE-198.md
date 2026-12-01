# #198 实测记录：沉浸模式（隐藏 Studio 宿主标题栏）

## 做法与兼容边界

Studio 没有布局 API。插件 iframe 是同源、无 sandbox 的独立文档（`docs/STUDIO_CTX.md`），所以前端经 `window.parent.document`
往宿主页写一个 `<style id="ekko-todo-immersive-style">`，并给宿主 `<html>` 加类 `ekko-todo-immersive`。宿主 DOM 不是兼容承诺，实现按 fail-safe 写（`src/client/immersive-chrome.js`）：

- 找不到标题栏（跨源、没有 `.plugin-workspace`、两种位置都没有标题栏）时一个字节都不写，返回 false，开关显示「未生效」。
- 写入后再查标题栏是否真的不可见，没生效就撤回并返回 false。
- 关闭开关、组件卸载、iframe 的 `pagehide`、iframe 被移出宿主页时都调用 `restoreImmersive`，宿主页不留类和 style。
- 开关存 `localStorage['ekko-todo:immersive']`（`'1'` 开 / `'0'` 关，缺省为开），与侧栏折叠状态同一种存法，不走 RPC，不改契约。
- 地址带 `chrome=1`（hash 查询串也算）时强制显示标题栏，开关显示「已开启但被 chrome=1 保持显示」。

实测宿主有两种布局，规则都只针对插件页标题栏：

| 布局 | 标题栏位置 | 隐藏后 |
| --- | --- | --- |
| 手机 / 窄屏 | `.plugin-workspace > .page-header`（64px） | iframe 顶到视口顶部 |
| 桌面 navigation-rail | 被传送到 `.studio-page-header > .workspace-header`（绝对定位，40px），`.app-box` 用 `padding-top: 40px` 预留 | 同时去掉该预留（类 `ekko-todo-immersive--reclaim`），并让空出的那一行不拦点击；只有那一行里没有别的可见元素（窗口标题栏、侧栏开关）时才这么做 |

Studio 左侧导航栏、手机上 Studio 自己的导航按钮（`.hamburger-btn`，fixed，左上角）都不隐藏。手机上标题栏里没有导航按钮，
按钮本来就在标题栏外，所以选的是「整条隐藏」方案；插件手机顶栏在沉浸模式下按该按钮实测位置让出左边距（`--ot-host-nav-inset`）和安全区顶距（`--ot-host-safe-top`）。

## 环境

- 宿主：本机 Hermes Web UI `http://127.0.0.1:8648`，Profile `default`，真实数据。
- 浏览器：Chrome for Testing headless（Playwright）。1440×900（DPR 1）与 390×844（DPR 2，touch/mobile）。
- 「改前」= Studio 当前提供的客户端（main）；「改后」= 用路由把 `/api/studio/plugins/ekko-todo/client` 的 source 换成本分支 `dist/client.mjs`。
- 只读：除读取类 RPC 外全部拦截；两次运行被拦截的调用都是 0 个，控制台错误 0 条。

## 结果

| 项 | 1440×900 | 390×844 |
| --- | --- | --- |
| 改前 iframe（top / height） | 40 / 855 | 64 / 780 |
| 改后首访（默认开启） | 0 / 895（+40px） | 0 / 844（+64px） |
| 改后面包屑、「管理插件」可见 | 否 / 否 | 否 / 否 |
| 横向溢出（宿主页 / 插件文档） | 0 / 0 | 0 / 0 |
| 宿主导航 | 左侧导航栏照常 | 点 Studio 导航按钮打开 `studio-mobile-drawer`（64×844 导航栏） |
| 插件顶栏左按钮与宿主导航按钮 | — | 插件按钮 x=56，宿主按钮 x=12–48，不重叠 |
| 点开关关闭 | 标题栏立即回来，iframe 回到 40 / 855 | 回到 64 / 780 |
| 刷新后 | 仍为关（`'0'`） | 仍为关 |
| 删掉宿主标题栏（模拟结构不匹配） | 开关 `missing`，琥珀色描边，title「未生效，宿主页面结构不匹配，未隐藏」；宿主无类无 style | 同左 |
| 切到 `#/studio/plugins` | 「Plugins / Refresh」标题栏正常（40px）；html/body 无沉浸类，无 style | 同左（64px） |
| `?chrome=1` | 标题栏显示，开关 `forced` | 同左 |

桌面只多出 40px：rail 布局下整条标题栏就是 40px（`--studio-header-height`），能拿回的就这么多。手机多出 64px。

## 截图与脚本（不入仓，存 `~/.hermes/workspace/ekko-todo-evidence/198/`）

`1440-1-before.png`、`1440-2-after-on.png`、`1440-4-switched-off.png`、`1440-5-mismatch-unapplied.png`、`1440-6-plugin-center.png`、
`390-1-before.png`、`390-2-after-on.png`、`390-3-host-drawer-open.png`、`390-4-switched-off.png`、`390-5-mismatch-unapplied.png`、`390-6-plugin-center.png`、
`measure-1440.json`、`measure-390.json`、`live198.py`、`client-after.mjs`（与提交的 `dist/client.mjs` 逐字节一致）。
