import {
  defaultQuickPhrases,
  type QuickPhraseEntry,
} from '@wegent/chat-core/composer-quick-phrases'
import type { CollaborationLocale, CollaborationTranslate } from '../i18n'

const defaults = new Map(defaultQuickPhrases.map(phrase => [phrase.id, phrase]))

// Localize untouched presets for display and insertion only. Reordering keeps the stored entries.
export function localizeQuickPhrase(
  phrase: QuickPhraseEntry,
  t: CollaborationTranslate
): QuickPhraseEntry {
  const preset = defaults.get(phrase.id)
  if (
    !preset ||
    phrase.title !== preset.title ||
    phrase.content !== preset.content ||
    phrase.mode !== preset.mode ||
    phrase.attachmentPaths?.length ||
    phrase.createdAt !== undefined
  )
    return phrase
  return {
    ...phrase,
    title: t(`workbench.${preset.id}-title`, preset.title),
    content: t(`workbench.${preset.id}-content`, preset.content),
  }
}

export const quickPhraseMessages: Record<CollaborationLocale, Readonly<Record<string, string>>> = {
  'zh-CN': {
    'workbench.default-summary-progress-title': '总结当前进展',
    'workbench.default-summary-progress-content': '总结目前完成的工作和下一步建议',
    'workbench.default-create-plan-title': '制定实施计划',
    'workbench.default-create-plan-content': '分析需求并制定详细的实施计划',
    'workbench.default-pursue-goal-title': '持续完成这个目标',
    'workbench.default-pursue-goal-content': '持续推进这个目标，直到真正完成',
    'workbench.quick_phrases': '快捷短语',
    'workbench.quick_phrases_search': '搜索快捷短语…',
    'workbench.quick_phrases_stash': '暂存区',
    'workbench.quick_phrase_stash_clear': '清空',
    'workbench.quick_phrase_stash_delete': '删除暂存项',
    'workbench.project_quick_phrases_title': '项目快捷短语',
    'workbench.quick_phrase_attachment_count': '{{count}} 个附件',
    'workbench.quick_phrase_message_count': '{{count}} 条消息',
    'workbench.quick_phrase_mode_normal': '普通',
    'workbench.quick_phrase_mode_plan': '计划模式',
    'workbench.quick_phrase_mode_goal': '目标模式',
    'workbench.global_quick_phrases_title': '全局快捷短语',
    'workbench.quick_phrases_empty': '没有匹配的快捷短语',
    'workbench.quick_phrases_manage': '管理快捷短语…',
    'workbench.quick_phrase_required': '标题和内容不能为空',
    'workbench.quick_phrase_add': '新增快捷短语',
    'workbench.quick_phrase_action': '{{action}}「{{title}}」',
    'workbench.quick_phrase_moved': '已将「{{title}}」移至第 {{position}} 位，共 {{total}} 条',
    'workbench.quick_phrase_empty_hint': '还没有快捷短语。点击“新增快捷短语”保存常用内容。',
    'workbench.move_up': '上移',
    'workbench.move_down': '下移',
    'workbench.edit': '编辑',
    'workbench.quick_phrase_delete_confirm': '删除这条快捷短语？',
    'workbench.delete': '删除',
    'workbench.quick_phrase_edit': '编辑快捷短语',
    'workbench.quick_phrase_title': '标题',
    'workbench.quick_phrase_content': '内容',
    'workbench.quick_phrase_mode': '使用模式',
    'common.cancel': '取消',
    'common.save': '保存',
  },
  en: {
    'workbench.default-summary-progress-title': 'Summarize progress',
    'workbench.default-summary-progress-content':
      'Summarize the work so far and suggest next steps.',
    'workbench.default-create-plan-title': 'Create a plan',
    'workbench.default-create-plan-content':
      'Analyze the requirements and create a detailed implementation plan.',
    'workbench.default-pursue-goal-title': 'Pursue this goal',
    'workbench.default-pursue-goal-content': 'Keep working toward this goal until it is complete.',
    'workbench.quick_phrases': 'Quick phrases',
    'workbench.quick_phrases_search': 'Search quick phrases…',
    'workbench.quick_phrases_stash': 'Stash',
    'workbench.quick_phrase_stash_clear': 'Clear',
    'workbench.quick_phrase_stash_delete': 'Delete stashed item',
    'workbench.project_quick_phrases_title': 'Project quick phrases',
    'workbench.quick_phrase_attachment_count': '{{count}} attachment',
    'workbench.quick_phrase_message_count': '{{count}} messages',
    'workbench.quick_phrase_mode_normal': 'Normal',
    'workbench.quick_phrase_mode_plan': 'Plan mode',
    'workbench.quick_phrase_mode_goal': 'Goal mode',
    'workbench.global_quick_phrases_title': 'Global quick phrases',
    'workbench.quick_phrases_empty': 'No matching quick phrases',
    'workbench.quick_phrases_manage': 'Manage quick phrases…',
    'workbench.quick_phrase_required': 'Title and content are required',
    'workbench.quick_phrase_add': 'Add quick phrase',
    'workbench.quick_phrase_action': '{{action}} “{{title}}”',
    'workbench.quick_phrase_moved': 'Moved “{{title}}” to position {{position}} of {{total}}.',
    'workbench.quick_phrase_empty_hint':
      'No quick phrases yet. Select “Add quick phrase” to save text you use often.',
    'workbench.move_up': 'Move up',
    'workbench.move_down': 'Move down',
    'workbench.edit': 'Edit',
    'workbench.quick_phrase_delete_confirm': 'Delete this quick phrase?',
    'workbench.delete': 'Delete',
    'workbench.quick_phrase_edit': 'Edit quick phrase',
    'workbench.quick_phrase_title': 'Title',
    'workbench.quick_phrase_content': 'Content',
    'workbench.quick_phrase_mode': 'Mode',
    'common.cancel': 'Cancel',
    'common.save': 'Save',
  },
}
