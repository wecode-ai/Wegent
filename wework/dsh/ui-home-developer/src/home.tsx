import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Blocks, Bot, Bug, ChevronLeft, Compass, GitPullRequest } from 'lucide-react'
import { useState, type ReactNode } from 'react'

export interface TaskSuggestion {
  id: string
  labelKey: string
  fallbackLabel: string
  promptKey: string
  fallbackPrompt: string
}

export interface TaskSuggestionCategory {
  id: string
  labelKey: string
  fallbackLabel: string
  tone: 'blue' | 'purple' | 'green' | 'orange'
  suggestions: TaskSuggestion[]
}

interface DeveloperHomeProps {
  heading: ReactNode
  onSelectSuggestion: (prompt: string) => void
  showWorkbenchBackground?: boolean
}

const CATEGORY_ICONS = {
  blue: Compass,
  purple: Blocks,
  green: GitPullRequest,
  orange: Bug,
}

const CATEGORY_TONES = {
  blue: 'text-[#0285FF]',
  purple: 'text-[#924FF7]',
  green: 'text-[#04B84C]',
  orange: 'text-[#FB6A22]',
}

const TASK_SUGGESTION_CATEGORIES: TaskSuggestionCategory[] = [
  {
    id: 'explore',
    labelKey: 'workbench.task_suggestions.explore.label',
    fallbackLabel: '探索并理解代码',
    tone: 'blue',
    suggestions: [
      ['feature', '探索一个功能', '探索一个功能 '],
      ['implementation', '探索实现方案', '探索一项功能的实现方案 '],
      ['architecture', '比较架构方案', '探索并比较架构方案 '],
      ['api', '探索并记录 API', '探索并记录一个 API '],
    ].map(([id, fallbackLabel, fallbackPrompt]) => ({
      id,
      labelKey: `workbench.task_suggestions.explore.${id}`,
      fallbackLabel,
      promptKey: `workbench.task_suggestions.explore.${id}_prompt`,
      fallbackPrompt,
    })),
  },
  {
    id: 'build',
    labelKey: 'workbench.task_suggestions.build.label',
    fallbackLabel: '构建新功能、应用或工具',
    tone: 'purple',
    suggestions: [
      ['feature', '构建功能', '构建一项功能 '],
      ['ui', '构建 UI 更改', '构建 UI 更改 '],
      ['prototype', '构建原型', '构建一个原型 '],
      ['tool', '构建内部工具', '构建一个内部工具 '],
    ].map(([id, fallbackLabel, fallbackPrompt]) => ({
      id,
      labelKey: `workbench.task_suggestions.build.${id}`,
      fallbackLabel,
      promptKey: `workbench.task_suggestions.build.${id}_prompt`,
      fallbackPrompt,
    })),
  },
  {
    id: 'review',
    labelKey: 'workbench.task_suggestions.review.label',
    fallbackLabel: '审查代码并提出修改建议',
    tone: 'green',
    suggestions: [
      ['changes', '审查我的更改', '审查我的更改并提出修改建议 '],
      ['pull_request', '审查 Pull Request', '审查一个 Pull Request '],
      ['coverage', '审查测试覆盖率', '审查测试覆盖率并补充缺失测试 '],
      ['refactor', '审查并重构代码', '审查并重构代码 '],
    ].map(([id, fallbackLabel, fallbackPrompt]) => ({
      id,
      labelKey: `workbench.task_suggestions.review.${id}`,
      fallbackLabel,
      promptKey: `workbench.task_suggestions.review.${id}_prompt`,
      fallbackPrompt,
    })),
  },
  {
    id: 'fix',
    labelKey: 'workbench.task_suggestions.fix.label',
    fallbackLabel: '修复问题和失败',
    tone: 'orange',
    suggestions: [
      ['bug', '修复 bug', '修复一个 bug '],
      ['tests', '修复失败测试', '修复失败的测试 '],
      ['ci', '修复 CI', '修复 CI 失败 '],
      ['conflicts', '修复合并冲突', '修复合并冲突 '],
    ].map(([id, fallbackLabel, fallbackPrompt]) => ({
      id,
      labelKey: `workbench.task_suggestions.fix.${id}`,
      fallbackLabel,
      promptKey: `workbench.task_suggestions.fix.${id}_prompt`,
      fallbackPrompt,
    })),
  },
]

export default function DeveloperHome({
  heading,
  onSelectSuggestion,
  showWorkbenchBackground = false,
}: DeveloperHomeProps) {
  const { t } = useTranslation('common')
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null)
  const selectedCategory = TASK_SUGGESTION_CATEGORIES.find(
    category => category.id === selectedCategoryId
  )

  return (
    <div className="mx-auto flex w-[min(46rem,calc(100%_-_2rem))] min-w-0 flex-col items-center">
      <Bot className="mb-3 h-9 w-9 md:mb-5 text-text-muted/55" aria-hidden="true" />
      <div className="mb-5 md:mb-9">{heading}</div>

      {selectedCategory ? (
        <div className="w-full" data-testid="task-suggestion-list">
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="task-suggestions-back-button"
            onClick={() => setSelectedCategoryId(null)}
            className="mb-2 flex h-8 items-center gap-1.5 rounded-lg px-2 text-sm font-medium leading-[18px] text-text-secondary hover:bg-muted hover:text-text-primary focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary/30"
          >
            <ChevronLeft className="h-4 w-4" />
            {t('workbench.task_suggestions.back', '返回全部建议')}
          </ControlButton>
          <div className="grid grid-cols-2 gap-2">
            {selectedCategory.suggestions.map(suggestion => (
              <ControlButton
                variant="unstyled"
                key={suggestion.id}
                type="button"
                data-testid={`task-suggestion-${selectedCategory.id}-${suggestion.id}`}
                onClick={() =>
                  onSelectSuggestion(t(suggestion.promptKey, suggestion.fallbackPrompt))
                }
                className={cn(
                  'flex min-h-11 items-center rounded-xl border border-border/70 px-4 text-left text-sm font-medium leading-[18px] text-text-secondary transition-[background-color,color,transform] hover:text-text-primary focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary/30 active:scale-[0.99]',
                  showWorkbenchBackground
                    ? 'bg-background/15 hover:bg-background/30'
                    : 'bg-background/50 hover:bg-muted'
                )}
              >
                {t(suggestion.labelKey, suggestion.fallbackLabel)}
              </ControlButton>
            ))}
          </div>
        </div>
      ) : (
        <div className="w-full">
          <div
            data-testid="task-suggestion-categories"
            className="grid gap-2 md:gap-3"
            style={{
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(10rem, 100%), 1fr))',
            }}
          >
            {TASK_SUGGESTION_CATEGORIES.map(category => {
              const Icon = CATEGORY_ICONS[category.tone]
              return (
                <ControlButton
                  variant="unstyled"
                  key={category.id}
                  type="button"
                  data-testid={`task-suggestion-category-${category.id}`}
                  onClick={() => setSelectedCategoryId(category.id)}
                  className={cn(
                    'group flex min-h-11 items-center gap-2 rounded-2xl px-4 py-2 text-left md:min-h-[104px] md:flex-col md:items-stretch md:justify-between md:py-3 transition-[background-color,box-shadow,transform] focus-visible:outline-none keyboard:focus-visible:ring-1 keyboard:focus-visible:ring-[#339CFF] active:scale-[0.99]',
                    showWorkbenchBackground
                      ? 'border border-border/45 bg-transparent shadow-none ring-0 hover:bg-background/30'
                      : 'border-0 bg-background shadow-[0_2px_4px_-1px_rgba(0,0,0,0.08)] ring-[0.5px] ring-black/10 hover:bg-muted dark:ring-white/10'
                  )}
                >
                  <Icon className={cn('h-4 w-4', CATEGORY_TONES[category.tone])} />
                  <span className="text-sm font-medium leading-5 text-text-primary">
                    {t(category.labelKey, category.fallbackLabel)}
                  </span>
                </ControlButton>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
