import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, it, vi } from 'vitest'
import { createCollaboration, type Issue } from '@/services/collaboration'
import { Agents } from './Agents'
import { Context, createAsyncResource, type Navigation } from './context'
import { WorkspaceContext } from '../workspaceContext'
import { Compose } from './Compose'
import type { Screen } from './context'
import { MyWork, ProjectPage } from './MyWork'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
vi.mock('@react-navigation/elements', () => ({ useHeaderHeight: () => 0 }))
vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'Gradient' }))
vi.mock('../LiquidGlass', () => ({
  LiquidGlassSurface: 'GlassSurface',
  LiquidGlassButton: 'GlassButton',
}))
vi.mock('@expo/vector-icons/Ionicons', () => ({ default: 'Icon' }))
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
vi.mock('react-native-paper', () => ({ Text: 'Text', useTheme: () => ({ colors: {} }) }))
vi.mock('react-native', () => ({
  View: 'View',
  ScrollView: 'ScrollView',
  TextInput: 'TextInput',
  Pressable: 'Pressable',
  FlatList: 'FlatList',
  ActivityIndicator: 'ActivityIndicator',
  VirtualizedList: 'VirtualizedList',
  Platform: { OS: 'ios' },
  StyleSheet: { create: (styles: unknown) => styles },
}))
vi.mock('../errors/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }))
vi.mock('@react-navigation/native', () => ({ usePreventRemove: vi.fn(), useIsFocused: () => true }))
vi.mock('expo-crypto', () => ({ randomUUID: () => 'uuid' }))
let renderer: ReactTestRenderer
afterEach(async () => {
  if (renderer) await act(() => renderer.unmount())
})

it('defers market reconnect until visible without reloading on ordinary tab changes', async () => {
  const load = vi.fn(async () => [])
  const service = {
    personal: {},
    agents: createAsyncResource('market', load, { refreshOnSubscribe: true }),
  }
  const screen = (visible: boolean, cloudReady = true) => (
    <Context.Provider
      value={{ service, userId: 7, cloudReady } as unknown as React.ContextType<typeof Context>}
    >
      <Agents
        visible={visible}
        navigation={{} as Navigation}
        toolbar={null}
        bottomInset={0}
        query=""
      />
    </Context.Provider>
  )
  await act(async () => {
    renderer = create(screen(true))
  })
  await act(() => renderer.update(screen(false)))
  await act(() => renderer.update(screen(true)))
  expect(load).toHaveBeenCalledOnce()
  await act(() => renderer.update(screen(false, false)))
  await act(() => renderer.update(screen(false)))
  expect(load).toHaveBeenCalledOnce()
  await act(() => renderer.update(screen(true)))
  expect(load).toHaveBeenCalledTimes(2)
})

it('rechecks both project entry and a mounted draft after a role change', async () => {
  const project = {
    id: 'p',
    name: 'Project',
    task_provider: 'backend',
    project_store: 'backend',
    access_role: 'Owner',
  }
  let role = 'Owner'
  const post = vi.fn()
  const service = createCollaboration(
    {
      get: async <T,>(path: string) =>
        (path === '/v1/cloud-projects'
          ? { items: [{ ...project, access_role: role }] }
          : { items: [] }) as T,
      post,
      delete: vi.fn(),
      patch: vi.fn(),
    },
    null,
    7,
    'me'
  )
  const reads = vi.spyOn(service, 'issues')
  const props = { navigation: { setOptions: vi.fn() }, route: { params: { project } } }
  const render = (cloudReady: boolean) => (
    <Context.Provider
      value={
        {
          service,
          cloudReady,
          localReady: false,
          userId: 7,
          projects: [],
          onChange: service.onChange,
        } as unknown as React.ContextType<typeof Context>
      }
    >
      <ProjectPage {...(props as unknown as Screen<'project'>)} />
      <Compose {...(props as unknown as Screen<'compose'>)} />
    </Context.Provider>
  )
  await act(async () => {
    renderer = create(render(true))
  })
  const control = (testID: string) => renderer.root.findByProps({ testID }).props
  await act(() => control('collab-title').onChangeText('draft'))
  expect(control('collab-save').disabled).toBe(false)
  expect(control('collab-project-new')).toBeDefined()
  expect(reads).toHaveBeenCalledOnce()
  await act(() => renderer.update(render(false)))
  service.invalidateProjects('backend')
  await act(() => renderer.update(render(true)))
  expect(reads).toHaveBeenCalledOnce()
  await act(() => renderer.update(render(false)))
  await act(() => {
    const target = { project: props.route.params.project, id: 'created' } as Parameters<
      typeof service.changed
    >[0]
    service.changed(target)
    service.changed(target)
  })
  expect(reads).toHaveBeenCalledOnce()
  service.invalidateProjects('backend')
  await act(() => renderer.update(render(true)))
  expect(reads).toHaveBeenCalledTimes(2)
  await act(() => renderer.update(render(false)))
  role = 'Viewer'
  service.invalidateProjects('backend')
  await act(() => renderer.update(render(true)))
  expect(reads).toHaveBeenCalledTimes(3)
  await act(() => renderer.update(render(false)))
  service.invalidateProjects('backend')
  await act(() => renderer.update(render(true)))
  expect(reads).toHaveBeenCalledTimes(4)
  expect(renderer.root.findAllByProps({ testID: 'collab-project-new' })).toHaveLength(0)
  expect(control('collab-save').disabled).toBe(true)
  await act(async () => control('collab-save').onPress())
  expect(post).not.toHaveBeenCalled()
  role = 'Owner'
  await act(async () => service.cloudProjects.reload())
  expect(control('collab-title').value).toBe('draft')
  expect(control('collab-save').disabled).toBe(false)
})

it('finds collapsed work, retains collapse state and removes completed assignments without a new read', async () => {
  const issue = {
    id: 'solo',
    cloud_project_id: '',
    title: 'Review draft',
    status: 'pending',
    version: 1,
    assignee_user_id: 7,
    task_bindings: [],
  }
  const get = vi.fn(async (path: string) => ({
    items: path.includes('unlinked=true')
      ? [issue, { ...issue, id: 'other', assignee_user_id: 8 }]
      : [],
    next_cursor: null,
  }))
  const request = vi.fn().mockResolvedValue({ items: [] })
  const service = createCollaboration(
    {
      get: async <T,>(path: string) => (await get(path)) as T,
      post: vi.fn(),
      delete: vi.fn(),
      patch: vi.fn(),
    },
    { request, status: { deviceId: 'mobile-local:phone' } },
    7,
    'me'
  )
  const value = {
    service,
    localReady: false,
    cloudReady: true,
    userId: 7,
    projects: [],
    onChange: service.onChange,
  } as unknown as NonNullable<React.ContextType<typeof Context>>
  const setCount = vi.fn()
  function render(query = '', bottomInset = 101, localReady = false) {
    return (
      <WorkspaceContext.Provider
        value={{ active: 'collaboration', pendingCount: '', count: '', select: vi.fn(), setCount }}
      >
        <Context.Provider value={{ ...value, localReady }}>
          <MyWork
            toolbar={null}
            bottomInset={bottomInset}
            navigation={{} as Navigation}
            query={query}
            catalogPending={false}
            catalogError={false}
          />
        </Context.Provider>
      </WorkspaceContext.Provider>
    )
  }
  await act(async () => {
    renderer = create(render())
  })
  const list = () => renderer.root.findByProps({ testID: 'collab-my-work' }).props
  const at = (i: number) => list().getItem(list().data, i)
  expect(list().getItemCount()).toBe(2)
  expect(at(1).item.id).toBe('solo')
  expect(request).not.toHaveBeenCalled()
  let finish!: () => void
  request.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = () => resolve({ items: [] })
      })
  )
  await act(async () => renderer.update(render('', 101, true)))
  expect(request).toHaveBeenCalledOnce()
  expect(setCount).toHaveBeenLastCalledWith('1+')
  await act(async () => finish())
  expect(setCount).toHaveBeenLastCalledWith('1')
  await act(async () => renderer.update(render()))
  expect(at(1).item.id).toBe('solo')
  expect(get).toHaveBeenCalledTimes(2)
  expect(list().contentContainerStyle).toContainEqual({ paddingBottom: 101 })
  expect(list().scrollIndicatorInsets.bottom).toBe(101)
  const header = renderer.root.find(
    node => node.type === ('View' as React.ElementType) && !!node.props.onLayout
  )
  for (const height of [163, 217, 163]) {
    await act(() => header.props.onLayout({ nativeEvent: { layout: { height } } }))
    expect(Object.assign({}, ...list().contentContainerStyle).paddingTop).toBe(height)
    expect(list().scrollIndicatorInsets).toEqual({ top: height, bottom: 101 })
    expect(list().progressViewOffset).toBe(height)
  }
  expect(setCount).toHaveBeenLastCalledWith('1')
  await act(() =>
    list()
      .renderItem({ item: at(0) })
      .props.onPress()
  )
  expect(list().getItemCount()).toBe(1)
  const priorUpdates = setCount.mock.calls.length
  await act(async () => renderer.update(render('draft', 0)))
  expect(at(0).item.id).toBe('solo')
  expect(setCount).toHaveBeenCalledTimes(priorUpdates)
  expect(list().scrollIndicatorInsets.bottom).toBe(0)
  await act(async () => renderer.update(render()))
  expect(list().getItemCount()).toBe(1)
  expect(at(0).collapsed).toBe(true)
  expect(list().scrollIndicatorInsets.bottom).toBe(101)
  expect(list().scrollIndicatorInsets.top).toBe(163)
  await act(() =>
    service.changed({ project: null, id: issue.id }, {
      ...issue,
      status: 'completed',
      version: 2,
    } as unknown as Issue)
  )
  expect(list().getItemCount()).toBe(0)
  expect(setCount).toHaveBeenLastCalledWith('')
  expect(get).toHaveBeenCalledTimes(2)
})

it('keeps cloud pagination available while the phone page is still pending', async () => {
  let release!: () => void
  const request = vi
    .fn()
    .mockResolvedValueOnce({ items: [], next_cursor: 'phone-next' })
    .mockImplementation(
      () =>
        new Promise(resolve => {
          release = () => resolve({ items: [] })
        })
    )
  const get = vi.fn(async (path: string) => ({
    items: [],
    next_cursor: path.includes('cursor=c2') ? null : path.includes('cursor=c1') ? 'c2' : 'c1',
  }))
  const service = createCollaboration(
    {
      get: async <T,>(path: string) => (await get(path)) as T,
      post: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
    },
    { request, status: { deviceId: 'mobile-local:phone' } },
    7,
    'me'
  )
  const context = {
    service,
    localReady: true,
    cloudReady: true,
    userId: 7,
    projects: [],
    onChange: service.onChange,
  } as unknown as NonNullable<React.ContextType<typeof Context>>
  const renderWork = (cloudReady: boolean) => (
    <WorkspaceContext.Provider
      value={{
        active: 'collaboration',
        pendingCount: '',
        count: '',
        select: vi.fn(),
        setCount: vi.fn(),
      }}
    >
      <Context.Provider value={{ ...context, cloudReady }}>
        <MyWork
          toolbar={null}
          bottomInset={0}
          navigation={{} as Navigation}
          query=""
          catalogPending={false}
          catalogError={false}
        />
      </Context.Provider>
    </WorkspaceContext.Provider>
  )
  await act(async () => {
    renderer = create(renderWork(false))
  })
  expect(get).not.toHaveBeenCalled()
  await act(async () => renderer.update(renderWork(true)))
  const more = () =>
    React.Children.toArray(
      renderer.root.findByProps({ testID: 'collab-my-work' }).props.ListFooterComponent.props
        .children
    ).find(
      child => React.isValidElement<{ id: string }>(child) && child.props.id === 'load-more'
    ) as React.ReactElement<{ onPress: () => void }>
  await act(async () => more().props.onPress())
  expect(request).toHaveBeenCalledTimes(2)
  const loaded = get.mock.calls.length
  await act(async () => renderer.update(renderWork(false)))
  await act(async () => renderer.update(renderWork(true)))
  expect(get).toHaveBeenCalledTimes(loaded)
  expect(more()).toBeDefined()
  await act(async () => more().props.onPress())
  expect(get.mock.calls.some(([path]) => path.includes('cursor=c2'))).toBe(true)
  expect(request).toHaveBeenCalledTimes(2)
  await act(async () => renderer.update(renderWork(false)))
  const beforeWrite = get.mock.calls.length
  await act(async () => {
    service.changed({ project: null, id: 'created' })
  })
  expect(get).toHaveBeenCalledTimes(beforeWrite)
  await act(async () => renderer.update(renderWork(true)))
  expect(get.mock.calls.length).toBeGreaterThan(beforeWrite)
  await act(async () => release())
})
