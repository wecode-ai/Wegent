// @vitest-environment node

import { describe, expect, test } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'
import {
  APPLICATION_MENU_ACTIONS,
  APPLICATION_MENU_CAPABILITIES,
} from '../../src/desktop/applicationMenuModel'

const ALLOWED_TOP_LEVEL_MENU_IDS = [
  'application',
  'file',
  'work',
  'edit',
  'view',
  'window',
  'help',
] as const

function parseStringMap(source: string, exportName: string): Record<string, string> {
  const start = source.indexOf(`export const ${exportName}`)
  if (start < 0) throw new Error(`${exportName} is missing from the host menu source`)
  const open = source.indexOf('{', start)
  const close = source.indexOf('}', open)
  if (open < 0 || close < 0) throw new Error(`${exportName} has no object literal body`)
  const body = source.slice(open + 1, close)
  const entries: Record<string, string> = {}
  for (const match of body.matchAll(/(\w+):\s*'([^']+)'/g)) {
    entries[match[1]] = match[2]
  }
  if (Object.keys(entries).length === 0) {
    throw new Error(`${exportName} could not be parsed; its source format changed`)
  }
  return entries
}

function parseTopLevelMenuIds(source: string): string[] {
  const sf = ts.createSourceFile('application-menu.ts', source, ts.ScriptTarget.Latest, true)
  const ids: string[] = []
  function visit(node: ts.Node) {
    if (
      ts.isMethodDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'template' &&
      node.body
    ) {
      for (const stmt of node.body.statements) {
        if (
          ts.isReturnStatement(stmt) &&
          stmt.expression &&
          ts.isArrayLiteralExpression(stmt.expression)
        ) {
          for (const elem of stmt.expression.elements) {
            if (!ts.isObjectLiteralExpression(elem)) continue
            for (const prop of elem.properties) {
              if (
                ts.isPropertyAssignment(prop) &&
                ts.isIdentifier(prop.name) &&
                prop.name.text === 'id' &&
                ts.isStringLiteral(prop.initializer)
              ) {
                ids.push(prop.initializer.text)
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return ids
}

function collectProductionSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'target', 'vendor', 'web', 'test-results'].includes(entry.name)) {
      continue
    }
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectProductionSourceFiles(full))
    } else if (
      /\.(ts|tsx)$/.test(entry.name) &&
      !/\.(test|stories|d)\.(ts|tsx)$/.test(entry.name)
    ) {
      out.push(full)
    }
  }
  return out
}

describe('application menu host/renderer contract', () => {
  const weworkRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  const hostSource = readFileSync(
    resolve(weworkRoot, 'electron/src/host/application-menu.ts'),
    'utf8'
  )

  test('host and renderer declare the same actions', () => {
    expect(parseStringMap(hostSource, 'APPLICATION_MENU_ACTIONS')).toEqual(APPLICATION_MENU_ACTIONS)
  })

  test('host and renderer declare the same capabilities', () => {
    expect(parseStringMap(hostSource, 'APPLICATION_MENU_CAPABILITIES')).toEqual(
      APPLICATION_MENU_CAPABILITIES
    )
  })

  test('host top-level menus match the approved desktop menu bar set', () => {
    expect(parseTopLevelMenuIds(hostSource)).toEqual([...ALLOWED_TOP_LEVEL_MENU_IDS])
  })

  test('every declared capability is reported by renderer or DSH production code', () => {
    const modelPath = resolve(weworkRoot, 'src/desktop/applicationMenuModel.ts')
    const sources = [
      ...collectProductionSourceFiles(resolve(weworkRoot, 'src')),
      ...collectProductionSourceFiles(resolve(weworkRoot, 'dsh')),
    ].filter(file => file !== modelPath)
    const combined = sources.map(file => readFileSync(file, 'utf8')).join('\n')

    for (const [key, capability] of Object.entries(APPLICATION_MENU_CAPABILITIES)) {
      const keyRef = new RegExp(`APPLICATION_MENU_CAPABILITIES\\.${key}\\b`)
      const propRef = new RegExp(
        `reportApplicationMenuCapabilities\\(\\{[^}]*\\b${capability}\\s*:`
      )
      expect(
        keyRef.test(combined) || propRef.test(combined),
        `Menu capability "${capability}" is never reported in production code`
      ).toBe(true)
    }
  })
})
