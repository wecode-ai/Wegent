import { describe, expect, test } from 'vitest'
import { getAssistantReferences } from '../../packages/collaboration/src/conversation/codexReferences.ts'
import {
  classifyMarkdownLink,
  extractMarkdownLinks,
  localPathFromMarkdownImageSrc,
} from '../../packages/collaboration/src/markdown/assistantMarkdownLinks.ts'
import { dotsFileLink } from '../e2e/desktop/modules/dots-story-fixtures.mjs'
import { extractMarkdownImages } from '../../packages/collaboration/src/markdown/assistantMarkdownImages.ts'

describe('Dots model delivery links use the real Markdown file contract', () => {
  test.each([
    '/tmp/Dots QA/cart-fixture',
    'D:\\qa\\Dots QA\\cart-fixture',
    'D:\\研发 #1\\cart-fixture',
    '\\\\server\\share\\Dots QA\\cart-fixture',
  ])('retains document cards and code-file links for %s', root => {
    const directory = root.replaceAll('\\', '/')
    const documentPath = `${directory}/cart-review.md`
    const codePath = `${directory}/cart.mjs`
    const content = [
      dotsFileLink('cart-fixture/cart-review.md', `${root}/cart-review.md`),
      dotsFileLink('cart.mjs', `${root}/cart.mjs`),
    ].join('\n')

    expect(getAssistantReferences([], content)).toEqual([
      { title: 'cart-fixture/cart-review.md', path: documentPath },
    ])
    expect(extractMarkdownLinks(content).map(link => classifyMarkdownLink(link.href))).toEqual([
      { kind: 'file', path: documentPath },
      { kind: 'file', path: codePath },
    ])
  })
})

describe('Markdown image output references', () => {
  test.each([
    ['file://server/share/image%20one.png', '//server/share/image one.png'],
    ['file:///D:/QA/image%2520one.png', 'D:/QA/image%20one.png'],
    ['file:///tmp/image%2520one.png', '/tmp/image%20one.png'],
  ])('preserves the file authority and literal encoded names of %s', (uri, path) => {
    expect(localPathFromMarkdownImageSrc(uri)).toBe(path)
  })

  test('parses escaped titles and reference images without promoting literal examples', () => {
    const content = [
      '![Dog](</tmp/image%20one.png> "Warm \\"light\\"&#10;in a garden")',
      '![Cat][portrait]',
      '',
      '[portrait]: </tmp/cat.png> "Cat &amp; sunlight"',
      '',
      '`![Example](/tmp/inline.png)`',
      '```md',
      '![Example](/tmp/code.png)',
      '```',
      '![Unknown][missing]',
    ].join('\n')
    expect(extractMarkdownImages(content)).toEqual([
      { url: '/tmp/image%20one.png', alt: 'Dog', title: 'Warm "light"\nin a garden' },
      { url: '/tmp/cat.png', alt: 'Cat', title: 'Cat & sunlight' },
    ])
  })
})
