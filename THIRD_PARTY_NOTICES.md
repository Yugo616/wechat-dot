# 上游与版权

微信协议、64 位消息 ID 解析、二维码登录和媒体处理参考并改编自腾讯 `@tencent-weixin/openclaw-weixin` 2.4.9。未包含 OpenClaw 运行时。

来源：[npm 包](https://www.npmjs.com/package/@tencent-weixin/openclaw-weixin) · [微信渠道文档](https://docs.openclaw.ai/zh-CN/channels/wechat)

以下保留上游许可全文。

```text
Tencent is pleased to support the open source community by making openclaw-weixin available. 

Copyright (C) 2026 Tencent.  All rights reserved. 

openclaw-weixin is licensed under the MIT.


Terms of the MIT:
--------------------------------------------------------------------
Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

程序使用 Tauri（MIT / Apache-2.0）、Node.js（MIT 及其第三方许可）、electron-updater（MIT）、qrcode（MIT）、silk-wasm（MIT）和 extract-zip（BSD-2-Clause）。安装包内的 `NODE-LICENSE` 和 `THIRD_PARTY_LICENSES.txt` 保留运行环境及依赖的许可；Electron（MIT）仅用于开发测试。ChatGPT 适配代码独立编写，不包含 ChatGPT 客户端源文件。

[Chrome for Testing](https://github.com/GoogleChromeLabs/chrome-for-testing) 在首次使用时从 Google 官方下载，不随本项目源码或安装包分发。其自身许可和第三方声明由浏览器提供。

[cloudflared](https://github.com/cloudflare/cloudflared)（[Apache-2.0](https://github.com/cloudflare/cloudflared/blob/2026.12.0/LICENSE)，Copyright Cloudflare, Inc.）在首次打开微信操作页时从 Cloudflare 官方 Release 下载。本项目未修改该组件；固定版本和各平台 SHA-256 在 `config/defaults.json` 中。
