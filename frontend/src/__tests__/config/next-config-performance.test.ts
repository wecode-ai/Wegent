/** @jest-environment node */

// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { unstable_getResponseFromNextConfig } from 'next/experimental/testing/server'

describe('Next.js asset and chunk configuration', () => {
  const originalTurbopack = process.env.TURBOPACK

  beforeEach(() => {
    jest.resetModules()
    delete process.env.TURBOPACK
  })

  afterEach(() => {
    if (originalTurbopack === undefined) {
      delete process.env.TURBOPACK
    } else {
      process.env.TURBOPACK = originalTurbopack
    }
  })

  test('leaves chunk caching to Next.js while keeping OAuth pages private', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { headers } = require('../../../next.config.js')
    const cacheControl = async (path: string) => {
      const response = await unstable_getResponseFromNextConfig({
        url: 'http://localhost:3000' + path,
        nextConfig: { headers },
      })
      return response.headers.get('cache-control')
    }

    expect(await cacheControl('/_next/static/chunks/app/login/page.js')).toBeNull()
    expect(await cacheControl('/_next/static/chunks/app/layout.js?v=123')).toBeNull()
    expect(await cacheControl('/login')).toBe('no-cache, must-revalidate')
    expect(await cacheControl('/auth/oauth/authorize')).toBe('no-store')
  })

  test('does not force all node_modules into a single initial vendors chunk', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const nextConfig = require('../../../next.config.js')
    const webpackConfig = {
      resolve: { alias: {} },
      optimization: {
        splitChunks: {
          cacheGroups: {},
        },
      },
    }

    const result = nextConfig.webpack(webpackConfig, {
      isServer: false,
      _dev: false,
    })

    expect(result.optimization.splitChunks.cacheGroups.vendor).toBeUndefined()
    expect(result.optimization.splitChunks.cacheGroups.common).toBeUndefined()
  })
})
