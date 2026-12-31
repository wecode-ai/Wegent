import { useWorkbenchHeaderVisible } from '@/components/topnav/workspaceTabPortalOwnership'
import { PersonalIssuesView as SharedPersonalIssuesView } from '@wegent/collaboration/platform'
import type { ComponentProps } from 'react'
import { useTranslation } from '@/hooks/useTranslation'
import { useIsDesktop } from '@/hooks/useIsDesktop'
import { useMyWorkHeaderSlot } from './useMyWorkHeaderSlot'
import { IndependentIssueDialog } from './IssueEditorViews'
import { useIndependentIssues } from './independentIssuesContext'
import { PersonalHomeIssueActivity } from './PersonalHomeIssueActivity'
import { subscribePersonalIssueChanges } from './personalIssueChanges'

export function PersonalIssuesView(
  props: Omit<
    ComponentProps<typeof SharedPersonalIssuesView>,
    | 'independent'
    | 'language'
    | 'translate'
    | 'renderIndependentIssue'
    | 'renderActivity'
    | 'subscribeChanges'
    | 'workbenchHeaderSlot'
  >
) {
  const { t, i18n } = useTranslation('common')
  const independent = useIndependentIssues()
  const isDesktop = useIsDesktop(1024)
  const headerVisible = useWorkbenchHeaderVisible('board', props.active)
  const workbenchHeaderSlot = useMyWorkHeaderSlot(isDesktop, headerVisible)
  return (
    <SharedPersonalIssuesView
      {...props}
      workbenchHeaderSlot={workbenchHeaderSlot}
      independent={independent}
      language={i18n.language}
      translate={t}
      renderActivity={activity => <PersonalHomeIssueActivity {...activity} />}
      subscribeChanges={subscribePersonalIssueChanges}
      renderIndependentIssue={drawer =>
        independent?.api ? (
          <IndependentIssueDialog
            key={drawer.issueId}
            {...drawer}
            api={independent.api}
            collaborationApi={independent.collaborationApi}
            userId={independent.userId}
            presentation="embedded"
          />
        ) : null
      }
    />
  )
}
