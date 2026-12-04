window.__ModuleLoader__.load({
  id: '@wegent/dsh-ui-core-settings',
  factory: () => {
    const personal = {
      category: 'personal',
      categoryLabelKey: 'settings_category_personal',
      categoryLabel: '个人',
    }
    const integrations = {
      category: 'integrations',
      categoryLabelKey: 'settings_category_integrations',
      categoryLabel: '集成',
    }
    const coding = {
      category: 'coding',
      categoryLabelKey: 'settings_category_coding',
      categoryLabel: '编码',
    }
    const archived = {
      category: 'archived',
      categoryLabelKey: 'settings_category_archived',
      categoryLabel: '已归档',
    }
    const pages = [
      {
        id: 'general',
        order: 100,
        path: '/settings',
        icon: 'sliders-horizontal',
        labelKey: 'settings_nav_general',
        label: '通用',
        ...personal,
      },
      {
        id: 'appearance',
        order: 102,
        path: '/settings/appearance',
        icon: 'palette',
        labelKey: 'settings_nav_appearance',
        label: '外观',
        ...personal,
      },
      {
        id: 'context',
        order: 103,
        path: '/settings/personal/context',
        icon: 'terminal',
        labelKey: 'settings_nav_context',
        label: '上下文',
        ...personal,
      },
      {
        id: 'model-settings',
        order: 104,
        path: '/settings/personal/models',
        aliases: ['/settings/personal'],
        icon: 'user-round',
        labelKey: 'settings_nav_model_settings',
        label: '模型',
        ...personal,
      },
      {
        id: 'proxy',
        order: 105,
        path: '/settings/personal/proxy',
        icon: 'network',
        labelKey: 'settings_nav_proxy',
        label: '代理',
        ...personal,
      },
      {
        id: 'keyboard-shortcuts',
        order: 106,
        path: '/settings/personal/keyboard-shortcuts',
        icon: 'keyboard',
        labelKey: 'settings_nav_keyboard_shortcuts',
        label: '快捷键',
        desktopOnly: true,
        ...personal,
      },
      {
        id: 'quick-phrases',
        order: 107,
        path: '/settings/personal/quick-phrases',
        icon: 'message-square-text',
        labelKey: 'settings_nav_quick_phrases',
        label: '快捷短语',
        ...personal,
      },
      {
        id: 'runtimes',
        order: 108,
        path: '/settings/personal/runtimes',
        icon: 'server',
        labelKey: 'settings_nav_runtimes',
        label: 'Runtime',
        ...personal,
      },
      {
        id: 'about',
        order: 109,
        path: '/settings/about',
        icon: 'info',
        labelKey: 'settings_nav_about',
        label: '关于',
        ...personal,
      },
      {
        id: 'appshots',
        order: 110,
        path: '/settings/appshots',
        icon: 'scan-line',
        labelKey: 'settings_nav_appshots',
        label: '应用快照',
        desktopOnly: true,
        ...integrations,
      },
      {
        id: 'computer-use',
        order: 111,
        path: '/settings/computer-use',
        icon: 'monitor-cog',
        labelKey: 'settings_nav_computer_use',
        label: '电脑操控',
        desktopOnly: true,
        ...integrations,
      },
      {
        id: 'execution-environments',
        order: 114,
        path: '/settings/execution-environments',
        icon: 'cpu',
        labelKey: 'settings_nav_execution_environments',
        label: '执行环境',
        ...coding,
      },
      {
        id: 'workspace-openers',
        path: '/settings/coding/openers',
        icon: 'app-window',
        labelKey: 'settings_nav_workspace_openers',
        label: '打开方式',
        desktopOnly: true,
        ...coding,
      },
      {
        id: 'harnesses',
        order: 115,
        path: '/settings/harnesses',
        icon: 'code-2',
        labelKey: 'settings_nav_harnesses',
        label: '编码工具',
        experimental: true,
        ...coding,
      },
      {
        id: 'hooks',
        order: 116,
        path: '/settings/hooks',
        icon: 'webhook',
        labelKey: 'settings_nav_hooks',
        label: 'Hooks',
        ...coding,
      },
      {
        id: 'archived-conversations',
        order: 117,
        path: '/settings/archived-conversations',
        icon: 'archive',
        labelKey: 'settings_nav_archived_conversations',
        label: '已归档对话',
        ...archived,
      },
    ]
    return {
      inject: ['slots', 'wework'],
      apply(ctx) {
        ctx.slots.inject('wework.settings.page', function* () {
          for (const page of pages) {
            yield ctx.wework.contributions.register(ctx, 'wework.settings.page', {
              ...page,
              module: 'plugins/wework-ui-core-settings.js',
            })
          }
        })
      },
    }
  },
})
