// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import React, { useEffect, useState, useCallback } from 'react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Tag } from '@/components/ui/tag'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Switch } from '@/components/ui/switch'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Bot, Loader2 } from 'lucide-react'
import { PencilIcon, TrashIcon, GlobeAltIcon } from '@heroicons/react/24/outline'
import { useToast } from '@/hooks/use-toast'
import { useTranslation } from '@/hooks/useTranslation'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  adminApis,
  AdminPublicBot,
  AdminPublicBotCreate,
  AdminPublicBotUpdate,
  AdminPublicGhost,
  AdminPublicShell,
  AdminPublicModel,
} from '@/apis/admin'
import UnifiedAddButton from '@/components/common/UnifiedAddButton'
import {
  KnowledgeBaseMultiSelector,
  KnowledgeBindingValidationError,
} from '@/features/settings/components/knowledge/KnowledgeBaseMultiSelector'
import { useKnowledgeBindingValidation } from '@/features/settings/hooks/useKnowledgeBaseOptions'
import { useUser } from '@/features/common/UserContext'
import type { KnowledgeBaseDefaultRef } from '@/types/api'

// Special value for "None" selection
const NONE_VALUE = '__none__'

const PublicBotList: React.FC = () => {
  const { t } = useTranslation('admin')
  const { toast } = useToast()
  const [bots, setBots] = useState<AdminPublicBot[]>([])
  const [_total, setTotal] = useState(0)
  const [page, _setPage] = useState(1)
  const [loading, setLoading] = useState(true)

  // Available resources for selection
  const [ghosts, setGhosts] = useState<AdminPublicGhost[]>([])
  const [shells, setShells] = useState<AdminPublicShell[]>([])
  const [models, setModels] = useState<AdminPublicModel[]>([])
  const [loadingResources, setLoadingResources] = useState(true)
  const [loadingShells, setLoadingShells] = useState(true)

  // Dialog states
  const [isCreateDialogOpen, setIsCreateDialogOpen] = useState(false)
  const [isEditDialogOpen, setIsEditDialogOpen] = useState(false)
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false)
  const [selectedBot, setSelectedBot] = useState<AdminPublicBot | null>(null)

  // Form states
  const [formData, setFormData] = useState<{
    name: string
    namespace: string
    config: string
    is_active: boolean
  }>({
    name: '',
    namespace: 'default',
    config: '{}',
    is_active: true,
  })
  const [defaultKnowledgeBaseRefs, setDefaultKnowledgeBaseRefs] = useState<
    KnowledgeBaseDefaultRef[]
  >([])
  const [configError, setConfigError] = useState('')
  const [saving, setSaving] = useState(false)
  const { user } = useUser()

  const fetchBots = useCallback(async () => {
    setLoading(true)
    try {
      const response = await adminApis.getPublicBots(page, 100)
      setBots(response.items)
      setTotal(response.total)
    } catch (_error) {
      toast({
        variant: 'destructive',
        title: t('public_bots.errors.load_failed'),
      })
    } finally {
      setLoading(false)
    }
  }, [page, toast, t])

  // Fetch available resources (ghosts, shells, models)
  const fetchResources = useCallback(async () => {
    setLoadingResources(true)
    setLoadingShells(true)
    const results = await Promise.allSettled([
      adminApis
        .getPublicGhosts(1, 100)
        .then(response => setGhosts(response.items.filter(g => g.is_active))),
      adminApis
        .getPublicShells(1, 100)
        .then(response => setShells(response.items.filter(s => s.is_active)))
        .finally(() => setLoadingShells(false)),
      adminApis
        .getPublicModels(1, 100)
        .then(response => setModels(response.items.filter(m => m.is_active))),
    ])
    setLoadingResources(false)
    for (const result of results) {
      if (result.status === 'rejected') console.error('Failed to load resources:', result.reason)
    }
  }, [])

  useEffect(() => {
    fetchBots()
  }, [fetchBots])

  // Load resources when dialog opens
  useEffect(() => {
    if (isCreateDialogOpen || isEditDialogOpen) {
      fetchResources()
    }
  }, [isCreateDialogOpen, isEditDialogOpen, fetchResources])

  const validateConfig = (value: string): Record<string, unknown> | null => {
    if (!value.trim()) {
      setConfigError(t('public_bots.errors.config_required'))
      return null
    }
    try {
      const parsed = JSON.parse(value)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        setConfigError(t('public_bots.errors.config_invalid_json'))
        return null
      }
      setConfigError('')
      return parsed as Record<string, unknown>
    } catch {
      setConfigError(t('public_bots.errors.config_invalid_json'))
      return null
    }
  }
  // Helper to extract name from ref (can be object or string for backward compatibility)
  const extractRefName = (ref: unknown): string => {
    if (typeof ref === 'object' && ref !== null) {
      return ((ref as Record<string, unknown>).name as string) || ''
    }
    if (typeof ref === 'string') {
      return ref
    }
    return ''
  }

  // Extract refs from config
  const extractRefsFromConfig = (
    configStr: string
  ): { ghostRef: string; shellRef: string; modelRef: string } => {
    try {
      const config = JSON.parse(configStr)
      const spec = (config.spec as Record<string, unknown>) || {}
      return {
        ghostRef: extractRefName(spec.ghostRef),
        shellRef: extractRefName(spec.shellRef),
        modelRef: extractRefName(spec.modelRef),
      }
    } catch {
      return { ghostRef: '', shellRef: '', modelRef: '' }
    }
  }

  // Update config with new ref value (always use object format)
  const updateConfigWithRef = (
    configStr: string,
    refKey: 'ghostRef' | 'shellRef' | 'modelRef',
    refValue: string
  ): string => {
    try {
      const config = JSON.parse(configStr)
      if (!config.spec || typeof config.spec !== 'object') {
        config.spec = {}
      }
      if (refValue && refValue !== NONE_VALUE) {
        // Always use object format for refs
        config.spec[refKey] = {
          name: refValue,
          namespace: 'default',
        }
      } else {
        delete config.spec[refKey]
      }
      return JSON.stringify(config, null, 2)
    } catch {
      // If config is invalid, return as-is
      return configStr
    }
  }

  // Handle selector change - update config
  const handleRefChange = (refKey: 'ghostRef' | 'shellRef' | 'modelRef', value: string) => {
    const newConfig = updateConfigWithRef(
      formData.config,
      refKey,
      value === NONE_VALUE ? '' : value
    )
    setFormData({ ...formData, config: newConfig })
    validateConfig(newConfig)

    if (refKey === 'shellRef') {
      const shellName = value === NONE_VALUE ? '' : value
      const selectedShell = shells.find(shell => shell.name === shellName)
      if (selectedShell?.shell_type === 'Dify') {
        setDefaultKnowledgeBaseRefs([])
      }
    }
  }

  const handleCreateBot = async () => {
    if (bindingBlocksSave) return
    if (!formData.name.trim()) {
      toast({
        variant: 'destructive',
        title: t('public_bots.errors.name_required'),
      })
      return
    }

    const config = validateConfig(formData.config)
    if (!config) {
      toast({
        variant: 'destructive',
        title: t('public_bots.errors.config_invalid_json'),
      })
      return
    }

    setSaving(true)
    try {
      const createKnowledgeBaseRefs = selectedShellType === 'Dify' ? [] : defaultKnowledgeBaseRefs
      const createData: AdminPublicBotCreate = {
        name: formData.name.trim(),
        namespace: formData.namespace.trim() || 'default',
        json: config,
        default_knowledge_base_refs: createKnowledgeBaseRefs,
      }
      await adminApis.createPublicBot(createData)
      toast({ title: t('public_bots.success.created') })
      setIsCreateDialogOpen(false)
      resetForm()
      fetchBots()
    } catch (error) {
      toast({
        variant: 'destructive',
        title: t('public_bots.errors.create_failed'),
        description: (error as Error).message,
      })
    } finally {
      setSaving(false)
    }
  }

  const handleUpdateBot = async () => {
    if (!selectedBot || bindingBlocksSave) return

    // Trim and validate name
    const trimmedName = formData.name.trim()
    const trimmedNamespace = formData.namespace.trim()

    if (!trimmedName) {
      toast({
        variant: 'destructive',
        title: t('public_bots.errors.name_required'),
      })
      return
    }

    const config = validateConfig(formData.config)
    if (!config) {
      toast({
        variant: 'destructive',
        title: t('public_bots.errors.config_invalid_json'),
      })
      return
    }

    setSaving(true)
    try {
      const updateKnowledgeBaseRefs = selectedShellType === 'Dify' ? [] : defaultKnowledgeBaseRefs
      const updateData: AdminPublicBotUpdate = {}
      if (trimmedName !== selectedBot.name) {
        updateData.name = trimmedName
      }
      if (trimmedNamespace !== selectedBot.namespace) {
        updateData.namespace = trimmedNamespace || 'default'
      }
      updateData.json = config
      updateData.default_knowledge_base_refs = updateKnowledgeBaseRefs
      if (formData.is_active !== selectedBot.is_active) {
        updateData.is_active = formData.is_active
      }

      await adminApis.updatePublicBot(selectedBot.id, updateData)
      toast({ title: t('public_bots.success.updated') })
      setIsEditDialogOpen(false)
      resetForm()
      fetchBots()
    } catch (error) {
      toast({
        variant: 'destructive',
        title: t('public_bots.errors.update_failed'),
        description: (error as Error).message,
      })
    } finally {
      setSaving(false)
    }
  }

  const handleDeleteBot = async () => {
    if (!selectedBot) return

    setSaving(true)
    try {
      await adminApis.deletePublicBot(selectedBot.id)
      toast({ title: t('public_bots.success.deleted') })
      setIsDeleteDialogOpen(false)
      setSelectedBot(null)
      fetchBots()
    } catch (error) {
      toast({
        variant: 'destructive',
        title: t('public_bots.errors.delete_failed'),
        description: (error as Error).message,
      })
    } finally {
      setSaving(false)
    }
  }

  const resetForm = () => {
    setFormData({
      name: '',
      namespace: 'default',
      config: '{}',
      is_active: true,
    })
    setDefaultKnowledgeBaseRefs([])
    setConfigError('')
    setSelectedBot(null)
  }

  const openEditDialog = (bot: AdminPublicBot) => {
    setSelectedBot(bot)
    setFormData({
      name: bot.name,
      namespace: bot.namespace,
      config: JSON.stringify(bot.json, null, 2),
      is_active: bot.is_active,
    })
    setDefaultKnowledgeBaseRefs(bot.default_knowledge_base_refs || [])
    setIsEditDialogOpen(true)
  }

  const getDisplayName = (bot: AdminPublicBot): string => {
    return bot.display_name || bot.name
  }

  // Get current refs from config for selector display
  const currentRefs = extractRefsFromConfig(formData.config)
  const selectedShellType =
    shells.find(shell => shell.name === currentRefs.shellRef)?.shell_type ??
    (currentRefs.shellRef === 'Dify'
      ? 'Dify'
      : (shells.find(shell => shell.name === selectedBot?.shell_name)?.shell_type ?? null))
  const showKnowledgeBaseSelector = selectedShellType !== 'Dify'
  const knowledgeBinding = useKnowledgeBindingValidation(
    defaultKnowledgeBaseRefs.map(ref => ref.id),
    user?.id,
    undefined,
    true,
    !loadingShells && showKnowledgeBaseSelector && (isCreateDialogOpen || isEditDialogOpen)
  )
  const bindingBlocksSave =
    knowledgeBinding.blocksSave ||
    (loadingShells && showKnowledgeBaseSelector && defaultKnowledgeBaseRefs.length > 0)

  // Render the resource selector
  const renderResourceSelector = (
    id: string,
    label: string,
    value: string,
    onChange: (value: string) => void,
    options: { name: string; display_name: string | null; namespace: string }[],
    placeholder: string,
    noneLabel: string
  ) => (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Select value={value || NONE_VALUE} onValueChange={onChange}>
        <SelectTrigger id={id}>
          <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE_VALUE}>{noneLabel}</SelectItem>
          {options.map(option => (
            <SelectItem key={option.name} value={option.name}>
              {option.display_name || option.name}
              {option.namespace !== 'default' && (
                <span className="text-text-muted ml-1">({option.namespace})</span>
              )}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )

  return (
    <div className="space-y-3">
      {/* Header */}
      <div>
        <h2 className="text-xl font-semibold text-text-primary mb-1">{t('public_bots.title')}</h2>
        <p className="text-sm text-text-muted">{t('public_bots.description')}</p>
      </div>

      {/* Content Container */}
      <div className="bg-base border border-border rounded-md p-2 w-full max-h-[70vh] flex flex-col overflow-y-auto">
        {/* Loading State */}
        {loading && (
          <div className="flex items-center justify-center py-12">
            <Loader2 className="w-6 h-6 animate-spin text-text-muted" />
          </div>
        )}

        {/* Empty State */}
        {!loading && bots.length === 0 && (
          <div className="flex flex-col items-center justify-center py-12 text-center">
            <Bot className="w-12 h-12 text-text-muted mb-4" />
            <p className="text-text-muted">{t('public_bots.no_bots')}</p>
          </div>
        )}

        {/* Bot List */}
        {!loading && bots.length > 0 && (
          <div className="flex-1 overflow-y-auto space-y-3 p-1">
            {bots.map(bot => (
              <Card
                key={bot.id}
                className="p-4 bg-base hover:bg-hover transition-colors border-l-2 border-l-primary"
              >
                <div className="flex items-center justify-between min-w-0">
                  <div className="flex items-center space-x-3 min-w-0 flex-1">
                    <GlobeAltIcon className="w-5 h-5 text-primary flex-shrink-0" />
                    <div className="flex flex-col justify-center min-w-0 flex-1">
                      <div className="flex items-center space-x-2 min-w-0">
                        <h3 className="text-base font-medium text-text-primary truncate">
                          {getDisplayName(bot)}
                        </h3>
                        {bot.is_active ? (
                          <Tag variant="success">{t('public_bots.status.active')}</Tag>
                        ) : (
                          <Tag variant="error">{t('public_bots.status.inactive')}</Tag>
                        )}
                      </div>
                      <div className="flex items-center gap-2 mt-1 text-xs text-text-muted flex-wrap">
                        <span>
                          {t('public_bots.form.name')}: {bot.name}
                        </span>
                        {bot.ghost_name && (
                          <>
                            <span>*</span>
                            <span>Ghost: {bot.ghost_name}</span>
                          </>
                        )}
                        {bot.shell_name && (
                          <>
                            <span>*</span>
                            <span>Shell: {bot.shell_name}</span>
                          </>
                        )}
                        {bot.model_name && (
                          <>
                            <span>*</span>
                            <span>Model: {bot.model_name}</span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1 flex-shrink-0 ml-3">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      onClick={() => openEditDialog(bot)}
                      title={t('public_bots.edit_bot')}
                    >
                      <PencilIcon className="w-4 h-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8 hover:text-error"
                      onClick={() => {
                        setSelectedBot(bot)
                        setIsDeleteDialogOpen(true)
                      }}
                      title={t('public_bots.delete_bot')}
                    >
                      <TrashIcon className="w-4 h-4" />
                    </Button>
                  </div>
                </div>
              </Card>
            ))}
          </div>
        )}

        {/* Add Button */}
        {!loading && (
          <div className="border-t border-border pt-3 mt-3 bg-base">
            <div className="flex justify-center">
              <UnifiedAddButton onClick={() => setIsCreateDialogOpen(true)}>
                {t('public_bots.create_bot')}
              </UnifiedAddButton>
            </div>
          </div>
        )}
      </div>

      {/* Create Bot Dialog */}
      <Dialog open={isCreateDialogOpen} onOpenChange={setIsCreateDialogOpen}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t('public_bots.create_bot')}</DialogTitle>
            <DialogDescription>{t('public_bots.create_description')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="name">{t('public_bots.form.name')} *</Label>
              <Input
                id="name"
                value={formData.name}
                onChange={e => setFormData({ ...formData, name: e.target.value })}
                placeholder={t('public_bots.form.name_placeholder')}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="namespace">{t('public_bots.form.namespace')}</Label>
              <Input
                id="namespace"
                value={formData.namespace}
                onChange={e => setFormData({ ...formData, namespace: e.target.value })}
                placeholder={t('public_bots.form.namespace_placeholder')}
              />
            </div>

            {/* Resource Selectors */}
            {loadingResources ? (
              <div className="flex items-center justify-center py-4">
                <Loader2 className="w-4 h-4 animate-spin mr-2" />
                <span className="text-sm text-text-muted">{t('common.loading')}</span>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  {renderResourceSelector(
                    'ghost',
                    t('public_bots.form.ghost'),
                    currentRefs.ghostRef,
                    value => handleRefChange('ghostRef', value),
                    ghosts,
                    t('public_bots.form.ghost_placeholder'),
                    t('public_bots.form.ghost_none')
                  )}
                  {renderResourceSelector(
                    'shell',
                    t('public_bots.form.shell'),
                    currentRefs.shellRef,
                    value => handleRefChange('shellRef', value),
                    shells,
                    t('public_bots.form.shell_placeholder'),
                    t('public_bots.form.shell_none')
                  )}
                  {renderResourceSelector(
                    'model',
                    t('public_bots.form.model'),
                    currentRefs.modelRef,
                    value => handleRefChange('modelRef', value),
                    models,
                    t('public_bots.form.model_placeholder'),
                    t('public_bots.form.model_none')
                  )}
                </div>
                {showKnowledgeBaseSelector && (
                  <div className="space-y-2">
                    <Label>{t('common:bot.default_knowledge_bases')}</Label>
                    <KnowledgeBaseMultiSelector
                      value={defaultKnowledgeBaseRefs}
                      onChange={setDefaultKnowledgeBaseRefs}
                      bindingValidation={knowledgeBinding}
                      allowedSources={['organization']}
                    />
                  </div>
                )}
              </>
            )}

            <div className="space-y-2">
              <Label htmlFor="config">{t('public_bots.form.config')} *</Label>
              <Textarea
                id="config"
                value={formData.config}
                onChange={e => {
                  setFormData({ ...formData, config: e.target.value })
                  validateConfig(e.target.value)
                }}
                placeholder={t('public_bots.form.config_placeholder')}
                className={`font-mono text-sm min-h-[200px] ${configError ? 'border-error' : ''}`}
              />
              {configError && <p className="text-xs text-error">{configError}</p>}
              <p className="text-xs text-text-muted">{t('public_bots.form.config_hint')}</p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsCreateDialogOpen(false)}>
              {t('common.cancel')}
            </Button>
            <KnowledgeBindingValidationError validation={knowledgeBinding} />
            <Button
              variant="primary"
              onClick={handleCreateBot}
              disabled={saving || bindingBlocksSave}
            >
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t('common.create')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit Bot Dialog */}
      <Dialog open={isEditDialogOpen} onOpenChange={setIsEditDialogOpen}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t('public_bots.edit_bot')}</DialogTitle>
            <DialogDescription>{t('public_bots.edit_description')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label htmlFor="edit-name">{t('public_bots.form.name')}</Label>
              <Input
                id="edit-name"
                value={formData.name}
                onChange={e => setFormData({ ...formData, name: e.target.value })}
                placeholder={t('public_bots.form.name_placeholder')}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="edit-namespace">{t('public_bots.form.namespace')}</Label>
              <Input
                id="edit-namespace"
                value={formData.namespace}
                onChange={e => setFormData({ ...formData, namespace: e.target.value })}
                placeholder={t('public_bots.form.namespace_placeholder')}
              />
            </div>

            {/* Resource Selectors */}
            {loadingResources ? (
              <div className="flex items-center justify-center py-4">
                <Loader2 className="w-4 h-4 animate-spin mr-2" />
                <span className="text-sm text-text-muted">{t('common.loading')}</span>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  {renderResourceSelector(
                    'edit-ghost',
                    t('public_bots.form.ghost'),
                    currentRefs.ghostRef,
                    value => handleRefChange('ghostRef', value),
                    ghosts,
                    t('public_bots.form.ghost_placeholder'),
                    t('public_bots.form.ghost_none')
                  )}
                  {renderResourceSelector(
                    'edit-shell',
                    t('public_bots.form.shell'),
                    currentRefs.shellRef,
                    value => handleRefChange('shellRef', value),
                    shells,
                    t('public_bots.form.shell_placeholder'),
                    t('public_bots.form.shell_none')
                  )}
                  {renderResourceSelector(
                    'edit-model',
                    t('public_bots.form.model'),
                    currentRefs.modelRef,
                    value => handleRefChange('modelRef', value),
                    models,
                    t('public_bots.form.model_placeholder'),
                    t('public_bots.form.model_none')
                  )}
                </div>
                {showKnowledgeBaseSelector && (
                  <div className="space-y-2">
                    <Label>{t('common:bot.default_knowledge_bases')}</Label>
                    <KnowledgeBaseMultiSelector
                      value={defaultKnowledgeBaseRefs}
                      onChange={setDefaultKnowledgeBaseRefs}
                      bindingValidation={knowledgeBinding}
                      allowedSources={['organization']}
                    />
                  </div>
                )}
              </>
            )}

            <div className="space-y-2">
              <Label htmlFor="edit-config">{t('public_bots.form.config')}</Label>
              <Textarea
                id="edit-config"
                value={formData.config}
                onChange={e => {
                  setFormData({ ...formData, config: e.target.value })
                  validateConfig(e.target.value)
                }}
                placeholder={t('public_bots.form.config_placeholder')}
                className={`font-mono text-sm min-h-[200px] ${configError ? 'border-error' : ''}`}
              />
              {configError && <p className="text-xs text-error">{configError}</p>}
            </div>
            <div className="flex items-center justify-between">
              <Label htmlFor="edit-is-active">{t('public_bots.columns.status')}</Label>
              <div className="flex items-center gap-2">
                <span className="text-sm text-text-muted">
                  {formData.is_active
                    ? t('public_bots.status.active')
                    : t('public_bots.status.inactive')}
                </span>
                <Switch
                  id="edit-is-active"
                  checked={formData.is_active}
                  onCheckedChange={checked => setFormData({ ...formData, is_active: checked })}
                />
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setIsEditDialogOpen(false)}>
              {t('common.cancel')}
            </Button>
            <KnowledgeBindingValidationError validation={knowledgeBinding} />
            <Button
              variant="primary"
              onClick={handleUpdateBot}
              disabled={saving || bindingBlocksSave}
            >
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {t('common.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation Dialog */}
      <AlertDialog open={isDeleteDialogOpen} onOpenChange={setIsDeleteDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('public_bots.confirm.delete_title')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('public_bots.confirm.delete_message', { name: selectedBot?.name })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={handleDeleteBot} className="bg-error hover:bg-error/90">
              {t('common.delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

export default PublicBotList
