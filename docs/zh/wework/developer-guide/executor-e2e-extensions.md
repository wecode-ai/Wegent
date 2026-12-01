---
sidebar_position: 81
---

# 插件、连接与桌面集成的执行器证据

下表以桌面 checkpoint 或场景文件名定位源码。只有从用户界面提交请求，并能将结果关联到指定执行器的故事，才能计入对应设备的任务覆盖。辅助模块随其调用方验证。

| 场景 | 用户操作和断言 | 云端验证边界 |
| --- | --- | --- |
| plugin-workspace-publication | 选择云端设备和项目目录，从插件市场打开 Plugin Creator，提交创建请求。任务返回后核对设备、任务和项目目录。重启执行器，从侧栏重开同一任务发送描述结果，检查发布卡、发布表单和市场条目 | 需要真实云端任务。草稿文件和 describe 结果由夹具准备，源码生成质量不在此故事范围 |
| plugin-auto-update | 已安装插件收到发布事件后，在插件页面外自动更新；禁用 Codex 插件 RPC 后同步云端设备并检查部署文件 | 两端安装状态，不计作提交任务 |
| plugin-installation、plugin-legacy-upgrade、plugin-uninstall-resilience | 安装市场插件、验证历史版本的交付字节、卸载并读取剩余清单 | 设备包管理，不能由会话成功代替 |
| plugin-package-integrity-recovery、plugin-periodic-reconcile、plugin-runtime-path-recovery、plugin-runtime-route-refresh、plugin-toggle-persistence | 损坏或缺失文件后观察恢复，检查运行时清单、启用状态及重启持久化 | 设备插件运行时和设置 |
| plugin-background-sync-isolation、plugin-collaboration-composer-isolation | 一台设备离线或响应挂起时检查另一设备安装按钮；打开协作输入框检查插件选择器隔离 | 设备间状态隔离和桌面 UI |
| plugin-development | 进入本机插件开发流程，检查文件、运行时和开发工具状态 | 开发宿主上的生命周期 |
| plugin-account-auth | 对话中处理授权，检查云端业务命令返回、账号切换和敏感字段隔离 | 密码授权后的首次远端读取从工作台创建云端项目并发起，在助手确认后核对设备、任务和目录。后台更新、撤销、离线刷新等生命周期检查仍通过 fixture API 发起 |
| connector-oauth | 从工作台触发工具授权与切换账号，再进入原任务核对恢复状态 | 检查任务 ID 与恢复流程，单凭 Cloud 分片不能证明远端执行 |
| project-automation、collaboration-local-status-automation | 选择项目及执行环境，保存自动化配置，检查持久化路由及事项状态 | 保存到云端目录和实际调度远端任务需要不同断言 |
| stand-in-automation-assignment、stand-in-scheduled-context、stand-in-plugin-bridge | 分配助手、运行周期任务、校验下发上下文、事件版本和资源范围 | 按目标设备持久化的每次任务记录确认执行位置 |
| embedded-browser、browser-chrome-focus、browser-download-policy-regression、browser-video-settings-regression、browser-history-resume-regression | 打开任务关联的桌面浏览器，检查搜索焦点、下载策略、历史恢复、视频设置及标签页隔离 | 浏览器窗口和下载属于 Electron 宿主。embedded-browser 从云端项目提交请求，核对执行器任务后打开该任务的浏览器并检查首个标签的归属；随后在本地项目验证宿主桥接、下载和恢复 |
| mobile-local-payload、mobile-worktrees | 从移动端进入设备会话或工作树，使用移动协议检查载荷和状态 | 移动端入口的证据不能直接计入桌面用户发起的任务 |
