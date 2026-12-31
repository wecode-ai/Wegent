// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useState, useRef, useEffect, useCallback, useMemo } from 'react'
import dynamic from 'next/dynamic'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { useUser } from '@/features/common/UserContext'
import { isDirectSession } from '@/apis/user'
import { useSessionToken } from '@/hooks/useSessionToken'
import { useTranslation, languageNames } from '@/hooks/useTranslation'
import { DocsButton } from '@/features/layout/DocsButton'
import { FeedbackButton } from '@/features/layout/FeedbackButton'
import { ThemeToggle } from '@/features/theme/ThemeToggle'
import { paths } from '@/config/paths'
import { getRuntimeConfigSync } from '@/lib/runtime-config'
import { CodeXml, UserRound, UserRoundCog } from 'lucide-react'
import {
  Cog6ToothIcon,
  ArrowRightOnRectangleIcon,
  ChevronUpIcon,
  ShieldCheckIcon,
  LanguageIcon,
  UsersIcon,
} from '@heroicons/react/24/outline'

interface UserFloatingMenuProps {
  className?: string
}

const AccountDialog = dynamic(() => import('./AccountDialog'))

export function UserFloatingMenu({ className = '' }: UserFloatingMenuProps) {
  const { t, changeLanguage, getCurrentLanguage, getSupportedLanguages } = useTranslation('common')
  const router = useRouter()
  const { user, logout } = useUser()
  const [isExpanded, setIsExpanded] = useState(false)
  const [showAccounts, setShowAccounts] = useState(false)
  const sessionToken = useSessionToken()
  const direct = useMemo(() => user && isDirectSession(sessionToken, user), [sessionToken, user])
  const containerRef = useRef<HTMLDivElement>(null)

  const email = user?.email?.trim()
  const userDisplayName = user?.user_name?.trim() || email || t('common:user.default_name')
  const isAdmin = user?.role === 'admin'
  const currentLanguage = getCurrentLanguage()
  const supportedLanguages = getSupportedLanguages()
  const appVersion = getRuntimeConfigSync().appVersion

  const handleLanguageClick = () => {
    const currentIndex = supportedLanguages.indexOf(currentLanguage)
    const nextIndex = (currentIndex + 1) % supportedLanguages.length
    const nextLang = supportedLanguages[nextIndex]
    changeLanguage(nextLang)
    setIsExpanded(false)
  }

  // Toggle menu on click
  const handleToggleMenu = () => {
    setIsExpanded(prev => !prev)
  }

  const handleSettingsClick = () => {
    router.push(paths.settings.root.getHref())
    setIsExpanded(false)
  }

  const handleGroupManagerClick = () => {
    router.push(paths.settings.groupManager.getHref())
    setIsExpanded(false)
  }

  const handleLogout = () => {
    logout()
    setIsExpanded(false)
  }

  // Close menu when clicking outside
  const handleClickOutside = useCallback((event: MouseEvent) => {
    if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
      setIsExpanded(false)
    }
  }, [])

  // Close menu on Escape key
  const handleKeyDown = useCallback((event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      setIsExpanded(false)
    }
  }, [])

  // Add/remove event listeners
  useEffect(() => {
    if (isExpanded) {
      document.addEventListener('mousedown', handleClickOutside)
      document.addEventListener('keydown', handleKeyDown)
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [isExpanded, handleClickOutside, handleKeyDown])

  return (
    <div ref={containerRef} className={`relative z-30 ${className}`}>
      {/* User avatar button */}
      <button
        type="button"
        data-testid="user-floating-menu-toggle"
        onClick={handleToggleMenu}
        aria-expanded={isExpanded}
        aria-haspopup="true"
        className="w-full flex items-center gap-2 px-3 py-2 rounded-lg hover:bg-muted transition-all duration-200 group"
      >
        <div className="w-8 h-8 shrink-0 rounded-full bg-muted flex items-center justify-center">
          <UserRound aria-hidden className="size-4 text-text-secondary" />
        </div>
        <div className="flex flex-col items-start flex-1 min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="text-sm font-medium text-text-primary leading-tight truncate">
              {userDisplayName}
            </span>
            <Cog6ToothIcon
              className="w-4 h-4 text-primary/70 group-hover:text-primary group-hover:rotate-45 transition-all duration-300"
              title={t('common:navigation.settings')}
            />
          </div>
          <div className="flex items-center gap-1.5">
            {isAdmin && (
              <span className="text-xs text-primary flex items-center gap-0.5">
                <ShieldCheckIcon className="w-3 h-3" />
                Admin
              </span>
            )}
            <span className="text-xs text-text-muted/60" data-testid="app-version">
              v{appVersion}
            </span>
          </div>
        </div>
        <ChevronUpIcon
          className={`w-3.5 h-3.5 text-text-muted transition-transform duration-200 flex-shrink-0 ${
            isExpanded ? 'rotate-180' : ''
          }`}
        />
      </button>

      {/* Expanded menu */}
      <div
        role="menu"
        aria-label={t('common:user.menu', 'User menu')}
        className={`absolute bottom-full left-0 z-40 mb-2 max-h-[calc(100dvh-8rem)] min-w-[200px] rounded-xl bg-surface border border-border overflow-y-auto transition-all duration-200 ease-out ${
          isExpanded
            ? 'opacity-100 translate-y-0 pointer-events-auto'
            : 'opacity-0 translate-y-2 pointer-events-none'
        }`}
        style={{ boxShadow: 'var(--shadow-popover)' }}
      >
        {/* Menu items */}
        <div className="py-1">
          {email && email !== userDisplayName && (
            <div className="truncate px-3 py-2 text-xs text-text-secondary" title={email}>
              {email}
            </div>
          )}
          {direct && (
            <button
              type="button"
              role="menuitem"
              data-testid="user-floating-menu-accounts"
              onClick={() => {
                setIsExpanded(false)
                setShowAccounts(true)
              }}
              className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-sm text-text-primary hover:bg-muted"
            >
              <UserRoundCog aria-hidden className="size-4 text-text-muted" />
              {t('impersonation.title')}
            </button>
          )}
          {/* Settings */}
          <button
            type="button"
            role="menuitem"
            onClick={handleSettingsClick}
            className="w-full flex items-center gap-3 px-3 py-2 text-sm text-text-primary hover:bg-muted transition-colors duration-150"
          >
            <Cog6ToothIcon className="w-4 h-4 text-text-muted" />
            {t('common:navigation.settings')}
          </button>

          <button
            type="button"
            role="menuitem"
            data-testid="developer-center-link"
            onClick={() => {
              router.push(paths.developer.getHref())
              setIsExpanded(false)
            }}
            className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-sm text-text-primary hover:bg-muted"
          >
            <CodeXml className="h-4 w-4 text-text-muted" />
            {t('common:navigation.developerCenter')}
          </button>

          {/* Group Manager */}
          <button
            type="button"
            role="menuitem"
            onClick={handleGroupManagerClick}
            className="w-full flex items-center gap-3 px-3 py-2 text-sm text-text-primary hover:bg-muted transition-colors duration-150"
          >
            <UsersIcon className="w-4 h-4 text-text-muted" />
            {t('common:settings.groupManager')}
          </button>

          {/* Docs */}
          <DocsButton showLabel className="w-full px-3 py-2" onClick={() => setIsExpanded(false)} />

          {/* Feedback */}
          <FeedbackButton
            showLabel
            className="w-full px-3 py-2"
            onClick={() => setIsExpanded(false)}
          />

          {/* Theme toggle */}
          <ThemeToggle
            showLabel
            className="w-full px-3 py-2"
            onToggle={() => setIsExpanded(false)}
          />

          {/* Language Switcher */}
          <button
            type="button"
            role="menuitem"
            onClick={handleLanguageClick}
            className="w-full flex items-center gap-3 px-3 py-2 text-sm text-text-primary hover:bg-muted transition-colors duration-150"
          >
            <LanguageIcon className="w-4 h-4 text-text-muted" />
            {languageNames[currentLanguage] || currentLanguage}
          </button>

          {/* Admin link */}
          {isAdmin && (
            <>
              <div className="my-1 mx-2 h-px bg-border/60" />
              <Link
                href="/admin"
                onClick={() => setIsExpanded(false)}
                role="menuitem"
                className="w-full flex items-center gap-3 px-3 py-2 text-sm text-text-primary hover:bg-muted transition-colors duration-150"
              >
                <ShieldCheckIcon className="w-4 h-4 text-primary" />
                {t('common:navigation.admin', 'Admin')}
              </Link>
            </>
          )}

          {/* Logout */}
          <div className="my-1 mx-2 h-px bg-border/60" />
          <button
            type="button"
            role="menuitem"
            data-testid="user-floating-menu-logout"
            onClick={handleLogout}
            className="w-full flex items-center gap-3 px-3 py-2 text-sm text-text-primary hover:bg-muted transition-colors duration-150"
          >
            <ArrowRightOnRectangleIcon className="w-4 h-4 text-text-muted" />
            {t('common:user.logout')}
          </button>
        </div>
      </div>
      {showAccounts && user && direct && (
        <AccountDialog key={user.id} user={user} onClose={() => setShowAccounts(false)} />
      )}
    </div>
  )
}
