import { describe, expect, test } from 'vitest'
import { getAssistantReferences } from '@/components/chat/codexReferences'
import {
  classifyMarkdownLink,
  extractMarkdownLinks,
} from '@/components/chat/assistantMarkdownLinks'
import type { WorkbenchMessage } from '@/types/workbench'
import { taskIssueConversationFiles } from '../todo/taskIssueConversationFiles'
import { buildConversationOutputs, buildSummaryOutputs } from './conversationOutputs'

const root = 'D:/Reports'
const md = root + '/report.md'
const pdf = root + '/report.pdf'
const docx = root + '/report.docx'
const xlsx = root + '/report.xlsx'
const csv = root + '/report.csv'
const upper = root + '/report.XLSX'
const chinese = root + '/销售/report.csv'
const link = (path: string) => `[Report](${path})`
const citation = (path: string, purpose: 'source' | 'output') =>
  `:codex-file-citation{path="${path}" purpose="${purpose}"}`
const mixed = [link(xlsx), link(pdf)].join('\n')
const duplicate = [link(xlsx), link(xlsx)].join('\n')
const trio = [mixed, link(csv)].join('\n')

function observe(id: string, content: string, project = buildConversationOutputs) {
  const message: WorkbenchMessage = {
    id: 'answer',
    createdAt: '',
    status: 'done',
    role: 'assistant',
    content,
  }
  const links = extractMarkdownLinks(content).map(item => classifyMarkdownLink(item.href))
  const refs = getAssistantReferences(message.references, content, message.fileChanges)
  const summary = project([message])
  console.log(JSON.stringify({ id, message, links, refs, summary }))
  return { message, links, refs, summary }
}

function file(path: string, title = 'Report') {
  return { id: 'file:' + path, kind: 'file', resource: { kind: 'file', path }, title }
}

describe('A baseline', () => {
  const cases: [string, string, string[]][] = [
    ['T01', link(md), [md]],
    ['T02', link(pdf), [pdf]],
    ['T03', link(docx), [docx]],
    ['T04', link(xlsx), []],
    ['T05', link(csv), []],
    ['T06', link(upper), []],
    ['T07', link(chinese), []],
    ['T11', mixed, [pdf]],
    ['T12', duplicate, []],
    ['T13', 'Done', []],
    ['T15', trio, [pdf]], // Data passed to chat cards, not DOM rendering.
  ]
  test.each(cases)('%s ordinary references', (id, content, expected) => {
    const { refs, summary } = observe(id, content)
    expect(refs).toEqual(expected.map(path => ({ path, title: 'Report' })))
    expect(summary).toEqual({ outputs: expected.map(path => file(path)), sources: [] })
  })

  test.each([
    ['T08', xlsx, 'report.xlsx'],
    ['T09', csv, 'report.csv'],
  ])('%s explicit output', (id, path, title) => {
    const { refs, summary } = observe(id, citation(path, 'output'))
    expect(refs).toEqual([{ path, title }])
    expect(summary).toEqual({ outputs: [file(path, title)], sources: [] })
  })

  test('T10 explicit source', () => {
    const { refs, summary } = observe('T10', citation(csv, 'source'))
    expect(refs).toEqual([])
    expect(summary).toEqual({ outputs: [], sources: [file(csv, 'report.csv')] })
  })

  test('T14 Issue attachment candidates only', () => {
    const { message } = observe('T14', trio)
    const denyRead = async (): Promise<never> => {
      throw new Error('Unexpected file read')
    }
    const files = taskIssueConversationFiles(
      [message],
      { deviceId: 'fixture', workspacePath: root },
      denyRead,
      denyRead
    )
    expect(files.map(item => item.name)).toEqual(['report.pdf'])
  })
})

describe('A boundaries', () => {
  const panel = (content: string) => observe('boundary', content, buildSummaryOutputs).summary

  test.each([
    'report.csv',
    link(root + '/script.js'),
    link('https://example.test/a.xlsx'),
    link('folder://D:/Reports/folder.csv'),
    link(root + '/report.csv.exe'),
  ])('does not promote %s', content => {
    expect(panel(content).outputs).toEqual([])
  })

  test('source stays a source even with an ordinary link', () => {
    expect(panel(link(csv) + '\n' + citation(csv, 'source'))).toEqual({
      outputs: [],
      sources: [file(csv, 'report.csv')],
    })
  })

  test.each([
    ['inline code', '`' + link(csv) + '`'],
    ['double-backtick inline code', '``' + link(xlsx) + '``'],
    ['fenced code', ['```md', link(csv), '```'].join('\n')],
    ['tilde fence with a nested info line', ['~~~', '```js', link(xlsx), '~~~'].join('\n')],
  ])('does not promote a spreadsheet shown in %s', (_name, content) => {
    expect(panel(content).outputs).toEqual([])
  })

  test('keeps a prose spreadsheet link next to a code example', () => {
    const content = ['```', link(xlsx), '```', link(csv)].join('\n')
    expect(panel(content).outputs).toEqual([file(csv)])
  })

  test('source stays a source across Windows path separators', () => {
    const windowsSource = 'D:\\Reports\\report.csv'
    expect(panel(link(csv) + '\n' + citation(windowsSource, 'source'))).toEqual({
      outputs: [],
      sources: [file(windowsSource, 'report.csv')],
    })
  })

  test('explicit output still overrides a source across Windows path separators', () => {
    const windowsPath = 'D:\\Reports\\report.xlsx'
    const content = [
      link(xlsx),
      citation(windowsPath, 'source'),
      citation(windowsPath, 'output'),
    ].join('\n')
    expect(panel(content).outputs.map(item => item.resource)).toEqual([
      { kind: 'file', path: windowsPath },
    ])
  })

  test('explicit output takes precedence over a repeated ordinary link', () => {
    expect(panel(link(xlsx) + '\n' + citation(xlsx, 'output'))).toEqual({
      outputs: [file(xlsx, 'report.xlsx')],
      sources: [],
    })
  })

  test('file changes alone do not promote intermediate data', () => {
    const { message } = observe('intermediate', 'Done')
    message.fileChanges = {
      version: 1,
      status: 'active',
      artifact_id: 'fixture',
      device_id: 'fixture',
      workspace_path: root,
      file_count: 1,
      additions: 1,
      deletions: 0,
      files: [{ path: csv, change_type: 'created', additions: 1, deletions: 0, binary: false }],
    }
    expect(buildSummaryOutputs([message]).outputs).toEqual([])
  })

  test('Issue excludes external paths even for explicit outputs', () => {
    const { message } = observe('outside', citation('D:/Reports-other/report.xlsx', 'output'))
    const denyRead = async (): Promise<never> => {
      throw new Error('Unexpected file read')
    }
    expect(
      taskIssueConversationFiles(
        [message],
        { deviceId: 'fixture', workspacePath: root },
        denyRead,
        denyRead
      )
    ).toEqual([])
  })
})

describe('B expected spreadsheet outputs', () => {
  const cases: [string, string[], string[]][] = [
    ['T04', [xlsx], [xlsx]],
    ['T05', [csv], [csv]],
    ['T06', [upper], [upper]],
    ['T07', [chinese], [chinese]],
    ['T11', [xlsx, pdf], [pdf, xlsx]],
    ['T12', [xlsx, xlsx], [xlsx]],
  ]
  test.each(cases)('%s summary', (id, input, expected) => {
    const { links, summary } = observe(id, input.map(link).join('\n'), buildSummaryOutputs)
    expect(links).toEqual(input.map(path => ({ kind: 'file', path })))
    expect(summary.outputs.map(item => item.resource)).toEqual(
      expected.map(path => ({ kind: 'file', path }))
    )
    expect(summary).toEqual({ outputs: expected.map(path => file(path)), sources: [] })
  })
  test('decoded spaces and uppercase CSV', () => {
    expect(
      observe('spaces', link(root + '/sales%20report.CSV'), buildSummaryOutputs).summary.outputs
    ).toEqual([file(root + '/sales report.CSV')])
  })
})
