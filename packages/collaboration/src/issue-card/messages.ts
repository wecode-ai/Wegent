import type { CollaborationTranslate } from '../i18n'
import type { CollaborationIssueCardLabels } from './model'

export const boardCardMessages: Record<'zh-CN' | 'en', Record<string, string>> = {
  'zh-CN': {
    'todo.project_actions': '项目操作',
    'todo.current_conversation_goal': '当前会话目标',
    'todo.current_conversation_goal_loading': '正在加载会话目标…',
    'todo.current_conversation_goal_load_failed': '无法加载会话目标，请重试',
    'todo.view_task_progress_named': '查看进展：{{title}}',
    'todo.open_task_page_named': '打开任务页：{{title}}',
    'todo.task_progress_empty': '暂无任务进展详情',
    'todo.configure_execution_action': '去配置',
    'todo.configure_execution_for_item': '配置“{{title}}”的运行环境',
    'todo.task_progress_count': '{{count}} 个任务',
    'board.card.needs_configuration': '待配置',
    'board.card.execution_awaiting_approval': '等待批准执行',
    'board.card.execution_running': '运行中',
    'board.card.participation_agent': '智能体处理',
    'board.card.participation_stand_in': '助理处理',
    'board.card.participation_human': '等待{{name}}处理',
    'board.card.archive': '归档任务',
    'board.group.search': '搜索分组字段',
    'board.group.choose': '选择分组字段',
    'board.group.empty': '没有匹配字段',
    'board.card.assignee': '负责人',
    'board.card.created_at': '创建时间',
    'board.card.unassigned': '未指定',
    'board.card.priority.none': '普通',
    'board.card.priority.low': '低',
    'board.card.priority.medium': '中',
    'board.card.priority.high': '高',
    'board.card.priority.urgent': '紧急',
  },
  en: {
    'todo.project_actions': 'Project actions',
    'todo.current_conversation_goal': 'Current conversation goal',
    'todo.current_conversation_goal_loading': 'Loading conversation goal…',
    'todo.current_conversation_goal_load_failed':
      'Could not load the conversation goal. Try again.',
    'todo.view_task_progress_named': 'View progress: {{title}}',
    'todo.open_task_page_named': 'Open task page: {{title}}',
    'todo.task_progress_empty': 'No task progress details',
    'todo.configure_execution_action': 'Configure',
    'todo.configure_execution_for_item': 'Configure the runtime for “{{title}}”',
    'todo.task_progress_count': '{{count}} tasks',
    'board.card.needs_configuration': 'Needs configuration',
    'board.card.execution_awaiting_approval': 'Awaiting approval to run',
    'board.card.execution_running': 'Running',
    'board.card.participation_agent': 'Agent handling',
    'board.card.participation_stand_in': 'Stand-in handling',
    'board.card.participation_human': 'Waiting for {{name}}',
    'board.card.archive': 'Archive task',
    'board.group.search': 'Search grouping fields',
    'board.group.choose': 'Choose grouping field',
    'board.group.empty': 'No matching fields',
    'board.card.assignee': 'Assignee',
    'board.card.created_at': 'Created',
    'board.card.unassigned': 'Unassigned',
    'board.card.priority.none': 'Normal',
    'board.card.priority.low': 'Low',
    'board.card.priority.medium': 'Medium',
    'board.card.priority.high': 'High',
    'board.card.priority.urgent': 'Urgent',
  },
}
export function createIssueBoardCardLabels(
  t: CollaborationTranslate
): CollaborationIssueCardLabels {
  return {
    participation: {
      agent: t('board.card.participation_agent'),
      standIn: t('board.card.participation_stand_in'),
      human: name => t('board.card.participation_human', undefined, { name }),
    },
    statuses: Object.fromEntries(
      ['inbox', 'pending', 'in_progress', 'in_review', 'completed'].map(status => [
        status,
        t(`todo.status_${status}`),
      ])
    ),
    assignee: t('board.card.assignee'),
    createdAt: t('board.card.created_at'),
    unassigned: t('board.card.unassigned'),
    priority: {
      none: t('board.card.priority.none'),
      low: t('board.card.priority.low'),
      medium: t('board.card.priority.medium'),
      high: t('board.card.priority.high'),
      urgent: t('board.card.priority.urgent'),
    },
  }
}
