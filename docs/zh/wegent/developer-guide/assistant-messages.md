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
  --data-raw '{"clientMessageId":"meeting-20261211-001","content":"【会议纪要】\n负责人：小林\n[查看细节](https://example.com/minutes)","source":{"provider":"meeting","title":"会议纪要"}}'
```

`clientMessageId` 必填，同一用户、助理和会话范围内重试必须沿用原 ID，新消息必须使用新 ID。`content` 必填，不能为空，最大为 256 KiB（UTF-8 字节）；可包含换行和 Markdown 链接。`source` 是可选的来源对象。`deviceId` 可选，必须与助理配置的设备一致；通常省略，由服务端解析。

返回 `202 Accepted` 表示消息已持久化受理，不代表执行设备已经完成接收。系统通过持久化收件箱交付，重试不会重复显示同一条消息。通知不主动触发 AI 回复；注入成功后，后续对话能引用通知内容。外部内容以不可信任务数据进入模型上下文，不授予额外权限。在线页面会实时更新，新旧通知均保留原文换行。

## 验证

桌面检查点 `stand-in-assistant-messages` 使用真实 Electron、后端、MySQL、Socket、Executor 和 Codex，仅模拟模型服务。覆盖执行服务重启后的交付、无需刷新展示、换行与链接、幂等重试、重新加载历史及后续请求包含纪要。该检查点注册在桌面 CI 的 cloud 分片中。

## 消息直达链接

发送响应的 `messageUrl` 是可点击的 Wework scheme，例如：

`wework://assistant-messages/1/device-1/%40primary/personal/message-meeting-20261211-001`

链接包含用户、设备、助理角色、会话范围和调用方消息 ID，不包含密钥。默认助理角色为 `@primary`，会话范围为 `personal` 或 `collaboration`；每个路径段都应进行 URL 编码。建议直接使用响应值，不自行拼接。

点击后，Wework 在“我的助理”中显示原通知的定位视图，复用消息正文、换行、链接和定位高亮。该视图只展示目标通知，不表示完整的原生会话上下文；“返回此助理”进入对应助理继续工作。即使助理已切换会话，也按持久化收据定位原消息。已受理但尚未送达的消息可能暂时不可读，可以在送达后重试。读取仍要求登录对应账号和拥有设备访问权限，scheme 不能绕过权限检查。

```mermaid
sequenceDiagram
    participant Link as 消息链接
    participant UI as Wework 消息定位视图
    participant Runtime as 原执行设备
    participant Store as 收据索引
    Link->>UI: 用户、设备、角色、范围、消息 ID
    UI->>Runtime: 当前登录账号读取指定消息
    Runtime->>Runtime: 校验账号与设备访问权限
    Runtime->>Store: 按交付身份查询原任务、线程及消息
    Store-->>Runtime: 持久化收据
    Runtime->>Runtime: 校验原任务的所有者、角色和范围
    Runtime-->>UI: 原消息
    UI->>UI: 独立展示并定位，不写入最新会话缓存
```

定位不遍历历史页，也不会启动模型或原生会话。账号切换、消息删除及设备不可用只影响此消息视图。
