import { RuntimeTaskKeySet } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskKeySet'
import { type SetStateAction } from 'react'

import type { RuntimeTaskAddress, RuntimeTurnNavigationItem } from '@/types/api'

import type { WorkbenchMessage } from '@/types/workbench'
import type { CodeCommentContext } from '@/types/workspace-files'
import type { BrowserAnnotationCommand } from '@/types/browser-annotation'

import type {
  LoadedTranscriptRange,
  PendingRuntimeGoalState,
  RuntimeTaskLoadTarget,
} from './workbenchPaneSessionTypes'
import {
  runtimeTaskLoadTargetFromAddress,
  runtimeTaskLoadAddressKey,
} from './workbenchPaneSessionHelpers'

export interface PaneTranscriptState {
  transcriptLoadingKey: string | null
  transcriptError: unknown
  transcriptHasMoreBefore: boolean
  transcriptBeforeCursor: string | null
  transcriptLoadingMoreBeforeKey: string | null
  transcriptFullContent: boolean
  loadedTranscriptRanges: LoadedTranscriptRange[]
  turnNavigation: RuntimeTurnNavigationItem[]
}
export interface PaneSessionState extends PaneTranscriptState {
  codeCommentContexts: CodeCommentContext[]
  browserAnnotationCommand: BrowserAnnotationCommand | null
  localError: string | null
  answeredRequestUserInputIds: RuntimeTaskKeySet
  transcriptReloadVersion: number
  pendingGoalState: PendingRuntimeGoalState | null
  retainedRuntimeTaskLoadTarget: RuntimeTaskLoadTarget | null
  draftMessages: WorkbenchMessage[]
}
// A read-scope change must not notify the pane solely because both lists are empty.
export const EMPTY_TRANSCRIPT_PAGE = {
  transcriptHasMoreBefore: false,
  transcriptBeforeCursor: null,
  transcriptFullContent: false,
  loadedTranscriptRanges: [],
  turnNavigation: [],
}
export type PaneSessionStateActions = {
  [Key in keyof PaneSessionState as `set${Capitalize<Key>}`]: (
    value: SetStateAction<PaneSessionState[Key]>
  ) => void
}
export function createPaneSessionState(
  currentRuntimeTask: RuntimeTaskAddress | null
): PaneSessionState {
  return {
    codeCommentContexts: [],
    browserAnnotationCommand: null,
    localError: null,
    answeredRequestUserInputIds: new RuntimeTaskKeySet(),
    transcriptLoadingKey: (() =>
      currentRuntimeTask ? runtimeTaskLoadAddressKey(currentRuntimeTask) : null)(),
    transcriptError: null,
    transcriptReloadVersion: 0,
    ...EMPTY_TRANSCRIPT_PAGE,
    transcriptLoadingMoreBeforeKey: null,
    pendingGoalState: null,
    retainedRuntimeTaskLoadTarget: (() =>
      currentRuntimeTask ? runtimeTaskLoadTargetFromAddress(currentRuntimeTask) : null)(),
    draftMessages: [],
  }
}
