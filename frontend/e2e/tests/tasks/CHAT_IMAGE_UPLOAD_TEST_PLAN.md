# Chat 图片上传 E2E 测试方案

平台 E2E 在 `api` 和 `chromium` 两个 Playwright 项目中验证图片附件。
两者都使用真实的 Wegent 服务。浏览器用例只模拟模型服务，以便检查模型收到的请求。

## 覆盖范围

| 检查     | 测试入口                                                         | 验证内容                                                                             |
| -------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 附件 API | [chat-image-api.spec.ts](../api/chat-image-api.spec.ts)          | 上传 PNG 和 JPEG，拒绝不支持的文件，读取附件详情，删除未关联的附件，下载已上传的图片 |
| 发送图片 | [chat-image-browser-e2e.spec.ts](chat-image-browser-e2e.spec.ts) | 在对话中选择智能体和模型，上传图片，发送文字并检查同一条用户消息中的文字和图片       |
| 显示回复 | [chat-image-browser-e2e.spec.ts](chat-image-browser-e2e.spec.ts) | 确认消息区显示模型对图片的回复                                                       |

浏览器用例会创建测试模型、机器人和智能体，结束后清理这些资源。
它使用带有本次测试标识的消息查找模型请求，验证 `image_url.url` 以
`data:image/png;base64,` 开头。模型服务不可用、资源创建失败或未捕获请求时，测试会失败。

两个测试文件都使用 [test-image.png](../../fixtures/test-image.png)。
超大图片的拒绝行为仍是待验证项。

## 本地运行

先按前端 E2E 环境要求启动 Web、后端和 Chat Shell，配置测试账号。
从仓库根目录执行附件 API 检查。

```bash
pnpm --dir frontend exec playwright test --project=api chat-image-api.spec.ts
```

浏览器用例还需要 [模拟模型服务](../../utils/mock-model-server.ts)。在单独的终端中启动服务。

```bash
pnpm --dir frontend exec tsx e2e/utils/mock-model-server.ts
```

默认模型服务地址为 `http://localhost:9999`，后端地址为 `http://localhost:8000`。
可通过 `MOCK_MODEL_SERVER_URL` 和 `E2E_API_URL` 指定测试环境中的地址。
确认模型服务的 `/health` 返回成功后，在另一个终端执行浏览器检查。

```bash
pnpm --dir frontend exec playwright test --project=chromium chat-image-browser-e2e.spec.ts
```
