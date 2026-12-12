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

export interface TranscriptPageState {
  transcriptLoadingKey: string | null
  transcriptError: unknown
  transcriptHasMoreBefore: boolean
  transcriptBeforeCursor: string | null
  transcriptLoadingMoreBeforeKey: string | null
  transcriptFullContent: boolean
  loadedTranscriptRanges: LoadedTranscriptRange[]
  turnNavigation: RuntimeTurnNavigationItem[]
}
export interface PaneSessionState extends TranscriptPageState {
  codeCommentContexts: CodeCommentContext[]
  browserAnnotationCommand: BrowserAnnotationCommand | null
  localError: string | null
  answeredRequestUserInputIds: ReadonlySet<string>
  transcriptReloadVersion: number
  pendingGoalState: PendingRuntimeGoalState | null
  retainedRuntimeTaskLoadTarget: RuntimeTaskLoadTarget | null
  draftMessages: WorkbenchMessage[]
}
export type PaneSessionStateActions = {
  [Key in keyof PaneSessionState as `set${Capitalize<Key>}`]: (
    value: SetStateAction<PaneSessionState[Key]>
  ) => void
}
export function emptyTranscriptPage(loadingKey: string | null): TranscriptPageState {
  return {
    transcriptLoadingKey: loadingKey,
    transcriptError: null,
    transcriptHasMoreBefore: false,
    transcriptBeforeCursor: null,
    transcriptLoadingMoreBeforeKey: null,
    transcriptFullContent: false,
    loadedTranscriptRanges: [],
    turnNavigation: [],
  }
}
export function createPaneSessionState(
  currentRuntimeTask: RuntimeTaskAddress | null
): PaneSessionState {
  return {
    ...emptyTranscriptPage(
      currentRuntimeTask ? runtimeTaskLoadAddressKey(currentRuntimeTask) : null
    ),
    codeCommentContexts: [],
    browserAnnotationCommand: null,
    localError: null,
    answeredRequestUserInputIds: new Set(),
    transcriptReloadVersion: 0,
    pendingGoalState: null,
    retainedRuntimeTaskLoadTarget: (() =>
      currentRuntimeTask ? runtimeTaskLoadTargetFromAddress(currentRuntimeTask) : null)(),
    draftMessages: [],
  }
}
