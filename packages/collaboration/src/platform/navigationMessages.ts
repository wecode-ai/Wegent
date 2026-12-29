// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

export const navigationMessages = {
  'zh-CN': {
    myWork: '我的工作',
    findIssues: '查找事项',
    frequentProjects: '常用项目',
    noPending: '暂时没有分给你的未完成事项。',
    noPendingHint: '分给你交付、把关或验收的事项会出现在这里。',
    noMatches: '没有符合筛选条件的事项。',
    noCompleted: '完成验收的结果会保留在这里。',
    noMatchesYet: '已加载的事项中没有符合条件的结果，可以继续加载。',
    newIssue: '新建事项',
    issueHint: '只填标题就能自己跟进，也可以交给同事或智能体。无需先建项目。',
    browseTemplates: '浏览流程模板',
    workflowHint: '把团队的重复工作交给 AI，先看看每步由谁负责、交付什么、如何验收。',
    projectWork: '项目任务',
    openComposer: '记录事项或创建任务',
    closeComposer: '收起创建区',
    previous: '上一页',
    next: '下一页',
  },
  en: {
    myWork: 'My work',
    findIssues: 'Find issues',
    frequentProjects: 'Favorite projects',
    noPending: 'No open issues are assigned to you.',
    noPendingHint: 'Issues assigned to you for delivery, review, or approval appear here.',
    noMatches: 'No issues match these filters.',
    noCompleted: 'Completed work will appear here after approval.',
    noMatchesYet: 'No matches in the issues loaded so far. Load more to keep looking.',
    newIssue: 'New issue',
    issueHint:
      'Start with a title. Track it yourself or assign it to a teammate or agent. No project needed.',
    browseTemplates: 'Browse workflows',
    workflowHint:
      'See how AI can handle recurring work for your team. Preview who does each step, what they deliver and how to review it.',
    projectWork: 'Project work',
    openComposer: 'Record an issue or create a task',
    closeComposer: 'Collapse the composer',
    previous: 'Previous page',
    next: 'Next page',
  },
} as const
