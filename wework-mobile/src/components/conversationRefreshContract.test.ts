import { describe, expect, it } from 'vitest'

declare global {
  interface ImportMeta {
    glob(
      pattern: string | string[],
      options: { eager: true; import: 'default'; query: '?raw' }
    ): Record<string, string>
  }
}

const sources = import.meta.glob(['./ConversationListScreen.tsx', '../../App.tsx'], {
  eager: true,
  import: 'default',
  query: '?raw',
}) as Record<string, string>

describe('conversation refresh contract', () => {
  it('pulls only through the current runtime refresh without replacing cached rows', () => {
    const screen = sources['./ConversationListScreen.tsx']
    const app = sources['../../App.tsx']

    expect(screen).toContain('<RefreshControl')
    expect(screen).toContain('onRefresh={() => void props.onRefresh()}')
    expect(screen).toContain('refreshing={props.refreshing}')
    expect(screen).toContain('testID="conversation-list-refresh"')
    expect(app).toContain('onRefresh={runtime.refresh}')
    expect(app).toContain('refreshing={runtime.refreshing}')
  })

  it('separates projects and standalone tasks into collapsible sections', () => {
    const screen = sources['./ConversationListScreen.tsx']

    expect(screen).toContain("title: '项目'")
    expect(screen).toContain("title: '任务'")
    expect(screen).toContain('onPress={() => toggleSection(item.section)}')
    expect(screen).toContain('testID={`section-${item.section}-toggle`}')
    expect(screen).toContain('accessibilityState={{ expanded: item.expanded }}')
  })
})
