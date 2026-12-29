import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, expect, it, vi } from 'vitest'
import { createCollaboration, type IssueTarget, type Issue } from '@/services/collaboration'
import { Context, type Navigation } from './context'
import { WorkspaceContext } from '../workspaceContext'
import { MyWork } from './MyWork'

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
  TextInput: 'TextInput',
  Pressable: 'Pressable',
  FlatList: 'FlatList',
  ActivityIndicator: 'ActivityIndicator',
  VirtualizedList: 'VirtualizedList',
  Platform: { OS: 'ios' },
  StyleSheet: { create: (styles: unknown) => styles },
}))
vi.mock('../errors/ErrorNotice', () => ({ ErrorNotice: 'ErrorNotice' }))
let renderer: ReactTestRenderer
afterEach(async () => {
  if (renderer) await act(() => renderer.unmount())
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
  const service = createCollaboration(
    {
      get: async <T,>(path: string) => (await get(path)) as T,
      post: vi.fn(),
      delete: vi.fn(),
      patch: vi.fn(),
    },
    null,
    7,
    'me'
  )
  let notify!: (target: IssueTarget, issue: Issue) => void
  const value = {
    service,
    userId: 7,
    projects: [],
    onChange: (fn: typeof notify) => {
      notify = fn
      return () => {}
    },
  } as unknown as NonNullable<React.ContextType<typeof Context>>
  const setCount = vi.fn()
  function render(query = '', bottomInset = 101) {
    return (
      <WorkspaceContext.Provider
        value={{ active: 'collaboration', pendingCount: '', count: '', select: vi.fn(), setCount }}
      >
        <Context.Provider value={value}>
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
  await act(async () => renderer.update(render('draft', 0)))
  expect(at(0).item.id).toBe('solo')
  expect(list().scrollIndicatorInsets.bottom).toBe(0)
  await act(async () => renderer.update(render()))
  expect(list().getItemCount()).toBe(1)
  expect(at(0).collapsed).toBe(true)
  expect(list().scrollIndicatorInsets.bottom).toBe(101)
  expect(list().scrollIndicatorInsets.top).toBe(163)
  await act(() =>
    notify({ project: null, id: issue.id }, {
      ...issue,
      status: 'completed',
      version: 2,
    } as unknown as Issue)
  )
  expect(list().getItemCount()).toBe(0)
  expect(setCount).toHaveBeenLastCalledWith('')
  expect(get).toHaveBeenCalledTimes(2)
})
