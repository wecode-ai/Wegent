---
sidebar_position: 21
---

# 使用 Wegent 登录并调用模型

[English](../../../en/wegent/developer-guide/model-delegation.md) | 简体中文

例如，用户在「记忆胶囊」点击「使用 Wegent 登录」，同意由该应用使用自己的额度生成文稿。应用拿到受限令牌，通过 Wegent 请求推理。Wegent 在服务端选择用户的模型凭据，应用不需要用户的密码、API Key 或平台共享密钥。只需要登录时，使用[基础身份授权](./external-oauth-integration.md)。

## 开通应用

1. 从账号菜单打开「开发者中心」（`/developer`），在「开发者资格」提交申请。
2. 平台管理员在「管理后台 → 密钥管理 → OAuth 应用 → 开发者与模型权限审核」审核资格。
3. 开发者创建或选择已启用的 OAuth 应用。在该应用的「权限管理」填写用途并提交模型权限申请。用途会展示给用户。管理员再次审核，权限仅对该应用生效。变更配置或轮换密钥后请重新申请。
4. 用户每次登录时确认授权。同一用户对同一应用的多次登录在「设置 → 第三方应用授权」（`/settings?tab=authorized-apps`）中只显示一条，显示各会话中最晚的到期时间。在此撤销会使该应用的全部会话及尚未兑换的授权码失效。管理员也可撤销单个应用的权限或开发者资格。

授权登录与模型授权共用应用的登录回调地址，可在「安全设置」修改。用户在「第三方应用授权」展开「调用记录」，可查看这次授权最近 25 次已完成的调用。开发者在应用的「调用统计」查看最近 25 次调用的汇总，不展示用户身份、提示词或回复。用量仅统计供应商返回的 Token 数，未上报时显示未知。历史调用不回填，记录异步写入，异常中断、存储故障或过载时可能缺失，不能作为计费依据。

```mermaid
flowchart LR
  A[开发者中心] --> B{平台审核开发者}
  B -->|通过| C[创建应用并登记回调地址]
  C --> D[基础登录]
  C --> E[应用详情 · 权限管理]
  E --> F{平台审核模型权限}
  F -->|通过| G{用户确认}
  G -->|同意| H[按授权用户额度调用]
  H --> I[设置 · 第三方应用授权]
  I --> J[查看记录或撤销]
```

```mermaid
sequenceDiagram
    actor U as 用户
    participant A as 第三方应用
    participant W as Wegent
    participant M as 模型服务
    A->>W: 打开 authorize，携带 state 和 S256 challenge
    W->>U: 登录并确认开发者、用途和额度
    U->>W: 同意
    W->>W: 创建或复用用户对该应用的授权
    W-->>A: 回调绑定该授权的 code 和 state
    A->>W: 用 code 和 verifier 换令牌
    W-->>A: 签发本次会话的 access_token 和 refresh_token
    A->>W: 带访问令牌调用模型代理
    W->>W: 校验开发者、应用、用户授权及模型访问权
    W->>M: 使用授权用户的凭据推理
    M-->>W: 推理结果
    W-->>A: 返回结果
    U->>W: 在设置中撤销该应用的授权
    W->>W: 删除授权，所有关联会话及未兑换的授权码失效
```

## 对接

使用 OAuth 2.0 授权码模式。模型委托和基础身份授权复用应用注册，使用独立的端点和凭据。以下路径相对 Wegent 后端地址。生产环境使用 HTTPS。

| 方法和路径 | 用途 |
| --- | --- |
| GET `/api/external/oauth/delegated/authorize` | 在系统浏览器打开授权页 |
| POST `/api/external/oauth/delegated/token` | 兑换或轮换令牌 |
| GET `/api/external/oauth/delegated/userinfo` | 使用 Bearer 令牌获取 `sub`、`id` 和 `user_name` |
| POST `/api/external/oauth/delegated/revoke` | 用 `token` 字段提交访问或刷新令牌，只撤销本次会话的这对令牌 |

每次生成独立的随机 `state` 和 PKCE verifier，按[基础接入示例](./external-oauth-integration.md)计算 S256 challenge。将以下参数进行 URL 编码后传给授权端点。

```text
response_type=code
client_id=<client_id>
redirect_uri=<完整登记的 HTTPS 地址或本地环回 HTTP 地址>
scope=userinfo.read models.invoke
state=<state>
code_challenge=<challenge>
code_challenge_method=S256
```

核对回调的 `state` 和发起登录的会话。拒绝时返回 `error=access_denied`。确认页面和一次性授权码各有 5 分钟有效期。用表单提交令牌请求，保密客户端另用 HTTP Basic 传递客户端 ID 和密钥，省略表单中的 `client_id`。公开客户端示例：

```bash
curl "$WEGENT/api/external/oauth/delegated/token" \
  --data-urlencode grant_type=authorization_code \
  --data-urlencode "client_id=$CLIENT_ID" \
  --data-urlencode "code=$CODE" \
  --data-urlencode "redirect_uri=$CALLBACK" \
  --data-urlencode "code_verifier=$VERIFIER"
```

按 `expires_in` 管理访问令牌，最长一小时。刷新时提交 `grant_type=refresh_token`、`refresh_token` 和相同的客户端认证。刷新成功后原访问及刷新令牌同时失效，原子保存新令牌。创建应用时默认短期授权（30 天），选择长期（`long_lived: true`）则直到用户撤销或审核失效。每个令牌会话最长 30 天，过期后重新登录。相同账号、应用和审核版本在授权有效期内免重复确认，重登不会延长短期授权。每个用户分别保存令牌，不写入日志。通过服务端调用 userinfo 确认身份，以 Wegent 站点和 `sub` 绑定本地账号。此流程不签发 OIDC ID Token。

```bash
curl "$WEGENT/api/runtime-work/llm-responses-proxy/chat/completions" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"model":"draft-model","messages":[{"role":"user","content":"写一段活动开场白"}]}'
```

`model` 使用 Wegent 的模型资源名，按实际协议也可调用同一前缀下的 `responses` 或 `messages`。默认使用有访问权且按用户动态解析凭据的公共模型。用 `X-Wegent-Model-Type: user` 选择授权用户自己的模型。应用不能指定其他用户、转发自定义计费头或使用此令牌访问普通业务接口。令牌授予模型推理权限，未设置独立的应用消费上限。

部署时运行 Rust 后端数据库升级，配置 MySQL、Redis、`FRONTEND_URL` 和现有 OAuth 应用注册服务。公共模型需由部署方的 `LlmProxyCredentials` 使用授权用户 ID 和用户名将模板解析为该用户的凭据。静态共享密钥会被拒绝。实际扣量和限额由模型服务执行，上线前请用两个测试账号核对模型服务的用量记录。
