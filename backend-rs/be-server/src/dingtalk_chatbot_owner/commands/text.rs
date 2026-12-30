// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

pub(super) const HELP_MESSAGE: &str = "📋 **可用命令**\n\n**智能体管理**\n• `/agents` - 查看可用智能体列表\n• `/agents <序号>` - 切换到指定智能体\n• `/agents default` - 恢复使用系统默认智能体\n\n**说明**\n• **智能体**: 执行任务的 AI 代理，在 Web 端可创建和配置\n\n**设备管理**\n• `/devices` - 查看在线设备列表\n• `/devices <序号|设备名>` - 切换到指定设备\n\n**模型管理**\n• `/models` - 查看可用模型列表\n• `/models <序号|模型名>` - 切换到指定模型\n\n**执行模式**\n• `/use` - 查看当前执行模式\n• `/use chat` - 切换到对话模式\n• `/use cloud` - 切换到云端模式\n• `/use device` - 切换到设备模式（使用上次选择的设备）\n\n**会话管理**\n• `/new` - 开始新对话\n• `/bind` - 绑定当前私聊会话\n• `/mode` - 查看私聊的聊天/助理模式\n• `/chat` - 返回 Wegent 聊天模式\n• `/standin` - 进入 Wework 助理模式\n• `/notify on|off|status` - 管理全局 IM 任务通知\n• `/status` - 查看当前状态\n• `/help` - 显示此帮助\n\n**执行模式说明**\n• **智能体**: 执行任务的 AI 代理，可在 Web 端自定义配置\n• **对话模式**: 直接与 AI 对话，使用当前选择的智能体\n• **设备模式**: 在本地设备执行代码任务\n• **云端模式**: 在云端容器执行代码任务";
pub(super) const MODELS_HEADER: &str = "🤖 **可用模型列表**\n";
pub(super) const MODELS_EMPTY: &str = "暂无可用模型\n\n💡 请联系管理员配置模型";
pub(super) const MODELS_FOOTER: &str =
    "\n💡 使用 `/models <序号>` 或 `/models <模型名>` 切换到指定模型";
pub(super) const DEVICES_HEADER: &str = "📱 **在线设备列表**\n";
pub(super) const DEVICES_EMPTY: &str = "暂无在线设备\n\n💡 在本地运行 Executor 后设备会自动出现";
pub(super) const DEVICES_FOOTER: &str =
    "\n💡 使用 `/devices <序号>` 或 `/devices <设备名>` 切换到指定设备";
pub(super) const AGENTS_HEADER: &str = "🤖 **可用智能体列表**\n";
pub(super) const AGENTS_EMPTY: &str = "暂无可用智能体\n\n💡 请在 Web 端创建智能体后使用";
pub(super) const AGENTS_FOOTER: &str = "\n💡 使用 `/agents <序号>` 或 `/agents <智能体名>` 切换智能体\n💡 使用 `/agents default` 恢复系统默认";
