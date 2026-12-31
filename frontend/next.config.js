// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require('path')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require('fs')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const PdfJsExportsPlugin = require('./scripts/pdfjs-exports-plugin.cjs')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { iconModule, revision } = require('@wegent/collaboration/icons/lucide')
const iconLoader = {
  loader: require.resolve('./scripts/lucide-artwork-loader.cjs'),
  options: { revision },
}
const extensionsDir = fs.existsSync(path.resolve(__dirname, 'wecode/extensions'))
  ? path.resolve(__dirname, 'wecode/extensions')
  : path.resolve(__dirname, 'src/extensions')

// Check if running with Turbopack (development mode with --turbopack flag)
const isTurbopack = process.env.TURBOPACK === '1'

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: false,
  output: 'standalone',
  outputFileTracingRoot: path.join(__dirname, '..'),
  turbopack: {
    root: path.join(__dirname, '..'),
    rules: {
      '**/lucide-react/dist/esm/icons/*.js': { loaders: [iconLoader] },
      '**/lucide-react/dist/esm/icons/*.mjs': { loaders: [iconLoader] },
    },
  },
  // Allow cross-origin requests in development mode
  // This prevents "Cross origin request detected" warning
  allowedDevOrigins: ['localhost:3000', '10.37.254.194'],
  // Transpile node_modules that ship modern JS syntax for iOS 16 Safari compatibility
  transpilePackages: [
    'mermaid',
    '@mermaid-js/parser',
    'framer-motion',
    '@codemirror/view',
    '@codemirror/state',
    '@codemirror/commands',
    '@codemirror/lang-markdown',
    '@codemirror/language',
    '@codemirror/search',
    '@codemirror/theme-one-dark',
    '@replit/codemirror-vim',
    'katex',
    '@wegent/chat-core',
    '@wegent/collaboration',
  ],
  // Webpack configuration for production builds
  // Note: In development mode with Turbopack, this is not used
  // The warning "Webpack is configured while Turbopack is not" can be safely ignored
  // as these optimizations are primarily for production builds which use webpack
  ...(isTurbopack
    ? {}
    : {
        webpack: (config, { isServer, dev }) => {
          config.module ??= {}
          config.module.rules ??= []
          config.module.rules.push({ test: iconModule, enforce: 'pre', ...iconLoader })

          // Force replace remark-gfm with our iOS 16 compatible version
          // This is needed because @uiw/react-md-editor depends on remark-gfm
          // which uses lookbehind regex not supported by iOS 16
          config.resolve.alias = {
            ...config.resolve.alias,
            'remark-gfm': path.resolve(__dirname, 'src/lib/remark-gfm-safe.ts'),
            '@extensions': extensionsDir,
          }

          // Keep Next.js route-aware chunk splitting. A single global vendors
          // chunk makes every route download dependencies it does not use.
          config.optimization = {
            ...config.optimization,
            // PDF.js ships its own webpack runtime. Concatenating it into an
            // eval-based development module shadows webpack's exports object.
            // Keep production scope hoisting without breaking dev previews.
            concatenateModules: !dev,
          }

          // Handle dynamic imports more gracefully
          if (!isServer) {
            if (dev) config.plugins.push(new PdfJsExportsPlugin())
            config.resolve.fallback = {
              ...config.resolve.fallback,
              fs: false,
              path: false,
            }
          }

          return config
        },
      }),
  // Experimental features to improve stability
  experimental: {
    // Disable CSS chunking to fix Safari/iOS bug where CSS files
    // are incorrectly loaded as <script> tags
    cssChunking: false,
    // Improve chunk loading reliability
    optimizeCss: false,
    // Enable server actions if needed
    serverActions: {
      bodySizeLimit: '2mb',
    },
    // Optimize package imports for large icon libraries and UI components
    // This enables automatic tree-shaking and significantly reduces build time
    optimizePackageImports: [
      // Icon libraries - these are the biggest contributors to slow builds
      'lucide-react',
      'react-icons',
      '@heroicons/react',
      '@tabler/icons-react',
      // Radix UI components
      '@radix-ui/react-accordion',
      '@radix-ui/react-alert-dialog',
      '@radix-ui/react-checkbox',
      '@radix-ui/react-dialog',
      '@radix-ui/react-dropdown-menu',
      '@radix-ui/react-label',
      '@radix-ui/react-popover',
      '@radix-ui/react-progress',
      '@radix-ui/react-radio-group',
      '@radix-ui/react-scroll-area',
      '@radix-ui/react-select',
      '@radix-ui/react-slider',
      '@radix-ui/react-slot',
      '@radix-ui/react-switch',
      '@radix-ui/react-tabs',
      '@radix-ui/react-toast',
      '@radix-ui/react-tooltip',
      // Other large libraries
      'date-fns',
      'lodash',
      'lodash-es',
    ],
  },
  // Note: API proxying is now handled by /api/[...path]/route.ts
  // This allows RUNTIME_INTERNAL_API_URL to be read at runtime instead of build time

  // Disable ETag generation to prevent Safari conditional caching issues
  // Safari may use stale ETag and receive 304 Not Modified after deployment
  generateEtags: false,
  // Configure cache headers for Safari compatibility
  async headers() {
    return [
      {
        // Let Next.js set cache headers for its assets. Development chunks
        // reuse URLs across builds, while production chunks are versioned.
        source: '/:path((?!_next/static/).*)',
        headers: [
          {
            key: 'Cache-Control',
            value: 'no-cache, must-revalidate',
          },
        ],
      },
      {
        // The catch-all cache header takes precedence over proxied response headers.
        source: '/api/connector-apps/oauth/callback',
        headers: [
          {
            key: 'Cache-Control',
            value: 'no-store',
          },
        ],
      },
      {
        source: '/auth/oauth/authorize',
        headers: [
          {
            key: 'Cache-Control',
            value: 'no-store',
          },
          {
            key: 'Referrer-Policy',
            value: 'no-referrer',
          },
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          {
            key: 'Content-Security-Policy',
            value: "frame-ancestors 'none'",
          },
        ],
      },
      {
        // Public assets (fonts, images) - long-term cache
        source: '/fonts/:path*',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable',
          },
        ],
      },
      {
        // Versioned Flyfish workers, WASM, fonts and vendor assets
        source: '/file-viewer/:path*',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable',
          },
        ],
      },
    ]
  },
}

module.exports = nextConfig
