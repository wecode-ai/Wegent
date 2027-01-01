// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

// iOS 16 Safari polyfills - must be imported first
import '@/lib/polyfills'

import type { Metadata } from 'next'
import './globals.css'
import '@wegent/collaboration/styles.css'
import '@xyflow/react/dist/style.css'
import '@/styles/markdown.css'
import '@/features/common/scrollbar.css'
import MockInit from '@/features/mock/MockInit'
import AuthGuard from '@/features/common/AuthGuard'
import ImpersonationStatus from '@/features/common/ImpersonationStatus'
import I18nProvider from '@/components/I18nProvider'
import { ThemeProvider } from '@/features/theme/ThemeProvider'
import { ThemeScript } from '@/features/theme/ThemeScript'
import { WeworkPresentationScript } from '@/features/layout/WeworkPresentationScript'
import ErrorBoundary from '@/features/common/ErrorBoundary'
import ServiceWorkerRegistration from '@/components/ServiceWorkerRegistration'
import TelemetryInit from '@/components/TelemetryInit'
import RuntimeConfigInit from '@/components/RuntimeConfigInit'
import SchemeURLInit from '@/components/SchemeURLInit'
import SchemeURLDialogBridgeClient from '@/components/SchemeURLDialogBridgeClient'
import { Toaster } from '@/components/ui/toaster'
import { Toaster as SonnerToaster } from 'sonner'
import { TooltipProvider } from '@/components/ui/tooltip'
import { CSSLoadFixer } from '@/components/CSSLoadFixer'

export const metadata: Metadata = {
  title: 'Wegent AI',
  description: 'AI-powered assistant in browser.',
  icons: {
    icon: '/weibo-logo.png',
    shortcut: '/weibo-logo.png',
    apple: '/weibo-logo.png',
  },
}

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" translate="no" suppressHydrationWarning>
      <head>
        <ThemeScript />
        <WeworkPresentationScript />
      </head>
      <body className="font-sans antialiased bg-base text-text-primary" suppressHydrationWarning>
        <CSSLoadFixer />
        <ServiceWorkerRegistration />
        <TelemetryInit />
        <SchemeURLInit />
        <ErrorBoundary>
          <ThemeProvider>
            <TooltipProvider>
              <RuntimeConfigInit>
                <MockInit>
                  <I18nProvider>
                    <ImpersonationStatus />
                    <AuthGuard>
                      <SchemeURLDialogBridgeClient />
                      {children}
                    </AuthGuard>
                  </I18nProvider>
                </MockInit>
              </RuntimeConfigInit>
            </TooltipProvider>
          </ThemeProvider>
        </ErrorBoundary>
        <Toaster />
        <SonnerToaster position="top-center" />
      </body>
    </html>
  )
}
