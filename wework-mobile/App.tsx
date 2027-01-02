import {
  runtimeProjectUiId,
  runtimeProjectWorkKey,
} from '../packages/chat-core/src/runtime-project'
import { isPhoneLocalDeviceId } from '@/services/localRuntime'
import { ArchivedConversationsScreen } from '@/components/ArchivedConversationsScreen'
import { indexProjectWorkspaces, projectWorkspaceKey, taskAddress } from '@/domain/work'
import { StatusBar } from 'expo-status-bar'
import {
  NavigationContainer,
  type NavigationContainerRef,
  type NavigatorScreenParams,
} from '@react-navigation/native'
import { createNativeStackNavigator } from '@react-navigation/native-stack'
import {
  type ComponentProps,
  lazy,
  Suspense,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { ActivityIndicator, Keyboard, StyleSheet, useColorScheme } from 'react-native'
import type { ConversationItem } from '@/types/runtime'
import type { ReportIssueTarget } from '@/services/assistantReport'
import { KeyboardProvider } from 'react-native-keyboard-controller'
import { Dialog, PaperProvider, Portal, Snackbar, Text, useTheme } from 'react-native-paper'
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context'

import { useWegentAuth } from '@/auth/useWegentAuth'
import type { WegentAuthState } from '@/auth/useWegentAuth'
import { ConversationListScreen } from '@/components/ConversationListScreen'
import { WorkbenchWorkspace } from '@/components/WorkbenchWorkspace'
import { DraftContext, createDrafts } from '@/components/collaboration/drafts'
import { CollaborationServiceContext } from '@/components/workspaceContext'
import type { Collaboration, createCollaboration } from '@/services/collaboration'
import { MobileWorkbenchTabs } from '@/components/MobileWorkbenchTabs'
import { WorkbenchAppsScreen } from '@/components/WorkbenchTabPages'
import { MobileAssistantWorkspace } from '@/components/MobileAssistantWorkspace'
import { AssistantSessionProvider } from '@/components/AssistantSession'
import { AssistantConversationRoute } from '@/components/AssistantConversationRoute'
import { ConversationScreen } from '@/components/ConversationScreen'
import { ModelPickerScreen } from '@/components/ModelPickerDialog'
import { ProjectDialog } from '@/components/ProjectDialog'
import { FilePreviewProvider } from '@/components/files/FilePreviewProvider'
import { useMobileRuntime } from '@/hooks/useMobileRuntime'
import { useTaskNotifications } from '@/hooks/useTaskNotifications'
import { backendAccountScope } from '@/services/backendConfig'
import { useLocalRuntime } from '@/hooks/useLocalRuntime'
import {
  SettingsScreen,
  LocalExecutionScreen,
  BackendLoginScreen,
} from '@/components/SettingsScreen'
import {
  PhoneModelsScreen,
  PhoneModelEditorScreen,
  CodexAccountScreen,
} from '@/components/PhoneModelsScreen'
import { PhoneStandaloneModelEditorScreen } from '@/components/PhoneStandaloneModelEditorScreen'
import { PhoneProviderScreen } from '@/components/PhoneProviderScreen'
import { PhoneProviderEditorScreen } from '@/components/PhoneProviderEditorScreen'
import { PhoneToolsScreen } from '@/components/PhoneToolsScreen'
import { phoneLocalModels } from '@/services/phoneLocalModels'
import { useMobileDiagnostics } from '@/hooks/useMobileDiagnostics'
import { darkTheme, lightTheme } from '@/theme'
import { NativeErrorAlert } from '@/components/errors/NativeErrorAlert'
import { PrivacyPolicyScreen } from '@/components/PrivacyPolicyScreen'
import { beginMobileDiagnostic } from '@/services/mobileDiagnostics'
import { OutputCopyContext, type RecordOutputCopy } from '@/telemetry/outputCopyContext'
import { mobileTelemetry } from '@/telemetry/mobileTelemetry'
import { parseMobileScreen } from '@/telemetry/events'
import { mobileStartupElapsedMs } from '@/telemetry/startup'
import { useMobileTelemetryRuntime } from '@/telemetry/useMobileTelemetry'
import { useMobileTaskTelemetry } from '@/telemetry/useMobileTaskTelemetry'
import { TelemetryConsentDialog } from '@/components/TelemetryConsentDialog'

type SettingsStackParamList = {
  settingsHome: undefined
  localExecution: undefined
  localTools: { section: 'skills' | 'environment' | 'mcp' }
  localModels: undefined
  provider: { providerId: string }
  providerEditor: { providerId?: string } | undefined
  modelEditor: { providerId: string; modelId?: string }
  standaloneModelEditor: { modelId?: string } | undefined
  codexAccount: undefined
  backendLogin: undefined
  privacyPolicy: undefined
}

type RuntimeStackParamList = {
  conversationList: undefined
  archives: undefined
  conversation: undefined
  assistantConversation: { entry: string }
  assistantIssue: ReportIssueTarget
  modelPicker: undefined
  settings: NavigatorScreenParams<SettingsStackParamList> | undefined
}

const RuntimeStack = createNativeStackNavigator<RuntimeStackParamList>()
const CollaborationWorkspace = lazy(
  () => import('@/components/collaboration/CollaborationWorkspace')
)
const SettingsStack = createNativeStackNavigator<SettingsStackParamList>()

function activeRouteName(
  state: { index?: number; routes?: Array<{ name?: string; state?: unknown }> } | undefined
): string | undefined {
  let current = state
  while (current?.routes?.length) {
    const route = current.routes[current.index ?? current.routes.length - 1]
    if (!route) return undefined
    if (route.state && typeof route.state === 'object') {
      current = route.state as typeof state
      continue
    }
    return route.name
  }
  return undefined
}

const conversationTransition = {
  animation: 'slide_from_right',
  animationMatchesGesture: true,
  gestureDirection: 'horizontal',
  gestureEnabled: true,
} as const
const mountDiagnostic = beginMobileDiagnostic('app-mount')

const recordOutputCopy: RecordOutputCopy = outputKind =>
  mobileTelemetry.track('mobile_ai_output_copied', { output_kind: outputKind })

export default function App() {
  useMobileDiagnostics()
  const telemetry = useMobileTelemetryRuntime()
  useEffect(() => {
    mountDiagnostic.complete()
    mobileTelemetry.recordStartup(mobileStartupElapsedMs())
  }, [])
  const auth = useWegentAuth()
  const colorScheme = useColorScheme()
  const theme = colorScheme === 'dark' ? darkTheme : lightTheme

  return (
    <SafeAreaProvider>
      <KeyboardProvider>
        <PaperProvider theme={theme}>
          <StatusBar style={colorScheme === 'dark' ? 'light' : 'dark'} />
          <OutputCopyContext.Provider value={recordOutputCopy}>
            <RuntimeApplication auth={auth} />
          </OutputCopyContext.Provider>
          {telemetry.ready && telemetry.available && !telemetry.asked && (
            <TelemetryConsentDialog
              snapshot={telemetry}
              onChoose={enabled => mobileTelemetry.choose(enabled)}
            />
          )}
        </PaperProvider>
      </KeyboardProvider>
    </SafeAreaProvider>
  )
}

function RuntimeApplication({ auth }: { auth: WegentAuthState }) {
  const config = auth.config
  const userId = auth.user?.id ?? 0
  const assistantScope = config ? `${config.apiBaseUrl}\0${userId}` : 'local'
  const devicePinScope = config ? backendAccountScope(config, userId) : 'local'
  const userLabel = auth.user?.full_name || auth.user?.user_name || ''
  const local = useLocalRuntime()
  const runtime = useMobileRuntime(
    config,
    userId,
    local.runtime ? { runtime: local.runtime, models: phoneLocalModels } : undefined,
    auth.user?.preferences?.follow_up_behavior
  )
  const accountScope = JSON.stringify([config?.apiBaseUrl, userId, local.runtime?.accountScope])
  const { api } = runtime
  const phone = local.runtime
  const [drafts] = useState(createDrafts)
  const draftContext = useMemo(
    () => ({ drafts, backend: devicePinScope, phone: phone?.accountScope }),
    [drafts, devicePinScope, phone?.accountScope]
  )
  const collaboration = useMemo(() => {
    let service: Collaboration | undefined
    const get = (create: typeof createCollaboration) =>
      (service ??= create(
        userId ? api.collaborationTransport() : null,
        phone,
        userId,
        userLabel,
        api
      ))
    return { get, invalidate: (store: 'local' | 'backend') => service?.invalidateProjects(store) }
  }, [accountScope, api, phone, userId, userLabel])
  const phoneReady = local.status.state === 'running'
  useLayoutEffect(() => {
    if (!phoneReady) collaboration.invalidate('local')
  }, [collaboration, phoneReady])
  useLayoutEffect(() => {
    if (!runtime.cloudConnected) collaboration.invalidate('backend')
  }, [collaboration, runtime.cloudConnected])
  useMobileTaskTelemetry({
    signals: runtime.pendingSignals,
    work: runtime.work,
    taskRunningByKey: runtime.taskRunningByKey,
    devices: runtime.devices,
  })
  const refreshLocal = useCallback(async () => {
    await runtime.loadLocalModels()
  }, [runtime.loadLocalModels])
  const theme = useTheme()
  const [projectVisible, setProjectVisible] = useState(false)
  const [projectNotice, setProjectNotice] = useState('')
  const insets = useSafeAreaInsets()
  const [search, setSearch] = useState('')
  const [conversationEntryRevision, setConversationEntryRevision] = useState(0)
  const conversationEntryRevisionRef = useRef(conversationEntryRevision)
  const [composerFocusRequest, setComposerFocusRequest] = useState(0)
  const pendingComposerFocus = useRef<number | null>(null)
  const clearComposerFocus = useCallback(() => {
    pendingComposerFocus.current = null
    setComposerFocusRequest(0)
  }, [])
  const handleComposerFocus = useCallback((request: number) => {
    setComposerFocusRequest(current => (current === request ? 0 : current))
  }, [])
  const enterConversation = useCallback(() => {
    clearComposerFocus()
    conversationEntryRevisionRef.current += 1
    setConversationEntryRevision(conversationEntryRevisionRef.current)
    return conversationEntryRevisionRef.current
  }, [clearComposerFocus])
  const {
    setProjectPinned,
    renameProject,
    removeProject,
    archiveConversation,
    startNewConversation,
  } = runtime
  const projectActions = useMemo<ListProps['projectActions']>(
    () => ({
      onPin: setProjectPinned,
      onRename: renameProject,
      onRemove: removeProject,
      onArchive: async project => {
        for (const workspace of project.deviceWorkspaces)
          for (const task of workspace.tasks)
            await archiveConversation(taskAddress(workspace, task))
      },
    }),
    [setProjectPinned, renameProject, removeProject, archiveConversation]
  )
  const createConversation = useCallback<ListProps['onNewConversation']>(
    (workspace, project) => {
      pendingComposerFocus.current = enterConversation()
      startNewConversation(workspace, project)
    },
    [enterConversation, startNewConversation]
  )
  const createProject = useCallback(() => {
    Keyboard.dismiss()
    setProjectNotice('')
    setProjectVisible(true)
  }, [])
  const { workspaces, byKey: projectWorkByKey } = useMemo(
    () => indexProjectWorkspaces(runtime.work.projects),
    [runtime.work.projects]
  )
  const openTask =
    (navigation: { navigate(name: 'conversation'): void }) => (item: ConversationItem) => {
      enterConversation()
      void runtime.openConversation(item)
      navigation.navigate('conversation')
    }
  const navigationRef = useRef<NavigationContainerRef<RuntimeStackParamList>>(null)
  const notifications = useTaskNotifications({
    runtime,
    phoneIdentity: phone?.accountScope,
    backendIdentity: config && userId ? devicePinScope : undefined,
    restoring: auth.status === 'initializing',
    open: item => {
      if (navigationRef.current?.isReady()) openTask(navigationRef.current)(item)
    },
  })
  const isNewConversation = !runtime.currentAddress && runtime.messages.length === 0
  const pinTarget = runtime.currentPinTarget
  const selectedProjectWork = useMemo(
    () =>
      runtime.selectedProject && runtime.selectedWorkspace
        ? projectWorkByKey.get(
            projectWorkspaceKey(runtime.selectedProject, runtime.selectedWorkspace)
          )
        : null,
    [runtime.selectedProject, runtime.selectedWorkspace, projectWorkByKey]
  )
  const selectedProject = selectedProjectWork?.project ?? runtime.selectedProject
  const handleBrowseProjectDirectories = useCallback(
    (deviceId: string, path?: string, showHidden?: boolean) =>
      runtime.api.browseProjectDirectories(deviceId, path, showHidden),
    [runtime.api]
  )
  return (
    <>
      <FilePreviewProvider
        api={runtime.api}
        subscribeRevocations={runtime.subscribeRevocations}
        apiBaseUrl={config?.apiBaseUrl ?? ''}
        backendSession={config ? `${config.apiBaseUrl}\0${userId}` : null}
        target={runtime.fileTarget}
        taskAddress={runtime.currentAddress}
      >
        <NavigationContainer
          ref={navigationRef}
          onReady={notifications.onReady}
          onStateChange={state => {
            notifications.onNavigate()
            const screen = parseMobileScreen(activeRouteName(state))
            if (screen) mobileTelemetry.recordScreen(screen)
          }}
        >
          <RuntimeStack.Navigator
            layout={({ children, state }) => {
              const current = state.routes[state.index].name
              return (
                <AssistantSessionProvider
                  scope={assistantScope}
                  directoryVisible={
                    current === 'conversationList' ||
                    current === 'assistantConversation' ||
                    (current === 'modelPicker' &&
                      state.routes[state.index - 1]?.name === 'assistantConversation')
                  }
                >
                  <CollaborationServiceContext.Provider value={collaboration.get}>
                    <DraftContext.Provider value={draftContext}>{children}</DraftContext.Provider>
                  </CollaborationServiceContext.Provider>
                </AssistantSessionProvider>
              )
            }}
            screenOptions={{
              headerShown: false,
              keyboardHandlingEnabled: true,
              gestureEnabled: true,
            }}
          >
            <RuntimeStack.Screen name="conversationList" options={{ animation: 'none' }}>
              {({ navigation }) => (
                <WorkbenchWorkspace
                  accountScope={accountScope}
                  userId={userId}
                  devicePinScope={devicePinScope}
                  userLabel={userLabel}
                  phone={local.runtime}
                  runtime={runtime}
                  onSettings={() => openSettings(navigation)}
                  onLogin={() => {
                    Keyboard.dismiss()
                    navigation.navigate('settings', { screen: 'backendLogin' })
                  }}
                  openTask={openTask(navigation)}
                >
                  <MobileWorkbenchTabs
                    renderAssistant={bottomDockOffset => (
                      <MobileAssistantWorkspace
                        key={assistantScope}
                        navigation={navigation}
                        userId={userId}
                        runtime={runtime}
                        bottomDockOffset={bottomDockOffset}
                        onOpenTask={openTask(navigation)}
                      />
                    )}
                    renderApps={bottomDockOffset => (
                      <WorkbenchAppsScreen
                        bottomDockOffset={bottomDockOffset}
                        onSettings={() => openSettings(navigation)}
                      />
                    )}
                    renderHome={(active, bottomDockOffset) => (
                      <RuntimeConversationList
                        navigation={navigation}
                        setConversationPinned={runtime.setConversationPinned}
                        renameConversation={runtime.renameConversation}
                        archiveConversation={archiveConversation}
                        openConversation={runtime.openConversation}
                        enterConversation={enterConversation}
                        active={active}
                        bottomDockOffset={bottomDockOffset}
                        projectActions={projectActions}
                        failures={runtime.failures}
                        devicePinScope={devicePinScope}
                        showDeviceFilters={runtime.cloudConnected}
                        allDevicesSelected={runtime.allDevicesSelected}
                        conversations={runtime.conversations}
                        currentAddress={runtime.currentAddress}
                        devices={runtime.devices}
                        loading={runtime.loading}
                        snapshotReady={runtime.listSnapshotReady}
                        onNewConversation={createConversation}
                        onNewProject={createProject}
                        onSearch={setSearch}
                        onRefresh={runtime.refresh}
                        search={search}
                        refreshing={runtime.refreshing}
                        selectedDeviceId={runtime.selectedDeviceId}
                        workspaces={workspaces}
                      />
                    )}
                  />
                  <ProjectDialog
                    devices={runtime.devices}
                    onBrowseDirectories={handleBrowseProjectDirectories}
                    onCreate={async input => {
                      const { name, ready } = await runtime.createProject(input, () =>
                        navigation.isFocused()
                      )
                      if (!navigation.isFocused()) return
                      setProjectNotice(
                        ready
                          ? `项目「${name}」已创建`
                          : `项目「${name}」已创建，请下拉刷新项目列表`
                      )
                      if (ready) {
                        pendingComposerFocus.current = enterConversation()
                        navigation.navigate('conversation')
                      }
                    }}
                    onDismiss={() => setProjectVisible(false)}
                    selectedDeviceId={runtime.selectedDeviceId}
                    visible={projectVisible}
                  />
                </WorkbenchWorkspace>
              )}
            </RuntimeStack.Screen>
            <RuntimeStack.Screen name="archives">
              {({ navigation }) => (
                <ArchivedConversationsScreen
                  key={
                    isPhoneLocalDeviceId(runtime.selectedDeviceId) && !runtime.allDevicesSelected
                      ? runtime.selectedDeviceId!
                      : config
                        ? `${config.apiBaseUrl}\0${userId}`
                        : 'phone'
                  }
                  api={runtime.api}
                  devices={runtime.devices}
                  selectedDeviceId={runtime.allDevicesSelected ? null : runtime.selectedDeviceId}
                  refreshWork={runtime.refreshWork}
                  onBack={() => navigation.goBack()}
                />
              )}
            </RuntimeStack.Screen>
            <RuntimeStack.Screen
              name="assistantConversation"
              navigationKey={assistantScope}
              options={conversationTransition}
            >
              {({ navigation, route }) => (
                <SafeAreaView
                  edges={['left', 'right']}
                  style={[styles.app, { backgroundColor: theme.colors.background }]}
                >
                  <AssistantConversationRoute
                    key={route.params.entry}
                    entry={route.params.entry}
                    navigation={navigation}
                    runtime={runtime}
                    userId={userId}
                    onOpenTask={openTask(navigation)}
                    onOpenIssue={target => navigation.navigate('assistantIssue', target)}
                  />
                </SafeAreaView>
              )}
            </RuntimeStack.Screen>
            <RuntimeStack.Screen name="assistantIssue" navigationKey={accountScope}>
              {({ route, navigation }) =>
                route.params ? (
                  <Suspense fallback={<ActivityIndicator style={{ flex: 1 }} />}>
                    <CollaborationWorkspace
                      initialIssue={route.params}
                      onCloseIssue={navigation.goBack}
                      runtime={runtime}
                      userId={userId}
                      userLabel={userLabel}
                      phone={local.runtime}
                      onLogin={() => navigation.navigate('settings', { screen: 'backendLogin' })}
                      openTask={openTask(navigation)}
                    />
                  </Suspense>
                ) : null
              }
            </RuntimeStack.Screen>
            <RuntimeStack.Screen
              name="conversation"
              listeners={({ navigation }) => ({
                blur: clearComposerFocus,
                transitionStart: event => {
                  if (event.data.closing) clearComposerFocus()
                },
                transitionEnd: event => {
                  const request = pendingComposerFocus.current
                  if (
                    event.data.closing ||
                    !navigation.isFocused() ||
                    request === null ||
                    request !== conversationEntryRevisionRef.current
                  )
                    return
                  pendingComposerFocus.current = null
                  setComposerFocusRequest(request)
                },
              })}
              options={conversationTransition}
            >
              {({ navigation }) => (
                <SafeAreaView
                  edges={['left', 'right']}
                  style={[styles.app, { backgroundColor: theme.colors.background }]}
                >
                  <ConversationScreen
                    replyPrediction={runtime.replyPrediction}
                    api={runtime.api}
                    composerFocusRequest={isNewConversation ? composerFocusRequest : 0}
                    onComposerFocusHandled={handleComposerFocus}
                    currentAddress={runtime.currentAddress}
                    currentTitle={runtime.currentTitle}
                    devices={runtime.devices}
                    entryRevision={conversationEntryRevision}
                    isNew={isNewConversation}
                    beforeCursor={runtime.beforeCursor}
                    historyPrunedThrough={runtime.historyPrunedThrough}
                    loading={runtime.conversationLoading}
                    historyLoaded={runtime.historyLoaded}
                    historyFailure={runtime.historyFailure}
                    loadingMoreMessagesBefore={runtime.loadingMoreMessagesBefore}
                    messages={runtime.messages}
                    model={runtime.selectedModel}
                    modelOptions={runtime.selectedModelOptions}
                    permissionMode={runtime.permissionMode}
                    commandApproval={runtime.commandApproval}
                    onBack={navigation.goBack}
                    onLoadApps={runtime.loadComposerApps}
                    onLoadMoreMessagesBefore={runtime.loadMoreMessagesBefore}
                    onRefreshConversation={runtime.refreshConversation}
                    refreshingConversation={runtime.refreshingConversation}
                    conversationActions={{
                      onSettings: () => openSettings(navigation),
                      threadId: pinTarget?.threadId ?? null,
                      canPin: Boolean(pinTarget),
                      pinned: pinTarget?.pinned ?? false,
                      onPin: async () => {
                        if (runtime.currentAddress)
                          await runtime.setConversationPinned(
                            runtime.currentAddress,
                            !pinTarget?.pinned
                          )
                      },
                      onRename: async title => {
                        if (runtime.currentAddress)
                          await runtime.renameConversation(runtime.currentAddress, title)
                      },
                      onArchive: async () => {
                        if (!runtime.currentAddress) return
                        await runtime.archiveConversation(runtime.currentAddress)
                        if (
                          conversationEntryRevisionRef.current === conversationEntryRevision &&
                          navigation.isFocused()
                        )
                          navigation.goBack()
                      },
                    }}
                    workspacePending={runtime.workspacePending}
                    onNewConversation={() => {
                      if (runtime.workspacePending) return
                      const request = enterConversation()
                      runtime.startNewConversation(
                        runtime.selectedWorkspace ?? undefined,
                        runtime.selectedProject ?? undefined
                      )
                      setComposerFocusRequest(request)
                    }}
                    onOpenAdvancedModel={() => navigation.navigate('modelPicker')}
                    onSelectDevice={runtime.selectDevice}
                    onSelectModel={runtime.selectModel}
                    onSelectPermissionMode={runtime.selectPermissionMode}
                    onSelectCommandApproval={runtime.selectCommandApproval}
                    onSelectWorkspace={runtime.selectWorkspace}
                    onSend={runtime.send}
                    followUp={runtime.followUp}
                    onStop={runtime.stop}
                    onRequestUserInputSubmit={runtime.respondToUserInput}
                    onRequestUserInputSkip={runtime.skipUserInput}
                    onUploadAttachment={runtime.uploadAttachment}
                    running={runtime.running}
                    selectedDeviceId={runtime.selectedDeviceId}
                    selectedProjectName={selectedProject?.name ?? null}
                    selectedProjectId={selectedProject ? runtimeProjectUiId(selectedProject) : null}
                    selectedProjectWorkKey={
                      selectedProjectWork ? runtimeProjectWorkKey(selectedProjectWork) : null
                    }
                    backendSession={config ? `${config.apiBaseUrl}\0${userId}` : null}
                    selectedWorkspace={runtime.selectedWorkspace}
                    sending={runtime.sending}
                    stopping={runtime.stopping}
                    workspaces={workspaces}
                  />
                </SafeAreaView>
              )}
            </RuntimeStack.Screen>
            <RuntimeStack.Screen
              name="modelPicker"
              options={{
                animation: 'fade',
                contentStyle: styles.transparentScreen,
                presentation: 'transparentModal',
                gestureEnabled: false,
              }}
            >
              {({ navigation }) => (
                <ModelPickerScreen
                  loading={runtime.modelsLoading}
                  error={runtime.modelsError}
                  connectionIssue={runtime.modelConnectionIssue}
                  onLoadModels={runtime.loadModels}
                  models={runtime.models}
                  onDismiss={navigation.goBack}
                  onSelect={runtime.selectModel}
                  selectedModel={runtime.selectedModel}
                  selectedOptions={runtime.selectedModelOptions}
                />
              )}
            </RuntimeStack.Screen>
            <RuntimeStack.Screen
              name="settings"
              options={{ presentation: 'modal', animation: 'slide_from_bottom' }}
            >
              {({ navigation: rootNavigation }) => (
                <SettingsStack.Navigator
                  screenOptions={{ headerShown: false, keyboardHandlingEnabled: true }}
                >
                  <SettingsStack.Screen name="settingsHome">
                    {({ navigation }) => (
                      <SettingsScreen
                        notifications={notifications.settings}
                        auth={auth}
                        status={local.status}
                        localError={local.error}
                        devices={runtime.devices}
                        cloudConnected={runtime.cloudConnected}
                        onClose={rootNavigation.goBack}
                        onLocalSettings={section => navigation.navigate('localTools', { section })}
                        onModels={() => navigation.navigate('localModels')}
                        onExecution={() => navigation.navigate('localExecution')}
                        onBackend={() => navigation.navigate('backendLogin')}
                        onPrivacy={() => navigation.navigate('privacyPolicy')}
                      />
                    )}
                  </SettingsStack.Screen>
                  <SettingsStack.Screen name="localTools">
                    {({ navigation, route }) => (
                      <PhoneToolsScreen
                        section={route.params.section}
                        runtime={local.runtime}
                        status={local.status}
                        onBack={navigation.goBack}
                        onExecution={() => navigation.navigate('localExecution')}
                      />
                    )}
                  </SettingsStack.Screen>
                  <SettingsStack.Screen name="localModels">
                    {({ navigation }) => (
                      <PhoneModelsScreen
                        runtime={local.runtime}
                        status={local.status}
                        onBack={navigation.goBack}
                        onChanged={refreshLocal}
                        onConnection={providerId =>
                          navigation.navigate('providerEditor', { providerId })
                        }
                        onAdd={() => navigation.navigate('providerEditor')}
                        onEdit={id => navigation.navigate('provider', { providerId: id })}
                        onAddStandalone={() => navigation.navigate('standaloneModelEditor')}
                        onEditStandalone={modelId =>
                          navigation.navigate('standaloneModelEditor', { modelId })
                        }
                        onAccount={() => navigation.navigate('codexAccount')}
                        onPrivacy={() => navigation.navigate('privacyPolicy')}
                      />
                    )}
                  </SettingsStack.Screen>
                  <SettingsStack.Screen name="standaloneModelEditor">
                    {({ navigation, route }) => (
                      <PhoneStandaloneModelEditorScreen
                        modelId={route.params?.modelId}
                        runtime={local.runtime}
                        onBack={navigation.goBack}
                        onChanged={refreshLocal}
                        onPrivacy={() => navigation.navigate('privacyPolicy')}
                      />
                    )}
                  </SettingsStack.Screen>
                  <SettingsStack.Screen name="provider">
                    {({ navigation, route }) => (
                      <PhoneProviderScreen
                        providerId={route.params.providerId}
                        runtime={local.runtime}
                        onBack={navigation.goBack}
                        onChanged={refreshLocal}
                        onEditConnection={() =>
                          navigation.navigate('providerEditor', {
                            providerId: route.params.providerId,
                          })
                        }
                        onAddModel={() =>
                          navigation.navigate('modelEditor', {
                            providerId: route.params.providerId,
                          })
                        }
                        onEditModel={modelId =>
                          navigation.navigate('modelEditor', {
                            providerId: route.params.providerId,
                            modelId,
                          })
                        }
                        onPrivacy={() => navigation.navigate('privacyPolicy')}
                      />
                    )}
                  </SettingsStack.Screen>
                  <SettingsStack.Screen name="providerEditor">
                    {({ navigation, route }) => (
                      <PhoneProviderEditorScreen
                        providerId={route.params?.providerId}
                        runtime={local.runtime}
                        onBack={navigation.goBack}
                        onChanged={refreshLocal}
                        onPrivacy={() => navigation.navigate('privacyPolicy')}
                        onSaved={providerId =>
                          route.params?.providerId
                            ? navigation.goBack()
                            : navigation.replace('provider', { providerId })
                        }
                      />
                    )}
                  </SettingsStack.Screen>
                  <SettingsStack.Screen name="modelEditor">
                    {({ navigation, route }) => (
                      <PhoneModelEditorScreen
                        providerId={route.params.providerId}
                        modelId={route.params.modelId}
                        runtime={local.runtime}
                        onBack={navigation.goBack}
                        onChanged={refreshLocal}
                        onPrivacy={() => navigation.navigate('privacyPolicy')}
                      />
                    )}
                  </SettingsStack.Screen>
                  <SettingsStack.Screen name="codexAccount">
                    {({ navigation }) => (
                      <CodexAccountScreen
                        onExecution={() => navigation.navigate('localExecution')}
                        runtime={local.runtime}
                        status={local.status}
                        error={local.error}
                        onRetry={local.retry}
                        onBack={navigation.goBack}
                        onChanged={refreshLocal}
                        onPrivacy={() => navigation.navigate('privacyPolicy')}
                      />
                    )}
                  </SettingsStack.Screen>
                  <SettingsStack.Screen name="localExecution">
                    {({ navigation }) => (
                      <LocalExecutionScreen
                        runtime={local.runtime}
                        status={local.status}
                        profiles={local.profiles}
                        onSelectProfile={local.selectProfile}
                        selectingProfile={local.selectingProfile}
                        error={local.error}
                        onRetry={local.retry}
                        onBack={navigation.goBack}
                        onChanged={refreshLocal}
                      />
                    )}
                  </SettingsStack.Screen>
                  <SettingsStack.Screen name="backendLogin">
                    {({ navigation }) => (
                      <BackendLoginScreen auth={auth} onClose={navigation.goBack} />
                    )}
                  </SettingsStack.Screen>
                  <SettingsStack.Screen name="privacyPolicy">
                    {({ navigation }) => <PrivacyPolicyScreen onBack={navigation.goBack} />}
                  </SettingsStack.Screen>
                </SettingsStack.Navigator>
              )}
            </RuntimeStack.Screen>
          </RuntimeStack.Navigator>
        </NavigationContainer>
      </FilePreviewProvider>

      {projectNotice ? (
        <Portal>
          <Snackbar
            visible
            onDismiss={() => setProjectNotice('')}
            testID="project-created-notice"
            wrapperStyle={{ top: insets.top + 44, bottom: undefined }}
          >
            {projectNotice}
          </Snackbar>
        </Portal>
      ) : null}

      <NativeErrorAlert
        error={runtime.error}
        onRetry={runtime.refresh}
        retryLabel="刷新"
        onDismiss={runtime.clearError}
      />
    </>
  )
}

const styles = StyleSheet.create({
  app: { flex: 1 },
  transparentScreen: { backgroundColor: 'transparent' },
})

const openSettings = (navigation: { navigate: (name: 'settings') => void }) => {
  Keyboard.dismiss()
  navigation.navigate('settings')
}

type ListProps = ComponentProps<typeof ConversationListScreen>

const RuntimeConversationList = memo(function RuntimeConversationList({
  navigation,
  setConversationPinned,
  renameConversation,
  archiveConversation,
  openConversation,
  onNewConversation,
  enterConversation,
  ...props
}: Omit<ListProps, 'conversationActions' | 'onSelectConversation' | 'onSettings' | 'onArchives'> &
  Pick<
    ReturnType<typeof useMobileRuntime>,
    'setConversationPinned' | 'renameConversation' | 'archiveConversation' | 'openConversation'
  > & {
    navigation: { navigate: (name: 'settings' | 'conversation' | 'archives') => void }
    enterConversation: () => void
  }) {
  const actions = useCallback<NonNullable<ListProps['conversationActions']>>(
    item => ({
      threadId: item.pinThreadId ?? item.address.threadId ?? null,
      canPin: Boolean(item.pinThreadId),
      pinned: Boolean(item.pinThreadId && item.pinned),
      onPin: () => setConversationPinned(item.address, !item.pinned),
      onRename: title => renameConversation(item.address, title),
      onArchive: () => archiveConversation(item.address),
      onSettings: () => openSettings(navigation),
    }),
    [setConversationPinned, renameConversation, archiveConversation, navigation]
  )
  const select = useCallback<ListProps['onSelectConversation']>(
    item => {
      enterConversation()
      void openConversation(item)
      navigation.navigate('conversation')
    },
    [enterConversation, openConversation, navigation]
  )
  return (
    <ConversationListScreen
      {...props}
      onSettings={() => openSettings(navigation)}
      onArchives={() => navigation.navigate('archives')}
      onNewConversation={(workspace, project) => {
        onNewConversation(workspace, project)
        navigation.navigate('conversation')
      }}
      conversationActions={actions}
      onSelectConversation={select}
    />
  )
})
