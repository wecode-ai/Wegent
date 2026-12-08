---
sidebar_position: 31
---

# 内置插件的云设备交付

内置市场声明是默认插件名称的唯一来源。桌面继续使用随包资源；云设备使用同源码构建、平台拥有的 `wework-official` 插件版本。交付与账号安装、设备实际安装回执分别记录。

开源版支持通过“添加设备”生成自建 Docker 远程设备的启动命令。该设备以 `DEVICE_TYPE=remote`、`EXECUTOR_MODE=local` 运行长期在线的 Runtime，使用本文的注册和周期同步流程。平台托管云设备的创建由部署方提供；传统按任务启动的 `EXECUTOR_MODE=docker` 执行器不使用这个设备注册流程。

公共默认插件可在开源版发布并同步。内部专属插件需要由内部发行版接入自己的市场声明、构建资源和访问权限；仅设置 `BUILTIN_CLOUD_PLUGINS_DIR` 不会扩展编译时的默认插件清单。内部资源和凭证不应放入公共默认包。这里的官方公共目录属于当前 Backend 实例，发布不会自动上传到外部公共市场。

## 发布与部署

Backend 和 standalone 镜像构建会运行 `scripts/stage-cloud-builtin-plugins.mjs`，复用正式资源物化逻辑，将文档引用、嵌套插件和共享设置资源完整放入 `init_data/bundled-plugins`。发布包包含公共默认配置，不包含用户配置、凭证或桌面原生二进制。

本地开发先运行 `node scripts/stage-cloud-builtin-plugins.mjs`，默认输出为 `backend-rs/init_data/bundled-plugins`。`BUILTIN_CLOUD_PLUGINS_DIR` 仅指定 Backend 读取已物化资源的目录，不改变 staging 脚本的默认输出。构建索引包含源码修订及每个插件的内容指纹。后端启动后在后台核对官方目录；相同内容跳过文件读取和包扫描。变化的包在 blocking worker 准备并扫描，再通过既有不可变官方 Release 事务发布。发布失败保留既有版本，并按插件记录错误，不阻塞后端上线。

插件内容变化必须提升插件 manifest 版本。同版本不同内容会被正式发布契约拒绝。发布日志的 `prepared_count`、`skipped_count` 可核对冷启动和暖启动行为。镜像构建须传入完整的 `WEWORK_SOURCE_SHA`；staging 与正式发布均拒绝空值和格式无效的源码修订。

## 自动安装与更新

云或远程 Runtime 注册成功后，以及原有约 10～12 分钟核对周期，调用既有 `POST /api/plugins/installed/sync-device?reconcile=true`。后端认证并解析精确的 Device 绑定后，先协调内置插件的账号安装意图，再生成并发送本轮插件快照。已部署的旧 Runtime 只要具有这个周期同步机制，也会自动安装和更新，无需重建设备或单独调用内置插件接口。后端复用已解析的 Device 主键和路由身份，按账号、主键、kind 和 namespace 校验归属及云设备类型；设备凭据通过既有 Runtime 鉴权验证，不接受请求自报的设备类型。`POST /api/plugins/builtin/reconcile` 保留用于显式诊断和幂等检查。

默认协调只处理精确的官方内置身份：平台拥有、官方 namespace、名称出自默认市场声明。没有历史安装记录时创建账号安装；已有 inactive 或 uninstalled 记录视为用户卸载，绝不自动复活。仅 `updatePolicy=auto` 的有效安装推进版本，保留 `enabled`、组件状态和其他设置。手动更新选择保持不变；多设备并发通过现有安装写锁与版本栅栏协调。

服务端写入 `spec.sourcePayload.builtinCloud=true`。该安装仅向 cloud/remote 设备投影，包括完整快照、单插件变更、注册准备、本地 pull 和卸载清理。桌面随包资源与云安装按官方标识关联，避免重复加载或重复卡片；用户同名插件保持独立。

账号安装查询在没有设备回执、设备别名尚未解析时仍展示账号期望清单，`status.devices` 保持为空。这不表示设备已经安装，也不授权设备交付；已解析的 app/local 目标仍过滤云端内置安装。

## 能力、配置与验证

下载、校验、准备、激活与 ACK 沿用通用插件安装器。实际版本仅在设备确认后推进；活动任务沿用已有安全激活边界。内置协调失败不会阻止注册、心跳或普通账号插件同步。

安装包同步不等于复制桌面凭证或补齐桌面宿主。图片和搜索的私有配置在目标设备单独授权、物化；已有任务身份注入继续使用。文档和项目空间使用当前任务的资源与权限。运行时、智能应用构建和插件开发中依赖桌面浏览器、Host 或 Core DSH 的操作仍需要相应宿主支持。

协议与事务覆盖包含幂等、并发、卸载、禁用、手动更新和跨设备投影。

## CI 验收范围

现有 `plugin-periodic-reconcile` checkpoint 复用原 CI 分片，在既有漏通知恢复和周期上下界断言之后，检查以下内置插件行为：

- 首次安装：等待七个官方 Release 就绪，确认账号尚无对应安装，再由 Runtime 首次注册自动安装，核对全部七个插件。
- 正式升级：仅在测试输出目录克隆插件源码并提升 manifest 版本，通过正式发布 CLI 生成新版。升级由云 Runtime 重连后的 `registration` 流程自动触发，在测试首个周期截止前完成。
- 幂等与去重：相同字节的重复发布复用原 Release；升级前后的多次协调保持账号安装 ID 和活动磁盘 key 不变，每个官方插件只有一份活动安装。保留的历史版本缓存不计为重复活动安装。
- 用户选择：禁用插件自动升级后仍保持禁用；`manual` 插件保留原 Release；已卸载插件保留 inactive/uninstalled 记录，跨新版发布、重连和后续重复协调均不自动恢复。
- 真实回执：关联注册 ACK 中的 Device 主键和路由身份，检查成功的 Socket ACK、磁盘版本及 checksum，并与数据库的期望和实际 Release 一致核对。显式重复协调请求用于幂等检查，不替代自动升级入口。

本地 E2E 中的 cloud/remote 角色由测试机上的真实 Runtime 进程承担，复用真实 Backend、对象存储和数据库；该范围不代表生产云 VM 的运行验证。场景定义位于 `wework/e2e/desktop/scenarios/plugin-periodic-reconcile.scenario.mjs`，生命周期检查复用同一 checkpoint，不新增独立 CI suite。按仓库规定，普通本地 E2E 和 `ai:verify` 仅在明确要求时运行。
