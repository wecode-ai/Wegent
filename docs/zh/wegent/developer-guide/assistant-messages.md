---
sidebar_position: 35
---

# 向助理发送外部通知

外部系统通过 `POST /api/v1/assistant-messages` 将会议纪要等通知发送给用户的助理。省略 `roleId` 时使用默认助理；指定 `roleId` 时使用对应的个人助理。用户需先配置助理执行设备。

使用服务密钥时，请求头为 `Authorization: Bearer <service-key>` 和 `wegent-username: <username>`。也支持用户会话或个人 API Key；任务 Token 不允许发送通知。不要将密钥放入客户端代码或日志。

```bash
curl -X POST 'http://localhost:8000/api/v1/assistant-messages' \
  -H 'Authorization: Bearer <service-key>' \
  -H 'wegent-username: admin' \
  -H 'Content-Type: application/json' \
  --data-raw '{"content":"【会议纪要】\n负责人：小林\n[查看细节](https://example.com/minutes)","source":{"provider":"meeting","title":"会议纪要"}}'
```

`clientMessageId` 可选，省略或传 null 时服务端生成随机 ID，每次请求均视为新消息。需要幂等重试时，同一用户、助理和会话范围内必须沿用原 ID；显式传空字符串无效。响应返回实际使用的 `clientMessageId` 和打开对应助理页面的 `messageUrl`。`content` 必填，不能为空，最大为 256 KiB（UTF-8 字节）；可包含换行和 Markdown 链接。`source` 是可选的来源对象。`deviceId` 可选，必须与助理配置的设备一致；通常省略，由服务端解析。

返回 `202 Accepted` 表示消息已持久化受理，不代表执行设备已经完成接收。系统通过持久化收件箱交付，重试不会重复显示同一条消息。通知不主动触发 AI 回复；注入成功后，后续对话能引用通知内容。外部内容以不可信任务数据进入模型上下文，不授予额外权限。在线页面会实时更新，新旧通知均保留原文换行。

## 验证

桌面检查点 `stand-in-assistant-messages` 使用真实 Electron、后端、MySQL、Socket、Executor 和 Codex，仅模拟模型服务。覆盖执行服务重启后的交付、无需刷新展示、换行与链接、幂等重试、重新加载历史及后续请求包含纪要。该检查点注册在桌面 CI 的 cloud 分片中。

## 打开助理页面

响应中的 `messageUrl` 可直接打开对应助理页面，例如 `wework://assistants/1/device-1/%40primary`。路径依次为用户 ID、设备 ID 和助理角色 ID，各段需 URL 编码；默认助理为 `@primary`。建议直接使用接口返回值。链接不包含密钥，沿用现有登录、设备和助理权限校验。
