// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useMemo, useState, type ReactNode } from 'react'
import type { ConnectorProfile } from '@/apis/connectorProfiles'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useTranslation } from '@/hooks/useTranslation'
import { CONNECTOR_SLUG_PATTERN, normalizeConnectorSlug } from './connectorAppConfig'

const MAX_SLUG_LENGTH = 80

function suggestSlug(piece: string, used?: ReadonlySet<string>) {
  const base = `ap-${piece}`
  let slug = base
  for (let index = 2; used?.has(slug); index++) {
    const suffix = `-${index}`
    slug = base.slice(0, MAX_SLUG_LENGTH - suffix.length) + suffix
  }
  return slug
}

export function useConnectorAccess(
  piece: string,
  defaultName: string,
  usedSlugs?: ReadonlySet<string>,
  profile?: ConnectorProfile
) {
  const [restricted, setRestricted] = useState(Boolean(profile?.allowed_roles.length))
  const [roles, setRoles] = useState(profile?.allowed_roles.join('\n') ?? '')
  const [name, setName] = useState(profile?.name ?? defaultName)
  const suggestion = useMemo(() => suggestSlug(piece, usedSlugs), [piece, usedSlugs])
  const [customSlug, setCustomSlug] = useState<string>()
  const slug = profile?.slug ?? customSlug ?? suggestion
  const normalized = profile?.slug ?? normalizeConnectorSlug(slug)
  const taken = !profile && usedSlugs?.has(normalized)
  const validSlug =
    !taken &&
    normalized.startsWith('ap-') &&
    normalized.length > 3 &&
    CONNECTOR_SLUG_PATTERN.test(normalized)
  // A custom role can contain a comma. Preserve it as one grant when editing a release.
  const allowedRoles = restricted
    ? [
        ...new Set(
          roles
            .split('\n')
            .map(role => role.trim())
            .filter(Boolean)
        ),
      ]
    : []
  const invalidRole = allowedRoles.some(role => [...role].length > 20)
  const valid =
    validSlug && Boolean(name.trim()) && !invalidRole && (!restricted || allowedRoles.length > 0)

  return {
    identity: { slug: normalized, name: name.trim(), allowed_roles: allowedRoles },
    valid,
    restricted,
    setRestricted,
    roles,
    setRoles,
    invalidRole,
    name,
    setName,
    slug,
    setCustomSlug,
    taken,
    validSlug,
    editing: Boolean(profile),
  }
}

export function ConnectorAccessFields({
  access,
  saving,
  children,
}: {
  access: ReturnType<typeof useConnectorAccess>
  saving: boolean
  children?: ReactNode
}) {
  const { t } = useTranslation('admin')
  const {
    restricted,
    setRestricted,
    roles,
    setRoles,
    invalidRole,
    name,
    setName,
    slug,
    setCustomSlug,
    taken,
    validSlug,
    editing,
  } = access
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <div className="space-y-1.5">
        <Label htmlFor="import-connector-name">{t('connector_apps.fields.name')}</Label>
        <Input
          id="import-connector-name"
          data-testid="import-connector-name"
          className="max-md:h-11"
          required
          disabled={saving}
          maxLength={128}
          value={name}
          onChange={event => setName(event.target.value)}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="import-connector-slug">{t('connector_apps.fields.slug')}</Label>
        <Input
          id="import-connector-slug"
          data-testid="import-connector-slug"
          className="max-md:h-11"
          required
          disabled={saving || editing}
          autoCapitalize="none"
          spellCheck={false}
          maxLength={MAX_SLUG_LENGTH}
          aria-invalid={!validSlug}
          aria-describedby={validSlug ? undefined : 'import-connector-slug-error'}
          value={slug}
          onChange={event => setCustomSlug(event.target.value)}
        />
        {!validSlug && (
          <p id="import-connector-slug-error" className="text-xs text-error">
            {t(taken ? 'connector_apps.import.slug_taken' : 'connector_apps.import.slug_hint')}
          </p>
        )}
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="import-connector-visibility">{t('connector_apps.fields.visibility')}</Label>
        <Select
          disabled={saving}
          value={restricted ? 'roles' : 'all'}
          onValueChange={value => setRestricted(value === 'roles')}
        >
          <SelectTrigger
            id="import-connector-visibility"
            data-testid="import-connector-visibility"
            className="bg-surface max-md:h-11"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {['all', 'roles'].map(value => (
              <SelectItem
                key={value}
                value={value}
                data-testid={`import-visibility-${value}`}
                className="max-md:min-h-11"
              >
                {t(`connector_apps.visibility.${value}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {restricted && (
        <div className="space-y-1.5">
          <Label htmlFor="import-connector-roles">{t('connector_apps.fields.allowed_roles')}</Label>
          <Textarea
            id="import-connector-roles"
            data-testid="import-connector-roles"
            className="min-h-11 py-2 md:min-h-10"
            rows={1}
            required
            aria-invalid={invalidRole}
            aria-describedby="import-roles-hint"
            disabled={saving}
            value={roles}
            onChange={event => setRoles(event.target.value)}
          />
          <p
            id="import-roles-hint"
            className={invalidRole ? 'text-xs text-error' : 'text-xs text-text-muted'}
          >
            {t('connector_apps.import.roles_hint')}
          </p>
        </div>
      )}

      {children}
    </div>
  )
}
