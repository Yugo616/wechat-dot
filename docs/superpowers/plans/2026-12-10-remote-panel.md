# 微信操作页实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 微信打开轻量操作页，操作自己已登录的专用 dot 页面，并修复异常关闭后的恢复弹窗。

**Architecture:** 复用现有浏览器连接组件按需提供截图与输入；Node 托管带临时令牌的手机页面，cloudflared 提供按需 HTTPS 通道。普通聊天与远程面板独立，远程控制暂时持有页面输入权。

**Tech Stack:** TypeScript、现有 Chrome 连接组件与 chrome.debugger、Node HTTP/crypto、现有 Tauri 窗口。

**Spec:** `docs/superpowers/specs/2026-12-10-remote-panel-design.md`

## Global Constraints

- 免费、本机运行、电脑在线；不增加 API Key、账号、用户手动安装插件或公开中转服务器配置。
- 不启动、修改或接管日常 Chrome；不复用个人浏览器资料。
- 原 ChatGPT 登录凭据留在本机；只传画面与用户动作。
- 组件地址、版本、校验值、时间和媒体限制集中配置，账号和标签页 ID 运行时获取。
- 安装包不再增加浏览器引擎；分别报告安装包与首次下载量。
- 保持已有账号、暂停选择、队列与暂存恢复语义；不用真实账号发测试消息。
- Quick Tunnel 先作为预览能力；云浏览器接管必须在真实网页版另行核对，不能以模拟页面替代。

## Review Focus

- 手机操作时自动发送或草稿清理抢占输入框：使用共同的页面控制权。
- 网页换账号、后台重连或暂停后旧链接仍有效：撤销令牌、控制租约和排队动作。
- 网络重试导致重复点击或提交：动作序号去重，不自动重放结果不明的输入。
- 根标签离开 ChatGPT 或子标签更换：固定根标签与 opener 子树，不选择任意现存标签。
- 生成中的卡片永远等不到通知或最终回复丢失：独立通知去重，不提前完成最终消息。

## Task 1: 专用浏览器远程控制与异常启动

**Files:** `src/remote/types.ts`、`src/extension/remote.ts`、`src/extension/background.ts`、`scripts/extension.mjs`、`src/dot/browser.ts`、`src/dot/extension-browser.ts`、`src/dot/client.ts`、`config/defaults.json`；测试 `tests/remote-browser.test.ts`、`tests/remote-browser.mjs`、`tests/native-browser.mjs`。

**Interfaces:** `RemoteFrame` 包含 JPEG base64、CSS viewport 宽高、当前标签及允许标签列表、文件选择状态。`RemoteInput` 只允许 click/drag/scroll/text/key/select-tab/back；内部 upload 接收后台生成的文件路径。`DotBrowser.remote(operation, args)`；`DotClient.beginRemote()`、`endRemote()`、`remoteFrame()`、`remoteInput(input)`、`remoteUpload(files)` 与只读 `remoteActive`。输入目标必须属于固定根标签及其 opener 后代。

- [ ] 为白名单动作、坐标边界、重复拖动清理、标签隔离、会话结束后拒绝操作写测试，先观察失败。
- [ ] 实现按需 debugger 附加与停止；空闲心跳超时自动停止。普通登录与转发不附加。文件选择通过 CDP 拦截，后台决定路径。
- [ ] 对发送/清草稿增加页面控制权：远程启动等待已开始操作，远程期间阻止新的自动写入；停止后继续。身份变化或浏览器实例更换使控制失效。
- [ ] 配置加入 `--hide-crash-restore-bubble`，真实测试以 Crashed profile 启动，不删登录和历史。
- [ ] 实际专用浏览器模拟页面覆盖中文输入、可信点击、滚动、拖动、iframe、子标签、上传；检查 webdriver 未因附加变 true，停止后可继续原连接。Expected: 全部通过，真实账号未使用。
- [ ] 运行 `npm run check` 并提交。

## Task 2: 轻量手机页与临时通道

**Files:** `src/remote/runtime.ts`、`tunnel.ts`、`server.ts`、`page.ts`、`src/config.ts`、`config/defaults.json`；测试 `tests/remote-runtime.test.ts`、`tests/remote-server.test.ts`、`tests/remote-ui.mjs`。

**Interfaces:** `RemotePanel.link(): Promise<string>` 启动本机服务和通道，返回 fragment 令牌链接；`RemotePanel.close(): Promise<void>` 撤销访问并关闭自己的进程。构造函数接收当前 DotClient、配置、目录与状态回调。后台只调用 Task 1 的明确动作。可注入通道启动器与时钟进行本地测试，不添加产品测试开关。

- [ ] 写 HTTP 行为测试，覆盖无令牌、过期、关闭、重复序号、不确定执行、不合法动作、超过上传限制及多个控制者，先观察失败。
- [ ] 实现 loopback 服务：静态无资料页面，Bearer 验证的 frame/input/upload/close 接口；输入串行且不自动重放。控制采用短心跳租约，页面关闭事件只是优化。
- [ ] 实现无需框架的手机页：点击/滑动/拖动、输入框与必要按键、标签切换、上传和结束；断线画面自动重试，过期明确说明重新索取链接。正文和令牌不进入日志。
- [ ] 实现固定版本官方下载、SHA256 校验、原子安装与缓存；Mac tar 和 Windows exe；下载和启动可取消，停止仅杀自己的子进程。组件和连接参数集中配置。
- [ ] 使用临时虚拟页面与 Quick Tunnel 验证外网画面、操作、上传和停止后失效；不暴露真实账号。测量下载与前端资源实际大小。
- [ ] 运行 `npm run check`、手机页面 fixture 并提交。

## Task 3: 微信消息、生命周期和发布

**Files:** `src/types.ts`、`src/dot/protocol.ts`、`src/queue.ts`、`src/bridge.ts`、`src/controller.ts`、必要的 UI 状态文件；`README.md`、`docs/development.md`、`docs/testing.md`、版权说明与版本/CI；对应消息与端到端测试。

**Interfaces:** `DotMessage.interactive?: { kind: 'card' | 'browser' }`；Bridge 接收 panel.link 回调。完整消息和 `interaction:<source-id>` 通知分别去重。链接作为现有 mediaSend 通道中的特殊末尾片段，不阻塞 textSend。准确匹配微信命令「打开操作页」，生成链接回复，不送进 dot。

- [ ] 先写生成中 elicitation/widget/browser handoff 的通知测试，确认当前代码不能通过；覆盖恢复、清空、重复收到、未知类型与隐藏内容。
- [ ] 实现卡片识别与通知、链接发送、微信命令；普通文字图片文件保持原顺序。远程期间保留接收和回复，暂存自动写入与过期草稿清理。
- [ ] Controller 在暂停、切换、登录过期、浏览器关闭和退出时关闭 panel；界面只显示必要的远程操作状态，不新增登录步骤。
- [ ] 更新 README：如何打开、电脑需在线、首次额外下载、不要转发操作链接、当前预览范围和未验证的真实云浏览器接管。
- [ ] 运行全套检查和本地浏览器/端到端测试；记录普通聊天、断线、暂存与更新回归结果。另做真实网页版接管能力核对，不能用 fixture 的通过代替。
- [ ] 进行一次独立整体审阅并修正重要问题，构建 Mac ARM、Intel、Windows 预览安装包、校验发布资产，保留稳定版入口。本机升级保留真实账号和队列；只在用户完成手机实际体验后记录该项通过。
