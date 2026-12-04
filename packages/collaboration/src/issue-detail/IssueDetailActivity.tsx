import { localizeStandardStatusName } from '../i18n'
import { IssueStatusHistoryList } from './IssueHistoryLists'
import { memberNameById } from './issueEditorSupport'
import type { IssueDetailViewModel } from './IssueDetailMainView'

export function IssueDetailActivity({ model }: { model: IssueDetailViewModel }) {
  const { activityView, item, projectMembers, t, workspacePanel } = model
  if (!item) return null
  return (
    activityView ?? (
      <section data-testid="cloud-todo-detail-activity-rail-empty" className="task-detail-comments">
        <header className="task-detail-comments-head">
          <span className="font-semibold text-text-primary">{t('todo.activity', '动态')}</span>
        </header>
        <div className="task-detail-comments-list text-sm text-text-secondary">
          {workspacePanel &&
            item.status_history?.map((entry, index) => (
              <div
                key={`${entry.at}-${index}`}
                data-testid={`cloud-task-status-event-${index}`}
                className="border-b border-border/60 px-3 py-3"
              >
                <IssueStatusHistoryList
                  entries={[entry]}
                  startIndex={index}
                  memberName={userId => memberNameById(projectMembers, userId)}
                  labels={{
                    system: t('todo.status_history_system', '系统/机器人'),
                    unset: t('todo.status_history_unset', '未设置'),
                    initial: t('todo.status_history_initial', '初始状态'),
                    statusName: (id, name) => localizeStandardStatusName(id, name, t),
                    accept: t('todo.status_action_accept', '验收'),
                    action: trigger => t(`todo.status_action_${trigger}`, trigger),
                  }}
                />
              </div>
            ))}
          {t('todo.activity_unavailable', '动态服务当前不可用')}
        </div>
      </section>
    )
  )
}
