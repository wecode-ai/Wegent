---
sidebar_position: 1
slug: /wework
---

# Wework 文档

Wework 是面向 AI 协作的桌面工作台。你可以直接打开本地项目，让 Codex 在项目目录中分析代码、修改文件和运行命令；也可以连接 Wegent，使用云端模型和执行设备。

## 从这里开始

1. 按照[快速开始](./getting-started.md)完成首次配置并创建第一个任务。
2. 阅读[项目与工作区](./projects.md)，选择本地目录、Git 项目或独立对话。
3. 通过[与 AI 协作](./tasks.md)了解附件、Skills 和运行中的任务控制。
4. 在[代码工作台](./workbench.md)中查看文件、终端和代码变更。

## 使用指南

- [界面导航与功能位置](./interface-navigation.md)：查找按钮、菜单和设置的具体入口
- [快速开始](./getting-started.md)
- [项目与工作区](./projects.md)
- [与 AI 协作](./tasks.md)
- [代码工作台](./workbench.md)
- [内置浏览器](./browser.md)
- [设备与云端工作](./devices.md)
- [Wework 手机版](./mobile.md)：手机主页、设备筛选与远程会话操作
- [移动端文件预览](./mobile-file-preview.md)：浏览云设备文件、查看附件与变更、查找和系统分享
- [插件与 Skills](./plugins-and-skills.md)
- [设置与数据](./settings.md)
- [故障排查](./troubleshooting.md)

## 开发者文档

- [组件库与 Storybook](./component-library.md)：统一基础控件、业务组件、运行示例和 AI MCP 入口
- [插件市场开发指南](./developer-guide/wework-plugin-marketplace-dev.md)：开发插件、迁移开源插件、本地联调与发布路径
- [Core DSH 插件隔离开发](./developer-guide/wework-core-dsh-plugin-development.md)：使用第二个 Wework 实例、HMR、DevTools 和独立日志调试 Wework 插件
- [插件市场 V2](./developer-guide/plugin-marketplace-v2.md)：云端控制面架构与运维
- [Codex 插件运行时](./developer-guide/wework-codex-plugins.md)：本机安装与对话 mention
- [OpenAI 生图协议与插件适配](./developer-guide/wework-image-providers.md)：通用生图工具、插件服务握手、输入输出转换与图片交付

Wework 默认使用本机工作区和本机运行时。连接 Wegent 后，同一个工作台还会显示云端模型、云设备和远程设备。
