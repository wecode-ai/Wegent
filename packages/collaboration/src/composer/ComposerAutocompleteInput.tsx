import { insertComposerReference } from './insertComposerReference'
import {
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useImperativeHandle,
  useSyncExternalStore,
} from 'react'
import { ComposerPredictionStatus } from './ComposerPredictionStatus'
import { ComposerPredictionContext } from './ComposerPredictionContext'
import type { LocalDeviceApp, LocalDeviceSkill } from '@wegent/chat-core/runtime-composer-catalog'
import type { UnifiedModel } from '@wegent/chat-core/models'
import type {
  ComposerAutocompleteInputProps,
  ComposerCatalogCommand as SlashCommand,
  ComposerExternalMentionCandidate,
} from './composerAutocompleteInputTypes'
import type { ComposerMentionCandidate as Candidate } from './composerMentionCandidates'
import { matchesMentionQuery } from './composerMentionCandidates'
import { createComposerMentionRows, indexMentionRows, mentionRowKey } from './composerMentionRows'
import { executionMentionOptions } from './composerExecutionMentions'
import {
  createComposerActionCommands,
  createSkillSlashCommands,
  createPluginSlashCommands,
} from './composerCatalogCommands'
import {
  modelCatalogIndex,
  modelCompatibilityDisabledMessage,
} from '../controls/model-selector-utils'
import { useComposerCatalog } from './useComposerCatalog'
import { createComposerCatalogStore } from './createComposerCatalogStore'
import { useComposerTransfers } from './useComposerTransfers'
import { useComposerLinkEditing } from './useComposerLinkEditing'
import { ComposerErrorBanner } from './ComposerErrorBanner'
import { useComposerInputEvents } from './useComposerInputEvents'
import { ComposerAutocompletePopup } from './ComposerAutocompletePopup'
import {
  ComposerProseMirrorEditor,
  type ComposerEditorHandle,
  type ComposerEditorSnapshot,
} from './ComposerProseMirrorEditor'
import {
  resolveComposerAutocompleteTrigger,
  findStandaloneTrigger,
  filterSlashCommands as filterSharedSlashCommands,
  hasDraftTextForSlashCommands,
  parseCloudProjectScopeQuery,
  type ComposerTextTrigger,
} from './composerAutocomplete'
import { registerComposerMentionIcon, replaceComposerMentionTrigger } from './composerMentions'
import { SlashCommandMenu } from './SlashCommandMenu'
import { SlashModelMenu } from './SlashModelMenu'
import { modelSelectionKey, supportsPersistentMode } from '../controls/model-ui'
import { LinkEditPopover } from './LinkEditPopover'
import {
  ComposerMentionMenu,
  type MentionMenuRow as SharedMentionMenuRow,
} from './ComposerMentionMenu'
import { useWorkspaceMentionSearch } from './useWorkspaceMentionSearch'
import { useComposerMentionCandidates } from './useComposerMentionCandidates'
import { ComposerPluginIcon } from './ComposerPluginIcon'
import {
  createComposerAutocompleteState,
  createComposerEditorValuePort,
} from './composerAutocompleteState'
import { selectComposerMentionRow } from './selectComposerMentionRow'
import { useScrollRequest } from '../dom-events'
const EMPTY_EVENTS = {}
const EMPTY_OPTIONS: never[] = []
const noAppLogo = () => ({ url: null, contrastPad: false, source: 'none' })
const defaultAppIcon = (command: SlashCommand) => (
  <ComposerPluginIcon
    name={command.title}
    logo={{
      url: command.iconUrl ?? null,
      contrastPad: Boolean(command.iconContrastPad),
      source: 'provided',
    }}
    className="plugin-icon-slot h-6 w-6 rounded-md"
    testId={`slash-command-icon-${command.testId}`}
  />
)
export function ComposerAutocompleteInput<Project = unknown, Conversation = unknown>({
  value,
  onChange,
  trackPositions,
  onBlur,
  onCompositionStart,
  onCompositionEnd,
  onSubmit,
  canSend,
  disabled,
  placeholder,
  testId = 'chat-message-input',
  predictionStatusTarget,
  rows,
  textareaRef,
  className,
  ariaLabel,
  scrollContainerClassName,
  nativeEmptyCaret = false,
  skillMenuClassName = 'w-[min(28rem,calc(100vw-2rem))]',
  slashMenuClassName = skillMenuClassName,
  alignSlashMenuToComposer = false,
  disableAutocomplete = false,
  hidden = false,
  onKeyDown,
  onPasteFiles,
  onPendingPathTransfer,
  onOpenSkillFile,
  workspaceTarget,
  workspaceFileApi,
  cloudMentionSource,
  getConversationMentionCandidates,
  getExecutionMentionCatalog,
  externalMentionCandidates = EMPTY_OPTIONS,
  mentionScope = 'all',
  cloudProjectCandidates = EMPTY_OPTIONS,
  cloudSpaceEnabled = false,
  onSelectCloudProject,
  onSelectExternalMention,
  onActivateMention,
  onListLocalSkills,
  onListLocalApps,
  models = [],
  selectedModel,
  selectedModelOptions = {},
  planModeActive = false,
  onSetPlanMode,
  swarmModeActive = false,
  onSetSwarmMode,
  onSetGoal,
  onSelectPersistentModel,
  onDraw,
  onSelectModel,
  onOpenModelSelector,
  modelSelectorOpen = false,
  onBlockedModelSelect,
  isModelSelectionReady = true,
  sendKey = 'enter',
  followUpBehavior = 'queue',
  isStreaming = false,
  ref,
  translate: t,
  appsStore: hostAppsStore,
  catalogEvents = EMPTY_EVENTS,
  createAppComparator,
  resolveAppLogo = noAppLogo,
  onSelectApp,
  onOpenMarketplace,
  renderAppIcon = defaultAppIcon,
  onOpenMentionPlugin,
  onOpenMentionReference,
  onPickWorkspacePaths,
  contributedMentionCandidates = EMPTY_OPTIONS,
  contributedSlashCommands = [],
  autocompleteState: hostAutocompleteState,
  onExecuteCommand,
  Bindings,
  debug,
  editorServices,
  transferServices,
}: ComposerAutocompleteInputProps<Project, Conversation>) {
  const prediction = useContext(ComposerPredictionContext)
  const [ownAutocompleteState] = useState(() => createComposerAutocompleteState(value))
  const autocompleteState = hostAutocompleteState ?? ownAutocompleteState
  const menuState = useSyncExternalStore(
    autocompleteState.subscribe,
    autocompleteState.getSnapshot,
    autocompleteState.getSnapshot
  )
  const hasDraft = Boolean(menuState.editorValue.trim())
  const {
    activeMenu,
    modelMenu,
    modelQuery,
    modelSelectedIndex,
    cloudProjectsOpen,
    executionCatalog,
    executionMentionScope,
  } = menuState
  const showSlashMenu = activeMenu?.kind === 'slash'
  const catalog =
    isModelSelectionReady && onSelectPersistentModel && models.length
      ? modelCatalogIndex(models)
      : undefined
  const menuModels = modelMenu === 'persistent' ? catalog?.persistentModels : models
  const selectMenuModel = modelMenu === 'persistent' ? onSelectPersistentModel : onSelectModel
  const modelMenuOpen = Boolean(
    modelMenu && isModelSelectionReady && selectMenuModel && menuModels?.length
  )
  const {
    setActiveMenu,
    setSelectedIndex,
    setModelMenu,
    setModelQuery,
    setModelSelectedIndex,
    setCloudProjectsOpen,
  } = autocompleteState
  type ComposerMentionCandidate = Candidate<Project, Conversation>
  type MentionMenuRow = SharedMentionMenuRow<
    ComposerMentionCandidate,
    ComposerExternalMentionCandidate
  >
  const [ownAppsStore] = useState(() => createComposerCatalogStore<LocalDeviceApp>())
  const [actionError, setActionError] = useState<string | null>(null)
  const filterSlashCommands = useCallback(
    (commands: SlashCommand[], query: string, hasDraft: boolean) => {
      const compare = createAppComparator?.()
      return filterSharedSlashCommands(
        commands,
        query,
        hasDraft,
        compare ? (left, right) => compare(left.app!, right.app!) : undefined
      )
    },
    [createAppComparator]
  )
  const menuRef = useRef<HTMLDivElement>(null)
  const [popupAnchor, setPopupAnchor] = useState<HTMLDivElement | null>(null)
  const editorRef = useRef<ComposerEditorHandle | null>(null)
  const valueRef = useMemo(
    () => createComposerEditorValuePort(editorRef, autocompleteState),
    [autocompleteState]
  )
  const isCatalogMenuOpen = useCallback(() => {
    const active = autocompleteState.getSnapshot().activeMenu
    return (
      active?.kind === 'slash' ||
      active?.kind === 'mention' ||
      (active?.kind === 'skill' && Boolean(onListLocalSkills || onListLocalApps))
    )
  }, [autocompleteState, onListLocalSkills, onListLocalApps])
  const {
    skills,
    apps,
    loading,
    loadError,
    appsLoading,
    appsLoadError,
    loadLocalMentions,
    retryLocalMentions,
  } = useComposerCatalog({
    onListLocalSkills,
    onListLocalApps,
    appsStore: hostAppsStore ?? ownAppsStore,
    events: catalogEvents,
    isMenuOpen: isCatalogMenuOpen,
  })
  const canPickNativeWorkspacePaths = Boolean(onPickWorkspacePaths && onPasteFiles)

  // The `@项目空间:keyword` scope syntax drills straight into the cloud project
  // list without clicking the menu entry, matching the other mention flows.
  const cloudProjectScopeLabels = useMemo(
    () => [
      t('workbench.mention_cloud_project_space', '项目空间'),
      '项目空间',
      'project space',
      'project-space',
    ],
    [t]
  )
  const cloudProjectScopeKeyword =
    activeMenu?.kind === 'mention'
      ? parseCloudProjectScopeQuery(activeMenu.trigger.query, cloudProjectScopeLabels)
      : null
  const cloudProjectScopeActive = cloudSpaceEnabled && cloudProjectScopeKeyword !== null
  const showReferences = activeMenu?.kind === 'mention' && mentionScope === 'all'
  const searchReferences =
    showReferences && !executionMentionScope && !cloudProjectsOpen && !cloudProjectScopeActive
  const conversationMentionCandidates = useMemo(
    () => (showReferences ? getConversationMentionCandidates?.() : undefined),
    [getConversationMentionCandidates, showReferences]
  )
  const {
    appCandidates,
    skillCandidates,
    conversations,
    cloudRows,
    filteredSkillCandidates,
    cloudLoading,
    cloudFailed,
  } = useComposerMentionCandidates(
    apps,
    skills,
    !executionMentionScope && (activeMenu?.kind === 'skill' || activeMenu?.kind === 'mention')
      ? activeMenu.trigger.query
      : '',
    searchReferences ? cloudMentionSource : undefined,
    conversationMentionCandidates,
    t,
    createAppComparator
  )

  const filteredExternalMentionCandidates = useMemo(() => {
    if (activeMenu?.kind !== 'mention') return []
    const query = activeMenu.trigger.query.trim().toLocaleLowerCase()
    const external =
      typeof externalMentionCandidates === 'function'
        ? externalMentionCandidates(query)
        : externalMentionCandidates
    const candidates =
      mentionScope === 'external'
        ? external.filter(candidate =>
            activeMenu.symbol === '#' ? candidate.type === 'issue' : candidate.type !== 'issue'
          )
        : external
    if (!query || typeof externalMentionCandidates === 'function') return candidates
    return candidates.filter(candidate =>
      [candidate.title, ...(candidate.searchAliases ?? [])].some(value =>
        value.toLocaleLowerCase().includes(query)
      )
    )
  }, [activeMenu, externalMentionCandidates, mentionScope])

  const workspaceSearch = useWorkspaceMentionSearch(
    searchReferences ? activeMenu.trigger.query : '',
    workspaceTarget,
    workspaceFileApi
  )

  const filteredCloudProjectCandidates = useMemo(
    () =>
      cloudProjectScopeActive
        ? cloudProjectCandidates.filter(candidate =>
            matchesMentionQuery(candidate, cloudProjectScopeKeyword ?? '')
          )
        : cloudProjectCandidates,
    [cloudProjectCandidates, cloudProjectScopeActive, cloudProjectScopeKeyword]
  )
  // The direct cloud space reference inserted by the `项目空间` row. Selecting it
  // never binds a project; it just tags the message with the generic
  // `cloud://projects` capability reference.
  const cloudSpaceDirectReference = `[$${t('workbench.mention_cloud_project_space', '项目空间')}](cloud://projects)`

  const canOpenSlashModelMenu =
    isModelSelectionReady && Boolean(onOpenModelSelector || (onSelectModel && models.length > 0))
  const openSlashModelMenu = useCallback(() => {
    if (onOpenModelSelector) {
      onOpenModelSelector()
      return
    }
    setModelMenu('all')
  }, [onOpenModelSelector, setModelMenu])
  const enablePersistent = useMemo(() => {
    if (!onSelectPersistentModel || !catalog?.persistentModels.length) return
    const current = selectedModel && catalog.byKey.get(modelSelectionKey(selectedModel))
    return current && !current.compatibilityDisabled && supportsPersistentMode(current)
      ? () => onSelectPersistentModel(current)
      : () => setModelMenu('persistent')
  }, [onSelectPersistentModel, catalog, selectedModel, setModelMenu])
  const closeSlashModelMenu = useCallback(
    (focusTextarea = false) => {
      setModelMenu(null)
      if (focusTextarea) {
        window.requestAnimationFrame(() => {
          textareaRef.current?.focus()
        })
      }
    },
    [textareaRef, setModelMenu]
  )

  const showSlashCommands = showSlashMenu && !modelMenuOpen
  const slashAnchor = useMemo(
    () =>
      showSlashCommands && alignSlashMenuToComposer
        ? popupAnchor?.closest<HTMLElement>('[data-composer-menu-anchor]')
        : null,
    [showSlashCommands, alignSlashMenuToComposer, popupAnchor]
  )
  const slashCommands = useMemo<SlashCommand[]>(() => {
    if (!showSlashMenu) return []
    const translate = (key: string, fallback?: string) => t(key, fallback ?? key)
    return [
      ...createComposerActionCommands({
        translate,
        planModeActive,
        onSetPlanMode,
        swarmModeActive,
        onSetSwarmMode,
        onSetGoal,
        onEnablePersistent: enablePersistent,
        onOpenModels: canOpenSlashModelMenu ? openSlashModelMenu : undefined,
      }),
      ...contributedSlashCommands,
      ...createPluginSlashCommands(appCandidates, {
        translate,
        resolveLogo: resolveAppLogo,
        onOpenMarketplace,
      }),
      ...createSkillSlashCommands(skillCandidates, translate),
    ]
  }, [
    showSlashMenu,
    t,
    planModeActive,
    onSetPlanMode,
    swarmModeActive,
    onSetSwarmMode,
    onSetGoal,
    enablePersistent,
    canOpenSlashModelMenu,
    openSlashModelMenu,
    contributedSlashCommands,
    appCandidates,
    resolveAppLogo,
    onOpenMarketplace,
    skillCandidates,
  ])

  const filteredSlashCommands = useMemo(() => {
    if (activeMenu?.kind !== 'slash') return []
    return filterSlashCommands(
      slashCommands,
      activeMenu.trigger.query,
      hasDraftTextForSlashCommands(value)
    )
  }, [activeMenu, slashCommands, value, filterSlashCommands])

  const showSkillMenu =
    (activeMenu?.kind === 'skill' || activeMenu?.kind === 'mention') &&
    (activeMenu.kind === 'mention' || Boolean(onListLocalSkills) || Boolean(onListLocalApps))
  const executionRows = useMemo<MentionMenuRow[]>(
    () =>
      mentionScope === 'all' &&
      getExecutionMentionCatalog &&
      activeMenu?.kind === 'mention' &&
      ((!cloudProjectsOpen && !cloudProjectScopeActive) || executionMentionScope)
        ? executionMentionOptions(
            executionCatalog,
            executionMentionScope,
            activeMenu.trigger.query,
            t
          ).map(option => ({ kind: 'execution', option }))
        : [],
    [
      activeMenu,
      cloudProjectsOpen,
      cloudProjectScopeActive,
      executionCatalog,
      executionMentionScope,
      getExecutionMentionCatalog,
      mentionScope,
      t,
    ]
  )
  // Late cloud responses only change the groups between the two local sections.
  const [leadingRows, trailingRows] = useMemo<[MentionMenuRow[], MentionMenuRow[]?]>(() => {
    if (executionMentionScope) return [executionRows]
    if (mentionScope === 'external') {
      return [
        filteredExternalMentionCandidates.map(candidate => ({
          kind: 'external' as const,
          candidate,
        })),
      ]
    }
    return createComposerMentionRows<ComposerMentionCandidate, ComposerExternalMentionCandidate>({
      open: showSkillMenu,
      mode: activeMenu?.kind,
      query: activeMenu?.trigger.query ?? '',
      skillCandidates: filteredSkillCandidates,
      conversations,
      contributedCandidates: contributedMentionCandidates,
      externalCandidates: filteredExternalMentionCandidates,
      cloudProjectsOpen,
      cloudProjectScopeActive,
      cloudSpaceEnabled,
      cloudProjectCandidates,
      filteredCloudProjectCandidates,
      canSetGoal: Boolean(onSetGoal),
      canSetPlanMode: Boolean(onSetPlanMode),
      canDraw: Boolean(onDraw),
      planModeActive,
      workspaceMatches: workspaceSearch.matches,
    })
  }, [
    mentionScope,
    activeMenu,
    executionMentionScope,
    executionRows,
    cloudProjectCandidates,
    cloudProjectScopeActive,
    cloudProjectsOpen,
    cloudSpaceEnabled,
    contributedMentionCandidates,
    filteredCloudProjectCandidates,
    filteredExternalMentionCandidates,
    conversations,
    filteredSkillCandidates,
    onSetGoal,
    onSetPlanMode,
    onDraw,
    planModeActive,
    showSkillMenu,
    workspaceSearch.matches,
  ])
  const mentionMenuRows = useMemo(() => {
    if (executionMentionScope || mentionScope === 'external') return indexMentionRows([leadingRows])
    return indexMentionRows(
      trailingRows
        ? [leadingRows, ...cloudRows, trailingRows, executionRows]
        : [executionRows, leadingRows]
    )
  }, [cloudRows, executionMentionScope, executionRows, leadingRows, mentionScope, trailingRows])
  const activeOptionCount = showSkillMenu
    ? mentionMenuRows.length
    : showSlashMenu
      ? filteredSlashCommands.length
      : 0
  const scope = cloudMentionSource?.scope
  const readHighlight = useCallback(() => {
    const { selectedIndex, selectedKey, selectedScope } = autocompleteState.getSnapshot()
    if (showSkillMenu && selectedKey)
      return selectedScope === scope ? (mentionMenuRows.position(selectedKey) ?? 0) : 0
    return Math.min(selectedIndex, Math.max(activeOptionCount - 1, 0))
  }, [activeOptionCount, autocompleteState, mentionMenuRows, scope, showSkillMenu])
  const highlight = useCallback(
    (index: number) => {
      const row = showSkillMenu ? mentionMenuRows.at(index) : undefined
      setSelectedIndex(index, row && mentionRowKey(row), scope)
    },
    [mentionMenuRows, scope, setSelectedIndex, showSkillMenu]
  )
  const highlightedIndex = readHighlight()
  const showCatalog = searchReferences || activeMenu?.kind === 'skill'
  const hasMentionLoadError = showCatalog && (loadError || appsLoadError)
  const isMentionLoading = showCatalog && (loading || appsLoading)
  const hasMentionSlashCommands = skillCandidates.length + appCandidates.length > 0
  const hasSlashMentionLoadError =
    !hasMentionSlashCommands && ((Boolean(onListLocalSkills) && loadError) || appsLoadError)
  const isSlashMentionLoading =
    !hasMentionSlashCommands && ((Boolean(onListLocalSkills) && loading) || appsLoading)

  useScrollRequest(
    menuRef,
    '[role="option"][aria-selected="true"]',
    `${activeOptionCount}:${highlightedIndex}:${showSkillMenu}:${showSlashMenu}`,
    { enabled: showSkillMenu || showSlashMenu }
  )
  const closeAutocompleteMenu = autocompleteState.close

  useImperativeHandle(
    ref,
    () => ({
      get element() {
        return editorRef.current?.element ?? null
      },
      focus: () => {
        autocompleteState.requestFocus()
        editorRef.current?.focus()
      },
      getValue: () => editorRef.current?.getSnapshot().value ?? valueRef.current,
      applyExternalInsertion: (before, anchor, references) =>
        editorRef.current?.applyExternalInsertion(before, anchor, references),
      captureInsertion: () => editorRef.current?.captureInsertion() ?? null,
      insertReference: reference => {
        const editor = editorRef.current
        if (!editor) return
        const next = insertComposerReference(editor.getSnapshot(), reference)
        editor.setValue(next.value, next.cursor)
        closeAutocompleteMenu()
        if (mentionScope === 'external' && /(?:^|\s)[@#]$/.test(reference)) {
          const symbol = reference.endsWith('#') ? '#' : '@'
          const trigger = findStandaloneTrigger(next.value, next.cursor, symbol, 'mention')
          if (trigger) setActiveMenu({ kind: 'mention', trigger, symbol })
        }
      },
      setValue: (nextValue, selectionOffset = nextValue.length) => {
        autocompleteState.restoreValue(nextValue)
        editorRef.current?.setValue(nextValue, selectionOffset)
      },
    }),
    [autocompleteState, closeAutocompleteMenu, mentionScope, setActiveMenu, valueRef]
  )

  const moveHighlightedIndex = useCallback(
    (delta: number) => {
      if (activeOptionCount <= 0) return false
      highlight(Math.max(0, Math.min(readHighlight() + delta, activeOptionCount - 1)))
      return true
    },
    [activeOptionCount, highlight, readHighlight]
  )

  const updateAutocompleteTrigger = useCallback(
    (snapshot?: ComposerEditorSnapshot) => {
      const editor = editorRef.current
      const current = snapshot ?? editor?.getSnapshot()
      if (!current) return
      autocompleteState.setEditorValue(editor?.element ? editor.getSnapshot().value : current.value)
      if (disableAutocomplete) return
      if (autocompleteState.isRestored(current.value)) return
      autocompleteState.clearRestoredValue()

      const previousMenu = autocompleteState.getSnapshot().activeMenu
      const { nextTrigger: resolvedTrigger, triggerUnchanged } = resolveComposerAutocompleteTrigger(
        current,
        previousMenu,
        Boolean(onListLocalSkills),
        cloudProjectScopeLabels,
        mentionScope === 'external'
      )
      const nextTrigger =
        mentionScope === 'external' && resolvedTrigger?.kind !== 'mention' ? null : resolvedTrigger

      setActiveMenu(
        nextTrigger
          ? {
              kind: nextTrigger.kind,
              trigger: nextTrigger,
              symbol: current.value[nextTrigger.start],
            }
          : null
      )
      if (nextTrigger) {
        setModelMenu(null)
        if (!triggerUnchanged) {
          setSelectedIndex(0)
          setCloudProjectsOpen(false)
          const scope = autocompleteState.getSnapshot().executionMentionScope
          if (scope?.page) autocompleteState.setExecutionMentionScope({ ...scope, page: 0 })
        }
      }
      if (
        mentionScope === 'all' &&
        nextTrigger &&
        (nextTrigger.kind !== previousMenu?.kind ||
          nextTrigger.start !== previousMenu.trigger.start) &&
        (nextTrigger.kind === 'skill' ||
          nextTrigger.kind === 'mention' ||
          onListLocalSkills ||
          onListLocalApps)
      ) {
        loadLocalMentions()
      }
    },
    [
      loadLocalMentions,
      onListLocalApps,
      onListLocalSkills,
      disableAutocomplete,
      mentionScope,
      autocompleteState,
      cloudProjectScopeLabels,
      setActiveMenu,
      setCloudProjectsOpen,
      setModelMenu,
      setSelectedIndex,
    ]
  )

  const commitEditorValue = useCallback(
    (nextValue: string, nextCursor: number) => {
      const editor = editorRef.current
      if (editor) {
        editor.setValue(nextValue, nextCursor)
      } else {
        onChange(nextValue)
      }
      // A later edit may open another picker before this frame runs.
      window.requestAnimationFrame(() => updateAutocompleteTrigger())
    },
    [onChange, updateAutocompleteTrigger]
  )

  const selectMentionCandidate = useCallback(
    (
      candidate: ComposerMentionCandidate | { kind: 'execution'; reference: string },
      explicitTrigger?: ComposerTextTrigger | null
    ) => {
      const trigger = explicitTrigger ?? autocompleteState.getSnapshot().activeMenu?.trigger
      const editor = editorRef.current
      if (!trigger || !editor) return false

      const snapshot = editor.getSnapshot()
      if (candidate.kind === 'app') {
        const logo = resolveAppLogo(candidate.app)
        if (logo.source === 'provided' && logo.url) {
          registerComposerMentionIcon(candidate.reference, {
            url: logo.url,
            contrastPad: logo.contrastPad,
          })
        }
      }
      const triggerEnd = trigger.start + 1 + trigger.query.length
      const replacement = replaceComposerMentionTrigger(
        snapshot.value,
        candidate.reference,
        trigger.start,
        Math.max(snapshot.selectionEnd, triggerEnd)
      )

      commitEditorValue(replacement.value, replacement.cursor)
      if (candidate.kind === 'app') {
        onSelectApp?.(candidate.title, candidate.app)
      }
      closeAutocompleteMenu()
      textareaRef.current?.focus()
      editor.focus()
      return true
    },
    [
      resolveAppLogo,
      onSelectApp,
      closeAutocompleteMenu,
      commitEditorValue,
      textareaRef,
      autocompleteState,
    ]
  )

  const selectSkill = useCallback(
    (skill: LocalDeviceSkill, explicitTrigger?: ComposerTextTrigger | null) => {
      const skillCandidate = skillCandidates.find(candidate => candidate.skill.name === skill.name)
      return skillCandidate ? selectMentionCandidate(skillCandidate, explicitTrigger) : false
    },
    [selectMentionCandidate, skillCandidates]
  )

  const selectSlashCommand = useCallback(
    (command: SlashCommand, explicitTrigger?: ComposerTextTrigger | null) => {
      setActionError(null)
      if (command.skill) return selectSkill(command.skill, explicitTrigger)
      if (command.app) {
        const appCandidate = appCandidates.find(candidate => candidate.app.id === command.app?.id)
        return appCandidate ? selectMentionCandidate(appCandidate, explicitTrigger) : false
      }

      const currentMenu = autocompleteState.getSnapshot().activeMenu
      const trigger =
        explicitTrigger ?? (currentMenu?.kind === 'slash' ? currentMenu.trigger : null)
      const editor = editorRef.current
      if (!trigger || !editor) return false

      const snapshot = editor.getSnapshot()
      const inserted = command.insertText ?? ''
      const nextValue =
        snapshot.value.slice(0, trigger.start) +
        inserted +
        snapshot.value.slice(snapshot.selectionEnd)
      const nextCursor = trigger.start + inserted.length

      commitEditorValue(nextValue, nextCursor)
      closeAutocompleteMenu()
      if (command.extensionCommand) {
        const composer = {
          focus: () => editor.focus(),
          getValue: () => editor.getSnapshot().value,
          insertText: (text: string) => {
            const current = editor.getSnapshot()
            const inserted =
              current.value.slice(0, current.selectionStart) +
              text +
              current.value.slice(current.selectionEnd)
            commitEditorValue(inserted, current.selectionStart + text.length)
            editor.focus()
          },
          setValue: (next: string, selectionOffset = next.length) => {
            commitEditorValue(next, selectionOffset)
            editor.focus()
          },
        }
        void onExecuteCommand?.(command.extensionCommand, composer).catch(error => {
          setActionError(error instanceof Error ? error.message : String(error))
        })
      } else {
        command.onSelect?.()
      }
      textareaRef.current?.focus()
      editor.focus()
      return true
    },
    [
      appCandidates,
      closeAutocompleteMenu,
      commitEditorValue,
      selectMentionCandidate,
      selectSkill,
      onExecuteCommand,
      textareaRef,
      autocompleteState,
    ]
  )

  const selectMentionMenuRow = useCallback(
    (row: MentionMenuRow, explicitTrigger?: ComposerTextTrigger) => {
      if (row.kind === 'execution') {
        const current = autocompleteState.getSnapshot()
        const menu = current.activeMenu
        const editor = editorRef.current
        if (menu?.kind !== 'mention' || !editor) return false
        const { action } = row.option
        const { trigger } = menu
        if (action !== 'back' && 'createReference' in action) {
          return selectMentionCandidate(
            { kind: 'execution', reference: action.createReference() },
            trigger
          )
        }
        const { value, selectionEnd } = editor.getSnapshot()
        const end = Math.max(selectionEnd, trigger.start + 1 + trigger.query.length)
        const scope = current.executionMentionScope
        if (action !== 'back' && 'page' in action) {
          if (!scope) return false
          autocompleteState.setExecutionMentionScope({
            ...scope,
            page: action.page,
          })
          setSelectedIndex(1)
          return true
        }
        const query = action === 'back' ? (scope?.previousQuery ?? '') : ''
        const start = trigger.start + 1
        autocompleteState.setExecutionMentionScope(
          action === 'back'
            ? (scope?.previous ?? null)
            : {
                view: action.view,
                previous: scope,
                previousQuery: trigger.query,
                previousIndex: readHighlight(),
                page: 0,
              },
          current.executionCatalog ?? getExecutionMentionCatalog?.()
        )
        setActiveMenu({ ...menu, trigger: { ...trigger, query } })
        setSelectedIndex(action === 'back' ? (scope?.previousIndex ?? 0) : 1)
        commitEditorValue(value.slice(0, start) + query + value.slice(end), start + query.length)
        editor.focus()
        return true
      }
      return selectComposerMentionRow(row, explicitTrigger, {
        editorRef,
        autocompleteState,
        canPickNativeWorkspacePaths,
        closeAutocompleteMenu,
        cloudSpaceDirectReference,
        commitEditorValue,
        onSelectCloudProject,
        onSelectExternalMention,
        onSetGoal,
        onSetPlanMode,
        onDraw,
        selectMentionCandidate,
        workspaceTarget,
        onPickWorkspacePaths,
        onPendingPathTransfer,
        onPasteFiles,
        setActionError,
      })
    },
    [
      canPickNativeWorkspacePaths,
      closeAutocompleteMenu,
      cloudSpaceDirectReference,
      commitEditorValue,
      getExecutionMentionCatalog,
      readHighlight,
      onSelectCloudProject,
      onSelectExternalMention,
      onSetGoal,
      onSetPlanMode,
      onDraw,
      selectMentionCandidate,
      workspaceTarget,
      onPickWorkspacePaths,
      onPendingPathTransfer,
      onPasteFiles,
      autocompleteState,
      setActiveMenu,
      setSelectedIndex,
    ]
  )
  const dismissMentionMenu = useCallback(
    (back: boolean) => {
      const first = mentionMenuRows.at(0)
      if (
        back &&
        autocompleteState.getSnapshot().executionMentionScope &&
        first?.kind === 'execution'
      ) {
        selectMentionMenuRow(first)
      } else {
        closeAutocompleteMenu()
      }
    },
    [autocompleteState, closeAutocompleteMenu, mentionMenuRows, selectMentionMenuRow]
  )

  const selectHighlightedMention = useCallback(() => {
    const row = mentionMenuRows.at(readHighlight())
    return row ? selectMentionMenuRow(row) : false
  }, [mentionMenuRows, selectMentionMenuRow, readHighlight])

  const handleMentionRowClick = useCallback(
    (index: number) => {
      const row = mentionMenuRows.at(index)
      if (!row) return
      setSelectedIndex(index)
      selectMentionMenuRow(row, activeMenu?.trigger)
    },
    [activeMenu?.trigger, mentionMenuRows, selectMentionMenuRow, setSelectedIndex]
  )

  const selectHighlightedSlashCommand = useCallback(() => {
    const editor = editorRef.current
    if (!editor) return false
    const snapshot = editor.getSnapshot()
    const currentSlashTrigger = findStandaloneTrigger(
      snapshot.value,
      snapshot.selectionOffset,
      '/',
      'slash'
    )
    const commands = currentSlashTrigger
      ? filterSlashCommands(
          slashCommands,
          currentSlashTrigger.query,
          hasDraftTextForSlashCommands(snapshot.value)
        )
      : filteredSlashCommands
    const command =
      commands[
        Math.min(autocompleteState.getSnapshot().selectedIndex, Math.max(activeOptionCount - 1, 0))
      ] ?? commands[0]
    if (!command || command.enabled === false) return false
    return selectSlashCommand(command, currentSlashTrigger)
  }, [
    filteredSlashCommands,
    selectSlashCommand,
    slashCommands,
    filterSlashCommands,
    activeOptionCount,
    autocompleteState,
  ])

  const confirmHighlightedMenuSelection = useCallback(() => {
    if (showSkillMenu) return selectHighlightedMention()
    if (showSlashMenu) return selectHighlightedSlashCommand()
    return false
  }, [selectHighlightedMention, selectHighlightedSlashCommand, showSkillMenu, showSlashMenu])

  const getModelCompatibilityDisabledMessage = useCallback(
    (model: UnifiedModel) =>
      model.compatibilityDisabled
        ? modelCompatibilityDisabledMessage(model.compatibilityDisabledReason, (key, fallback) =>
            t(key, fallback)
          )
        : undefined,
    [t]
  )

  const selectSlashModel = useCallback(
    (model: UnifiedModel) => {
      selectMenuModel?.(model)
      closeSlashModelMenu(true)
    },
    [closeSlashModelMenu, selectMenuModel]
  )

  const {
    handleCompositionStart,
    handleCompositionEnd,
    handleKeyUp,
    handleBlur,
    handleEditorSnapshot,
    handleEditorBeforeInput,
    handleEditorKeyDown,
  } = useComposerInputEvents({
    editorRef,
    valueRef,
    onSubmit,
    canSend,
    sendKey,
    isStreaming,
    followUpBehavior,
    onKeyDown,
    onBlur,
    onCompositionStart,
    onCompositionEnd,
    onKeyUp: event => {
      if (event.key === 'Escape') return
      autocompleteState.clearRestoredValue()
      updateAutocompleteTrigger()
    },
    onSnapshotChange: updateAutocompleteTrigger,
    debug,
    autocomplete: {
      isOpen: () => showSkillMenu || showSlashMenu,
      optionCount: () => activeOptionCount,
      move: moveHighlightedIndex,
      close: () => dismissMentionMenu(true),
      confirm: confirmHighlightedMenuSelection,
      debugDetails: () => ({
        showSkillMenu: showSkillMenu,
        showSlashMenu: showSlashMenu,
        highlightedIndex: readHighlight(),
        activeOptionCount: activeOptionCount,
      }),
    },
  })

  const {
    editingLink,
    editingLinkAnchor,
    editComposerLink,
    closeComposerLink,
    changeComposerLink,
    removeComposerLink,
  } = useComposerLinkEditing(editorRef, commitEditorValue)

  const { handlePaste, handleDrop, transferError } = useComposerTransfers({
    editorRef,
    commitEditorValue,
    disabled,
    onPasteFiles,
    onPendingPathTransfer,
    services: transferServices,
  })

  const predictionHidden =
    hasDraft ||
    disabled ||
    isStreaming ||
    showSkillMenu ||
    showSlashMenu ||
    modelMenuOpen ||
    modelSelectorOpen

  return (
    <div ref={setPopupAnchor} hidden={hidden} className="relative min-w-0 flex-1 w-full">
      <ComposerErrorBanner error={transferError || actionError} />
      {Bindings && (
        <Bindings
          value={value}
          valueRef={valueRef}
          editorRef={editorRef}
          textareaRef={textareaRef}
          commitEditorValue={commitEditorValue}
          closeAutocompleteMenu={closeAutocompleteMenu}
        />
      )}
      <ComposerProseMirrorEditor
        key="composer-editor-multiline-paste-v3"
        ref={editorRef}
        value={value}
        trackPositions={trackPositions}
        onChange={(nextValue, mapPosition) => {
          autocompleteState.setEditorValue(nextValue)
          if (mapPosition) onChange(nextValue, mapPosition)
          else onChange(nextValue)
        }}
        onSnapshotChange={handleEditorSnapshot}
        onKeyDown={handleEditorKeyDown}
        onBeforeInput={handleEditorBeforeInput}
        onKeyUp={handleKeyUp}
        onCompositionStart={handleCompositionStart}
        onCompositionEnd={handleCompositionEnd}
        onBlur={handleBlur}
        onPaste={handlePaste}
        onDrop={handleDrop}
        onOpenMentionFile={onOpenSkillFile}
        onOpenMentionPlugin={onOpenMentionPlugin}
        onActivateMention={onActivateMention}
        onOpenMentionReference={onOpenMentionReference}
        onEditComposerLink={editComposerLink}
        onClick={() => {
          autocompleteState.clearRestoredValue()
          updateAutocompleteTrigger()
        }}
        onFocus={() => updateAutocompleteTrigger()}
        onReady={() => {
          if (autocompleteState.shouldFocusWhenReady()) {
            editorRef.current?.focus()
          }
        }}
        disabled={disabled}
        prediction={predictionHidden ? null : prediction}
        placeholder={placeholder}
        ariaLabel={ariaLabel}
        testId={testId}
        rows={rows}
        textareaRef={textareaRef}
        className={className}
        scrollContainerClassName={scrollContainerClassName}
        services={editorServices}
        nativeEmptyCaret={nativeEmptyCaret}
      />
      <ComposerPredictionStatus
        target={predictionStatusTarget}
        hidden={predictionHidden}
        testId={testId}
        onAccept={text => {
          editorRef.current?.setValue(text)
          editorRef.current?.focus()
        }}
      />
      {!hidden && (showSkillMenu || showSlashMenu || modelMenuOpen) && (
        <ComposerAutocompletePopup
          anchor={slashAnchor ?? popupAnchor}
          editorRef={textareaRef}
          label={
            modelMenuOpen ? t('workbench.search_models') : t('workbench.slash_command_menu_title')
          }
          className={[
            slashAnchor
              ? 'w-[var(--anchor-width)]'
              : showSlashCommands
                ? slashMenuClassName
                : skillMenuClassName,
            modelMenuOpen
              ? 'max-h-[min(20rem,var(--available-height))] scroll-pt-9 max-md:scroll-pt-11'
              : 'max-h-[min(17rem,var(--available-height))]',
          ].join(' ')}
          onClose={restoreEditor => {
            if (modelMenuOpen) closeSlashModelMenu(restoreEditor)
            else dismissMentionMenu(restoreEditor)
          }}
        >
          {showSkillMenu && (
            <ComposerMentionMenu
              translate={t}
              menuRef={menuRef}
              rows={mentionMenuRows}
              selectedIndex={highlightedIndex}
              className=""
              mentionMode={activeMenu?.kind === 'mention'}
              projectSpaceScope={cloudProjectsOpen || cloudProjectScopeActive}
              executionScopeLabel={
                executionMentionScope?.view
                  ? typeof executionMentionScope.view === 'object'
                    ? executionCatalog?.device.get(executionMentionScope.view.deviceId)?.name
                    : executionMentionScope.view === 'devices'
                      ? t('workbench.online_devices', 'Online devices')
                      : t('workbench.mention_device_projects', 'Device projects')
                  : undefined
              }
              showExecutionEmpty={
                Boolean(executionMentionScope) &&
                executionRows.every(
                  row => row.kind === 'execution' && ['back', 'use-device'].includes(row.option.id)
                )
              }
              loading={isMentionLoading || workspaceSearch.loading || cloudLoading}
              error={hasMentionLoadError || workspaceSearch.error || cloudFailed}
              canBrowseFiles={canPickNativeWorkspacePaths}
              onRetry={() => {
                if (cloudFailed) cloudMentionSource?.retryFailed()
                if (workspaceSearch.error) workspaceSearch.retry()
                if (hasMentionLoadError) retryLocalMentions()
              }}
              onHighlight={highlight}
              onSelect={handleMentionRowClick}
            />
          )}
          {showSlashMenu && (
            <div ref={menuRef}>
              <SlashCommandMenu
                renderAppIcon={renderAppIcon}
                commands={filteredSlashCommands}
                selectedIndex={highlightedIndex}
                className=""
                title={t('workbench.slash_command_menu_title')}
                noResultsLabel={t('workbench.no_slash_commands')}
                loadingSkills={isSlashMentionLoading}
                skillLoadError={hasSlashMentionLoadError}
                skillGroupLabel={t('workbench.slash_command_group_skills')}
                skillLoadingLabel={t('workbench.loading_slash_command_skills')}
                skillLoadErrorLabel={t('workbench.slash_command_skills_error')}
                skillRetryLabel={t('workbench.retry_local_skills')}
                onSelectCommand={command => selectSlashCommand(command, activeMenu?.trigger)}
                onHighlightCommand={setSelectedIndex}
                onRetrySkills={retryLocalMentions}
              />
            </div>
          )}
          {modelMenuOpen && menuModels && (
            <>
              <SlashModelMenu
                translate={t}
                models={menuModels}
                selectedModel={selectedModel ?? null}
                selectedModelOptions={selectedModelOptions}
                query={modelQuery}
                selectedIndex={modelSelectedIndex}
                className=""
                searchPlaceholder={t('workbench.search_models')}
                noResultsLabel={t('workbench.no_models')}
                onQueryChange={setModelQuery}
                onSelectedIndexChange={setModelSelectedIndex}
                onSelectModel={selectSlashModel}
                onBlockedModelSelect={onBlockedModelSelect}
                onClose={() => closeSlashModelMenu(true)}
                getCompatibilityDisabledMessage={getModelCompatibilityDisabledMessage}
              />
            </>
          )}
        </ComposerAutocompletePopup>
      )}
      {!hidden && editingLink && (
        <LinkEditPopover
          key={`${editingLink.url}-${editingLink.label}`}
          payload={{ url: editingLink.url, label: editingLink.label }}
          anchor={editingLinkAnchor}
          onClose={closeComposerLink}
          onChange={changeComposerLink}
          onRemove={removeComposerLink}
        />
      )}
    </div>
  )
}
