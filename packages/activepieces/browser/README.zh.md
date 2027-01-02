---
sidebar_position: 1
---

# 多人浏览器连接器

一个受信任的站点适配器定义允许读取的页面和字段。每位用户有自己的浏览器进程、私有显示和临时登录分区。多个进程共用一个 HTTPS 地址。只读密钥决定请求发往哪一个进程。助理不能选择用户、网址、脚本或点击位置。

## 普通用户

1. 打开自己的专属浏览器窗口，亲自完成站点登录。到达目标页后选 **连接 → 确认账号**，核对账号与站点，允许只读访问。
2. 点 **连接 → 查看个人密钥**。密钥仅填入下一步的凭据框，切勿发到聊天。勿填写站点密码或 Cookie。
3. 在 WeWork 打开 **我的助理 → 助理详情 → 管理助理 → 连接 → 连接器市场**。搜索「浏览器审批示例」，勾选 **查看审批列表**，安装到这个助理，填入自己的密钥并保存。
4. 在助理私聊说「查我第一页待审批」。核对记录编号、状态和更新时间。可在连接里给这项查询添加监听。首次读取建立基线，后续查询返回的新记录或更新时间变化可以触发助理。只监听选定的查询和页码，不会自动审批。
5. 登录过期时在专属浏览器选 **连接 → 登录或更换会话**，本人重新登录并确认。保持同一进程与服务连接可沿用原密钥。密钥失效、进程或服务重启后，在助理中更换新密钥。

在助理里断开只撤销该安装。专属浏览器里的 **更新个人密钥** 使旧密钥失效，**断开连接** 同时销毁登录会话。关闭浏览器进程也会断开。多人须分别登录，不共享密钥或桌面。

## 平台一次性准备

使用 Node.js 24、仓库中的 Electron 43 和受保护的 Unix 套接字。平台负责提供隔离的图形会话和访问控制。仅当浏览器、运行时和助理执行器都在常在线主机上时，个人电脑关机后才能继续监听。

以下命令均从仓库根目录开始。Electron 有独立的 pnpm 工作区，首次构建时先安装该工作区的依赖，再生成浏览器脚本。

```sh
pnpm --dir wework/electron install --frozen-lockfile
pnpm --dir wework/electron run build
```

1. 用独立服务账号创建专用套接字目录，权限 0750，所属组仅包含获准的浏览器工作进程。组成员只能访问套接字，不能替换路径。保护所有上级目录。主机管理工具注入下列变量。证书与私钥仅服务进程可读。将受信任内网域名的 443 端口通过 TCP 转发至本机 8443。防火墙仅允许 Piece Runtime 访问。勿记录授权头、页面或响应正文。

```sh
export PIECE_BROWSER_SOCKET=/run/wegent-reader/session.sock
export PIECE_BROWSER_TLS_CERT=/secure/reader.crt
export PIECE_BROWSER_TLS_KEY=/secure/reader.key
node packages/activepieces/browser/broker.mjs
```

2. 给每人分配独立非 root 系统账号和私有显示。以下变量在对应用户的会话中由平台注入。业务域和登录域使用精确来源，末尾不加斜杠。登录和可选的静态资源来源 `PIECE_BROWSER_ASSET_ORIGINS` 支持逗号分隔的 HTTPS 来源。纯 HTTP 业务站点只允许在明确接受明文风险的可信内网中，将 `PIECE_BROWSER_TRUSTED_HTTP_ORIGIN` 设置为与业务来源完全相同。登录站点仍须使用 HTTPS。页面显示名称只用于核对，不能替代系统隔离和授权。

```sh
export PIECE_BROWSER_SOCKET=/run/wegent-reader/session.sock
export PIECE_BROWSER_ORIGIN=https://work.example.internal
export PIECE_BROWSER_LOGIN_ORIGINS=https://sso.example.internal
export PIECE_BROWSER_OWNER_LABEL='本人显示名'
pnpm --dir wework/electron exec electron ../../packages/activepieces/browser/main.mjs
```

3. 在受信构建环境中制作私有 Activepieces 包。以下命令在仓库根目录开始，使用默认 Compose 挂载。先审查代码、目标主机、版本、只读操作和输出字段。域名需替换为运行时能解析并验证其证书的服务地址。

```sh
cd packages/activepieces/examples/browser-approvals
npm ci --include=dev --ignore-scripts
npm run build -- reader.example.internal
cat dist/review.json changes.json
node ../../runtime/import.mjs publish dist dist/review.json \
  ../../runtime/library ../../runtime/directory/private changes.json
```

运行时只读挂载版本库。安装服务只读挂载 `directory`，其中 `private` 保存可供个人选择的描述文件。也可用 `PIECE_PERSONAL_DIR` 指定独立目录。发布后普通用户可搜索并自行安装，无需逐个开通。撤下描述文件可阻止新安装，已有安装仍固定到原版本。紧急停用须同时撤销服务授权。

## 适配其他站点

两端可配置相同的 `PIECE_BROWSER_PROFILE`，指向平台审核的本地模块绝对路径。[默认适配器](profiles/approvals.mjs) 仅用于演示审批页面。实际站点的页面路径、选择器和账号校验规则只保存在部署方的私有模块中，不提交到仓库。模块默认导出名称、固定路径、登录入口、核对参数和解析、只读查询、刷新确认、字段提取函数。每个站点用独立的服务地址与套接字。新站点需要适配页面和对应的 Activepieces 动作，无需改助理或授权框架。

合成审批示例每页最多读取 128 条，与监听上限一致。超限时整页拒绝，数据不会被截断。页面结构改变、缺少刷新完成信号、额外域名或业务站点依赖写请求时，查询会失败。失败不会被当作空列表。

单个会话一次处理一条查询。401 表示密钥无效，403 表示身份不匹配，409 表示查询期间会话已更换或断开，429 表示繁忙。登录过期返回 `login_required`，监听保留检查点。请在实际部署前使用目标站点和真实登录流程验收。
