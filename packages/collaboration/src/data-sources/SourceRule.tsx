import { memo, useState } from 'react'
import type { WorkspaceAutomationRule } from '../ports/SharedWorkspaceApi'
import { Button } from '../markdown/Button'
import { SelectField } from '../controls/SelectField'

export const SourceRule = memo(function SourceRule({
  loadRules,
  ruleId,
  zh,
  busy,
  onSelect,
}: {
  loadRules?: () => Promise<WorkspaceAutomationRule[]>
  ruleId?: string | null
  zh: boolean
  busy: boolean
  onSelect: (id?: string) => void
}) {
  const [rules, setRules] = useState<WorkspaceAutomationRule[]>()
  const [loadingRules, setLoadingRules] = useState(false)
  const [rulesFailed, setRulesFailed] = useState(false)
  async function chooseRule() {
    if (!loadRules) return
    setLoadingRules(true)
    setRulesFailed(false)
    try {
      const all = await loadRules()
      setRules(
        all.filter(
          rule => rule.enabled && rule.triggerType === 'event' && rule.eventType === 'task.created'
        )
      )
    } catch {
      setRulesFailed(true)
    } finally {
      setLoadingRules(false)
    }
  }
  if (!loadRules && !ruleId) return null
  return (
    <div className="space-y-2">
      {rules ? (
        <SelectField
          testId="source-rule"
          accessibleLabel={zh ? '建单自动化规则' : 'Issue creation rule'}
          value={ruleId || 'auto'}
          disabled={busy}
          options={[
            {
              value: 'auto',
              label: zh ? '按项目规则自动匹配' : 'Match project rules automatically',
            },
            ...(ruleId && !rules.some(r => r.id === ruleId)
              ? [
                  {
                    value: ruleId,
                    label: zh
                      ? '原规则已不可用，请重新选择'
                      : 'Previous rule unavailable. Select another.',
                    disabled: true,
                  },
                ]
              : []),
            ...rules.map(rule => ({
              value: rule.id,
              label: [rule.name, rule.targetName].filter(Boolean).join(' · '),
            })),
          ]}
          onChange={value => onSelect(value === 'auto' ? undefined : value)}
        />
      ) : (
        <div className="flex items-center gap-2">
          <span>
            {ruleId
              ? (zh ? '已指定规则' : 'Selected rule') + ' · ' + ruleId
              : zh
                ? '按项目规则自动匹配'
                : 'Match project rules automatically'}
          </span>
          {loadRules && (
            <Button
              type="button"
              variant="outline"
              disabled={busy || loadingRules}
              data-testid="source-rule-choose"
              onClick={() => void chooseRule()}
            >
              {loadingRules ? '…' : zh ? '选择已有规则' : 'Choose an existing rule'}
            </Button>
          )}
        </div>
      )}
      {rulesFailed && (
        <p role="alert">{zh ? '无法读取规则，请重试' : 'Could not load rules. Try again.'}</p>
      )}
      {rules?.length === 0 && (
        <p>
          {zh
            ? '可在项目的自动处理中创建并启用新建事项规则。'
            : 'Enable an issue creation rule in project automation.'}
        </p>
      )}
    </div>
  )
})
