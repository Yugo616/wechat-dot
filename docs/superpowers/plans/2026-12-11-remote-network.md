# Remote Network Repair Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 免费、无需用户配置地打通微信操作页外网连接，并交付三平台更新。

**Architecture:** 复用独立传输并轮换操作会话。OpenSSH 线路优先，原 Cloudflare 自动备用，发布链接前验证 HTTPS 健康响应。

**Tech Stack:** TypeScript / Node、OpenSSH、已有 RemotePanel 与 Tauri 构建。

**Spec:** `docs/superpowers/specs/2026-12-11-remote-network.md`

## Global Constraints

- 免费、免注册、不增加手动配置；普通 Chrome 不参与。
- Mac ARM、Mac Intel、Windows 同步更新，保留登录、转发状态和暂存队列。
- 地址、超时和指纹集中配置，不写入个人信息。
- 测试只使用临时页面和文件，不向真实微信或 dot 发测试消息。

## Review Focus

- 旧链接在同一传输的新会话上必须无效：任务 1 验证结束、过期后 token 轮换。
- 暂停与建链并发不能留下监听器或晚到的链接：任务 1 验证取消与晚到结果。
- SSH 事件分片、域名轮换、错误指纹不能误报就绪：任务 2 使用本地 SSH 服务器验证（ssh2 仅为测试依赖）。
- 备用失败与健康页伪响应不能发出不可用链接：任务 2 验证 HTTP 失败、重定向和内容不符。
- Windows 缺少系统 SSH 时必须自动准备客户端：任务 2、3 运行下载校验及各平台安装检查。

### Task 1: Reuse transport without reusing authority

**Files:** `src/remote/server.ts`, `config/defaults.json`, `tests/remote-server.test.ts`, `tests/remote-ui.mjs`.

**Interfaces:** 保留 `RemotePanel.link(): Promise<string>`、`close(): Promise<void>`；内部 `endSession()` 仅结束 token、lease、临时文件。传输拥有 server、AbortController、tunnel；无会话时 API 返回 410。`remote.transportIdleMs=3600000`。

- [x] 添加结束后原链接 API 410、新链接同源但 token 不同的测试；验证空闲过期、暂停全部关闭、建链取消。
- [x] 运行 `node --import tsx --test tests/remote-server.test.ts`，确认预期失败。
- [x] 实现会话/传输生命周期分离与闲置回收，调整手机测试为 token 撤销语义。
- [x] 同命令全过并运行 `npm run check`。
- [x] 提交 `fix: reuse remote transport while revoking ended sessions`。

### Task 2: Reachable, automatic free routing

**Files:** 新建 `src/remote/ssh.ts`, `src/remote/readiness.ts`, `tests/remote-tunnel.test.ts`；修改 `src/remote/tunnel.ts`, `server.ts`, `src/config.ts`, `config/defaults.json`, 构建脚本、依赖及版权说明。

**Interfaces:** 保留 `StartTunnel(localUrl, signal, disconnected): Promise<Tunnel>`。`sshTunnelStarter(config): StartTunnel` 只转发指定 loopback 服务；`waitForPublic(url, expected, config, signal): Promise<void>` 校验健康响应。健康路径与值是传输创建时生成的随机 nonce，不是 API token。

- [x] 编写本地 SSH 与 HTTP 集成测试：正确转发，错误指纹拒绝，域名轮换/断线撤销，取消关闭 socket；公共响应失配/重定向拒绝、短暂失败重试和失败切换线路。
- [x] 运行新增测试，确认功能缺失导致失败。
- [x] 实现 SSH 转发、自动备用和公开就绪检查；读取 JSON 事件，按配置解析服务域名，不采纳无关链接。
- [x] 单元全过、`npm run check`、打包 Node 启动检查；真实外网手机 fixture 通过后才继续发布。
- [x] 提交 `fix: connect phone controls through a verified free relay`。

### Task 3: Deliver verified builds

**Files:** README、开发/验证文档、版本文件、必要 CI 外网 fixture。

**Interfaces:** 沿用现有三平台构建、13 个发布资产及本机升级流程。

- [x] 记录真实 HTTPS fixture 和独立网络检查；README 区分已测能力与未测手机微信/云电脑。
- [x] 更新版本，完成一次独立全分支审查；修复重要问题并重跑受影响验证。
- [x] 构建三平台，核对安装启动、自动更新、发布资产的摘要；同步 GitHub。
- [x] 更新本机，核对安装版本和状态未变，报告结果与实际包体积。
