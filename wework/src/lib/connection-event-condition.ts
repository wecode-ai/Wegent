type Translate = (key: string, fallback: string) => string

/** Describe the actual predicate, rather than a separate model-authored promise. */
export function connectionEventCondition(match: unknown, t: Translate): string {
  if (match === null) return t('workbench.event_condition_any', '来源中的任意新事件')
  if (!match || typeof match !== 'object' || Array.isArray(match))
    return t('workbench.event_condition_unknown', '未提供等待条件')
  const labels: Record<string, string> = {
    statusCheckRollup: t('workbench.event_condition_checks', '检查结果'),
    headRefOid: t('workbench.event_condition_commit', '提交'),
    head_sha: t('workbench.event_condition_commit', '提交'),
    sha: t('workbench.event_condition_commit', '提交'),
    has_conflicts: t('workbench.event_condition_conflicts', '合并冲突'),
    detailed_merge_status: t('workbench.event_condition_mergeable', '合并状态'),
    headSha: t('workbench.event_condition_commit', '提交'),
    topicId: t('workbench.event_condition_resource', '目标'),
    eventType: t('workbench.event_condition_event', '事件'),
    status: t('workbench.event_condition_status', '状态'),
    state: t('workbench.event_condition_status', '状态'),
    id: t('workbench.event_condition_id', '编号'),
    run_attempt: t('workbench.event_condition_attempt', '运行次数'),
    mergeable: t('workbench.event_condition_mergeable', '合并状态'),
    mergeStateStatus: t('workbench.event_condition_merge_state', '合并门禁'),
    conclusion: t('workbench.event_condition_result', '结果'),
    ciSuccessTransition: t('workbench.event_condition_new_ci_success', '检查重新通过'),
  }
  const values: Record<string, string> = {
    CONFLICTING: t('workbench.event_condition_conflict', '存在冲突'),
    DIRTY: t('workbench.event_condition_conflict', '存在冲突'),
    ERROR: t('workbench.event_condition_error', '检查异常'),
    CLOSED: t('workbench.event_condition_closed', '已关闭'),
    MERGED: t('workbench.event_condition_merged', '已合并'),
    failed: t('workbench.event_condition_failure', '失败'),
    canceled: t('workbench.event_condition_cancelled', '已取消'),
    skipped: t('workbench.event_condition_skipped', '已跳过'),
    manual: t('workbench.event_condition_manual', '等待人工操作'),
    closed: t('workbench.event_condition_closed', '已关闭'),
    merged: t('workbench.event_condition_merged', '已合并'),
    conflict: t('workbench.event_condition_conflict', '存在冲突'),
    'tracked.pipeline': t('workbench.event_condition_pipeline', '流水线状态变化'),
    SUCCESS: t('workbench.event_condition_success', '通过'),
    FAILURE: t('workbench.event_condition_failure', '失败'),
    success: t('workbench.event_condition_success', '通过'),
    failure: t('workbench.event_condition_failure', '失败'),
    completed: t('workbench.event_condition_completed', '已完成'),
    cancelled: t('workbench.event_condition_cancelled', '已取消'),
    'tracked.status': t('workbench.event_condition_change', '资源状态变化'),
    'tracked.checks': t('workbench.event_condition_check_change', 'CI 检查状态变化'),
    'tracked.workflow_run': t('workbench.event_condition_workflow', '工作流状态变化'),
    'tracked.workflow_run_pr_conflict': t('workbench.event_condition_conflicts', '合并冲突'),
    'tracked.review_feedback': t('workbench.event_condition_review_feedback', '审查意见更新'),
  }
  const describe = (fields: Record<string, unknown>): string =>
    Object.entries(fields)
      .filter(([key]) => key.startsWith('/'))
      .map(([pointer, value]) => {
        const parts = pointer
          .split('/')
          .map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'))
        const name = pointer.includes('/statusCheckRollup/')
          ? labels.statusCheckRollup
          : (labels[parts.at(-1) ?? ''] ?? parts.at(-1))
        const text =
          typeof value === 'string'
            ? [
                'state',
                'status',
                'conclusion',
                'eventType',
                'mergeable',
                'mergeStateStatus',
                'detailed_merge_status',
              ].includes(parts.at(-1) ?? '')
              ? (values[value] ?? value)
              : value
            : JSON.stringify(value)
        return `${name}: ${text}`
      })
      .join(t('workbench.event_condition_and', ' 且 '))
  const fields = match as Record<string, unknown>
  const alternatives = Array.isArray(fields.$any)
    ? fields.$any.filter(
        (branch): branch is Record<string, unknown> =>
          Boolean(branch) && typeof branch === 'object' && !Array.isArray(branch)
      )
    : []
  const any = alternatives
    .map(branch => {
      const size = Object.keys(branch).length
      const summary = gitWaitSummary(branch, size, t)
      if (summary) return summary
      const excluded =
        branch.$not && typeof branch.$not === 'object'
          ? describe(branch.$not as Record<string, unknown>)
          : ''
      const text = [
        describe(branch),
        excluded && `${t('workbench.event_condition_except', '排除')} ${excluded}`,
      ]
        .filter(Boolean)
        .join(t('workbench.event_condition_and', ' 且 '))
      return size > 1 ? `(${text})` : text
    })
    .filter(Boolean)
    .join(t('workbench.event_condition_or', ' 或 '))
  const common = describe(fields)
  return (
    [any && `(${any})`, common].filter(Boolean).join(t('workbench.event_condition_and', ' 且 ')) ||
    t('workbench.event_condition_any', '来源中的任意新事件')
  )
}

// Only summarize exact preset branches so additional custom predicates stay visible.
function gitWaitSummary(
  branch: Record<string, unknown>,
  size: number,
  t: Translate
): string | undefined {
  const event = branch['/external/eventType']
  if (
    event === 'tracked.checks' &&
    size === 3 &&
    branch['/external/payload/status'] === 'completed'
  ) {
    switch (branch['/external/payload/conclusion']) {
      case 'failure':
        return t('workbench.event_condition_check_failed', 'CI 检查失败')
      case 'timed_out':
        return t('workbench.event_condition_check_timed_out', 'CI 检查超时')
      case 'action_required':
        return t('workbench.event_condition_check_action_required', 'CI 检查需要人工操作')
      case 'startup_failure':
        return t('workbench.event_condition_check_startup_failure', 'CI 检查启动失败')
    }
  }
  const excluded = branch.$not
  const identity = '/external/payload/ciFailureIdentity'
  if (
    event === 'tracked.status' &&
    size === 2 &&
    excluded &&
    typeof excluded === 'object' &&
    identity in excluded &&
    Object.keys(excluded).length === 1 &&
    typeof excluded[identity] === 'string' &&
    /^[a-f0-9]{64}$/i.test(excluded[identity])
  ) {
    return t(
      'workbench.event_condition_ignore_handled_failure',
      'CI 状态变化（忽略已处理的 CI 失败）'
    )
  }
  return undefined
}
