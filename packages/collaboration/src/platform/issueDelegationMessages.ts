// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

export const issueDelegationMessages = {
  'zh-CN': {
    backToAgents: '返回智能体',
    delegateTo: '委托给',
    delegate: '委托',
    unlinked: '不关联项目',
    independent: '改为独立事项',
    addPeople: '添加协作者',
    collaborators: '协作者',
    useExample: '填入示例',
    examplePrompt: (example: string) => `事项标题，例如「${example}」`,
    outline: '补充背景或期望的结果（可选）',
    contributors: '团队分工',
    replace: '更换负责人',
    inaccessible: '这位负责人当前不可用，请选择其他负责人。',
    projectDenied: '当前项目无法委托给这位负责人。请更换负责人，或改为独立事项。',
    projectUnavailable: '无法使用所选项目。请选择其他项目，或改为独立事项。',
    noOwner: '不指定负责人',
    saveDraft: '存草稿',
    draftHint: '事项和已选附件仅在当前会话保留。恢复草稿后请重新选择运行设置。',
    runtimeLoading: '正在加载设备和模型…',
    projectRuntimeLoading: '正在加载项目设备设置…',
    runtimeHint: '创建后，从事项详情启动任务时使用这些设置。',
    resumeDraft: '继续草稿',
    replaceDraft: '替换草稿',
    replacePrompt: '替换本次会话中的草稿？',
    replaceHint: '保存后，之前的草稿和已选附件将无法恢复。',
    later: '加入待开始',
  },
  en: {
    backToAgents: 'Back to agents',
    delegateTo: 'Delegate to',
    delegate: 'Delegate',
    unlinked: 'No project',
    independent: 'Make independent',
    addPeople: 'Add collaborators',
    collaborators: 'Collaborators',
    useExample: 'Use example',
    examplePrompt: (example: string) => `Title, e.g. “${example}”`,
    outline: 'Add context or the outcome you want (optional)',
    contributors: 'Team roles',
    replace: 'Change assignee',
    inaccessible: 'This assignee is unavailable. Choose another assignee.',
    projectDenied:
      'This assignee is unavailable in this project. Change the assignee or make the issue independent.',
    projectUnavailable:
      'This project is unavailable. Choose another project or make the issue independent.',
    noOwner: 'Leave unassigned',
    saveDraft: 'Save draft',
    draftHint:
      'The issue and selected files stay in this session only. Choose run settings again when you resume.',
    runtimeLoading: 'Loading device and model settings…',
    projectRuntimeLoading: 'Loading project device settings…',
    runtimeHint: 'These settings apply when you start a task from the new issue.',
    resumeDraft: 'Resume draft',
    replaceDraft: 'Replace draft',
    replacePrompt: 'Replace the saved draft for this session?',
    replaceHint: 'The previous draft and its file selections will be lost.',
    later: 'Add to pending',
  },
} as const

export type IssueDelegationMessages =
  (typeof issueDelegationMessages)[keyof typeof issueDelegationMessages]
