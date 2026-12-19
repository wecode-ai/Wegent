import { ISSUE_ASSIGNMENTS_CHANGED } from './issueAssignmentEvents'
import {
  subscribeProjectSpaceTaskBindingChanged,
  subscribeProjectSpaceTaskContextChanged,
} from './projectSpaceSelection'

export function subscribePersonalIssueTaskChanges(reload: () => void) {
  const stopBinding = subscribeProjectSpaceTaskBindingChanged(reload)
  const stopContext = subscribeProjectSpaceTaskContextChanged(reload)
  return () => {
    stopBinding()
    stopContext()
  }
}

export function subscribePersonalIssueChanges(reload: () => void) {
  const stopTaskChanges = subscribePersonalIssueTaskChanges(reload)
  window.addEventListener(ISSUE_ASSIGNMENTS_CHANGED, reload)
  return () => {
    window.removeEventListener(ISSUE_ASSIGNMENTS_CHANGED, reload)
    stopTaskChanges()
  }
}
