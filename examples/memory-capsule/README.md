---
sidebar_position: 1
---

# 记忆胶囊本地示例

[English](#local-memory-capsule-example)

需要 Node.js 22.13 及以上版本和一套运行在本机的 Wegent 测试服务。示例应用与模拟服务仅监听本机。会话在本机加密保存并自动刷新。退出登录后再登录，有效授权无需重复确认。短期授权为 30 天，长期授权直到撤销。

1. 按[接入指南](../../docs/zh/wegent/developer-guide/model-delegation.md)完成开发者审核，创建保密应用，登记回调 `http://127.0.0.1:39483/callback`，再申请模型权限并通过审核。
2. 在仓库外的私有目录准备 `client.env`，分别设置 `WEGENT_URL`（后端根地址，不含末尾斜线或 /api）、`WEGENT_CLIENT_ID` 和 `WEGENT_CLIENT_SECRET`。仅交给示例应用服务端。
3. 如需免费模拟，给两个测试用户各建一个名为 `capsule-draft` 的个人模型。协议用 OpenAI Chat Completions，模型 ID 用 `capsule-sim`，地址用 `http://127.0.0.1:39484/v1`。每个账号配置一个独立生成的测试密钥。在私有目录的 `models.json` 写入密钥到账号的 JSON 映射，如 `{"<测试密钥 A>":"lin","<测试密钥 B>":"chen"}`。仅交给模拟模型服务。请勿使用真实密钥。
4. 如需真实成稿，在 Wegent 中为授权用户配置名为 `deepseek` 的个人模型，使用 DeepSeek 的 Chat Completions 接口。在 Wegent 保存密钥，确保保存模型与代理调用的服务使用同一套凭据加密配置。不要把真实密钥交给示例应用或模拟服务。
5. 在仓库根目录分别启动模拟服务和示例应用。只调用 DeepSeek 时仅需第二条命令。把路径替换成实际文件位置。

```sh
node examples/memory-capsule/model.mjs /path/to/models.json
node --env-file=/path/to/client.env examples/memory-capsule/server.mjs
```

打开 [记忆胶囊](http://127.0.0.1:39483/)，登录并点击「用 DeepSeek 生成」会发送文字并消耗个人额度。页面显示模型服务返回的 Token 用量，费用以提供商账单为准。调用失败时不会切换到模拟服务。

验证免费模拟时，在两个独立浏览器会话里分别登录并点击「免费模拟」。用[模型计数](http://127.0.0.1:39484/stats)核对归属。在 Wegent 撤销其中一个用户的授权后再生成，该用户的请求应被拒绝，计数保持不变，另一用户仍可成稿。模拟模型按收到的凭据计次，重启归零。文稿使用模板生成，不产生真实费用。

## Local Memory Capsule example

Run Node.js 22.13 or later and Wegent on the same host. Follow the [integration guide](../../docs/en/wegent/developer-guide/model-delegation.md) to obtain developer approval, register a confidential client with callback `http://127.0.0.1:39483/callback`, and obtain model permission approval.

Keep two private files outside the repository. Give only the app server a `client.env` containing `WEGENT_URL` (backend origin without a trailing slash), `WEGENT_CLIENT_ID` and `WEGENT_CLIENT_SECRET`. Give only the mock provider a `models.json` mapping unique synthetic keys to test usernames. For each test user configure a personal OpenAI Chat Completions model named `capsule-draft` with that user's synthetic key, model ID `capsule-sim` and base URL `http://127.0.0.1:39484/v1`.

For live generation configure a personal Chat Completions model named `deepseek` in Wegent. Keep the real key in Wegent. Use matching credential encryption settings for model storage and the gateway. Only the second command is needed for live generation. The DeepSeek button sends the text to the configured model, consumes personal quota and displays reported token usage. Check provider billing for charges. A failure never triggers a simulated response.

For simulation run both commands above in separate terminals from the repository root. Sign in at [Memory Capsule](http://127.0.0.1:39483/) in two separate browser sessions. Use the free simulation button in each session, revoke one user's grant in Wegent and repeat. Only the other user's [counter](http://127.0.0.1:39484/stats) should increase. Counters reset on provider restart. The provider uses a template and incurs no model charges. Local sessions are encrypted and refreshed on demand. Signing out does not withdraw consent.
