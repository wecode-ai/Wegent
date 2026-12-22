// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import React, { useCallback, useState, useEffect, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import { Progress } from '@/components/ui/progress'
import { Loader2 } from 'lucide-react'
import { BeakerIcon, CheckCircleIcon, XCircleIcon } from '@heroicons/react/24/outline'
import { useTranslation } from '@/hooks/useTranslation'
import {
  shellApis,
  UnifiedShell,
  ImageCheckResult,
  ValidationStage,
  ValidationStatusResponse,
} from '@/apis/shells'
import SoftwareRequirements from './SoftwareRequirements'
import { CapabilityScopeSelector } from '@/features/resource-library/components/CapabilityScopeSelector'
import { useCapabilityPublicationScope } from '@/features/resource-library/useCapabilityPublicationScope'
import type { Group } from '@/types/group'

// Polling configuration
const POLLING_INTERVAL = 2000 // 2 seconds
const MAX_POLLING_COUNT = 60 // 60 * 2s = 120 seconds timeout

// Stage progress mapping
const STAGE_PROGRESS: Record<ValidationStage, number> = {
  submitted: 10,
  pulling_image: 30,
  starting_container: 50,
  running_checks: 70,
  completed: 100,
}

function getValidationFailureMessage(
  result: ValidationStatusResponse,
  t: ReturnType<typeof useTranslation>['t']
) {
  switch (result.stage) {
    case 'image_not_found':
      return t('common:shells.image_not_found')
    case 'image_pull_denied':
      return t('common:shells.image_pull_denied')
    case 'image_unavailable':
      return t('common:shells.image_unavailable')
    default:
      return result.errorMessage || t('common:shells.validation_not_passed')
  }
}

interface ShellEditDialogProps {
  open: boolean
  shell: UnifiedShell | null
  onClose: () => void
  toast: ReturnType<typeof import('@/hooks/use-toast').useToast>['toast']
  scope?: 'personal' | 'group' | 'all'
  groupName?: string
  publicationGroups?: Group[]
}

const ShellEditDialog: React.FC<ShellEditDialogProps> = ({
  open,
  shell,
  onClose,
  toast,
  scope = 'personal',
  groupName,
  publicationGroups,
}) => {
  const { t } = useTranslation()
  const isEditing = !!shell
  const publicationNamespace =
    shell?.namespace || (scope === 'group' && groupName ? groupName : 'default')
  const publicationScope = useCapabilityPublicationScope({
    enabled: publicationGroups !== undefined,
    open,
    resourceType: 'shell',
    sourceName: shell?.name,
    sourceNamespace: publicationNamespace,
    groups: publicationGroups || [],
    defaultTarget: publicationNamespace === 'default' ? 'personal' : 'team',
    defaultGroupNames: publicationNamespace === 'default' ? [] : [publicationNamespace],
  })

  // Form state
  const [name, setName] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [baseShellRef, setBaseShellRef] = useState('')
  const [baseImage, setBaseImage] = useState('')
  const [originalBaseImage, setOriginalBaseImage] = useState('')
  const [requiresWorkspace, setRequiresWorkspace] = useState(true)
  const [saving, setSaving] = useState(false)
  const [validating, setValidating] = useState(false)
  const [_validationId, setValidationId] = useState<string | null>(null)
  const pollingRef = useRef<NodeJS.Timeout | null>(null)
  const [validationStatus, setValidationStatus] = useState<{
    status: ValidationStage | 'error' | 'success' | 'failed'
    message: string
    progress: number
    valid?: boolean
    checks?: ImageCheckResult[]
    errors?: string[]
  } | null>(null)

  // Available base shells (public local_engine shells)
  const [baseShells, setBaseShells] = useState<UnifiedShell[]>([])
  const [loadingBaseShells, setLoadingBaseShells] = useState(true)

  // Cleanup polling on unmount
  useEffect(() => {
    return () => {
      if (pollingRef.current) {
        clearInterval(pollingRef.current)
      }
    }
  }, [])

  // Reset form when dialog opens/closes or shell changes
  useEffect(() => {
    if (open) {
      if (shell) {
        setName(shell.name || '')
        setDisplayName(shell.displayName || '')
        setBaseShellRef(shell.baseShellRef || '')
        setBaseImage(shell.baseImage || '')
        setOriginalBaseImage(shell.baseImage || '')
        // Default requiresWorkspace based on executionType if not explicitly set
        setRequiresWorkspace(
          shell.requiresWorkspace !== undefined
            ? shell.requiresWorkspace
            : shell.executionType !== 'external_api'
        )
      } else {
        // Reset for new shell
        setName('')
        setDisplayName('')
        setBaseShellRef('')
        setBaseImage('')
        setOriginalBaseImage('')
        setRequiresWorkspace(true) // Default to true for new shells
      }
      setValidationStatus(null)
      setValidationId(null)
      if (pollingRef.current) {
        clearInterval(pollingRef.current)
        pollingRef.current = null
      }
    }
  }, [open, shell])

  // Fetch base shells
  useEffect(() => {
    const fetchBaseShells = async () => {
      try {
        const shells = await shellApis.getLocalEngineShells()
        setBaseShells(shells)
      } catch (error) {
        console.error('Failed to fetch base shells:', error)
      } finally {
        setLoadingBaseShells(false)
      }
    }
    if (open) {
      fetchBaseShells()
    }
  }, [open])

  // Start polling for validation status
  const startPolling = useCallback(
    (validationIdToCheck: string) => {
      if (pollingRef.current) {
        clearInterval(pollingRef.current)
      }

      let count = 0

      pollingRef.current = setInterval(async () => {
        count++

        if (count >= MAX_POLLING_COUNT) {
          // Timeout
          clearInterval(pollingRef.current!)
          pollingRef.current = null
          setValidating(false)
          setValidationStatus({
            status: 'error',
            message: t('common:shells.validation_timeout'),
            progress: 0,
            valid: false,
            errors: [t('common:shells.validation_timeout')],
          })
          toast({
            variant: 'destructive',
            title: t('common:shells.validation_failed'),
            description: t('common:shells.validation_timeout'),
          })
          return
        }

        try {
          const result: ValidationStatusResponse =
            await shellApis.getValidationStatus(validationIdToCheck)

          // Update validation status display
          setValidationStatus({
            status: result.status,
            message: result.stage,
            progress: result.progress,
            valid: result.valid ?? undefined,
            checks: result.checks ?? undefined,
            errors: result.errors ?? undefined,
          })

          // Check if validation is completed
          if (result.status === 'completed') {
            clearInterval(pollingRef.current!)
            pollingRef.current = null
            setValidating(false)

            if (result.valid === true) {
              setValidationStatus({
                status: 'success',
                message: t('common:shells.validation_passed'),
                progress: 100,
                valid: true,
                checks: result.checks ?? undefined,
              })
              toast({
                title: t('common:shells.validation_success'),
              })
            } else {
              const message = getValidationFailureMessage(result, t)
              setValidationStatus({
                status: 'failed',
                message,
                progress: 100,
                valid: false,
                checks: result.checks ?? undefined,
                errors: result.errors ?? undefined,
              })
              toast({
                variant: 'destructive',
                title: t('common:shells.validation_failed'),
                description: message,
              })
            }
          }
        } catch (error) {
          console.error('Failed to poll validation status:', error)
          // Don't stop polling on transient errors, just log it
        }
      }, POLLING_INTERVAL)
    },
    [t, toast]
  )

  const handleValidateImage = async () => {
    if (!baseImage || !baseShellRef) {
      toast({
        variant: 'destructive',
        title: t('common:shells.errors.base_image_and_shell_required'),
      })
      return
    }

    // Find the runtime for selected base shell
    const selectedBaseShell = baseShells.find(s => s.name === baseShellRef)
    if (!selectedBaseShell) {
      toast({
        variant: 'destructive',
        title: t('common:shells.errors.base_shell_not_found'),
      })
      return
    }

    setValidating(true)
    setValidationStatus({
      status: 'submitted',
      message: t('common:shells.validation_stage_submitted'),
      progress: STAGE_PROGRESS.submitted,
    })

    try {
      const result = await shellApis.validateImage({
        image: baseImage,
        shellType: selectedBaseShell.shellType,
        shellName: name || undefined,
      })

      // Handle different response statuses
      if (result.status === 'skipped') {
        // Dify type - validation not needed
        setValidating(false)
        setValidationStatus({
          status: 'success',
          message: result.message,
          progress: 100,
          valid: true,
          checks: [],
          errors: [],
        })
        toast({
          title: t('common:shells.validation_skipped'),
          description: result.message,
        })
      } else if (result.status === 'submitted' && result.validationId) {
        // Async validation task submitted - start polling
        setValidationId(result.validationId)
        startPolling(result.validationId)
        toast({
          title: t('common:shells.validation_submitted'),
          description: t('common:shells.validation_async_hint'),
        })
      } else if (result.status === 'error') {
        // Error submitting validation
        setValidating(false)
        setValidationStatus({
          status: 'error',
          message: result.message,
          progress: 0,
          valid: false,
          errors: result.errors || [],
        })
        toast({
          variant: 'destructive',
          title: t('common:shells.validation_failed'),
          description: result.message,
        })
      }
    } catch (error) {
      setValidating(false)
      setValidationStatus({
        status: 'error',
        message: (error as Error).message,
        progress: 0,
        valid: false,
        errors: [(error as Error).message],
      })
      toast({
        variant: 'destructive',
        title: t('common:shells.validation_failed'),
        description: (error as Error).message,
      })
    }
  }

  // Check if save button should be disabled
  const isSaveDisabled = useCallback(() => {
    // If there's no baseImage, no validation needed
    if (!baseImage) return false

    // In edit mode, if baseImage hasn't changed, no re-validation needed
    if (isEditing && baseImage === originalBaseImage) return false

    // If there's a baseImage, validation must pass
    if (!validationStatus) return true
    if (validationStatus.status !== 'success' || validationStatus.valid !== true) return true

    return false
  }, [baseImage, isEditing, originalBaseImage, validationStatus])

  const getSaveButtonTooltip = useCallback(() => {
    if (isSaveDisabled()) {
      return t('common:shells.validation_required')
    }
    return undefined
  }, [isSaveDisabled, t])

  const handleSave = async () => {
    // Validation
    if (!name.trim()) {
      toast({
        variant: 'destructive',
        title: t('common:shells.errors.name_required'),
      })
      return
    }

    // Validate name format (lowercase letters, numbers, and hyphens only)
    const nameRegex = /^[a-z0-9][a-z0-9-]*[a-z0-9]$|^[a-z0-9]$/
    if (!nameRegex.test(name)) {
      toast({
        variant: 'destructive',
        title: t('common:shells.errors.name_invalid'),
      })
      return
    }

    if (!isEditing) {
      if (!baseShellRef) {
        toast({
          variant: 'destructive',
          title: t('common:shells.errors.base_shell_required'),
        })
        return
      }

      if (!baseImage.trim()) {
        toast({
          variant: 'destructive',
          title: t('common:shells.errors.base_image_required'),
        })
        return
      }

      // Validation for group scope: must have groupName
      if (scope === 'group' && !groupName) {
        toast({
          variant: 'destructive',
          title: t('common:shells.errors.group_required'),
          description: t('common:shells.errors.group_required_hint'),
        })
        return
      }
    }

    if (
      publicationGroups &&
      publicationScope.target === 'team' &&
      publicationScope.groupNames.length === 0
    ) {
      toast({
        variant: 'destructive',
        title: t('resource-library:new_capability.select_groups'),
      })
      return
    }

    setSaving(true)
    try {
      if (isEditing && shell) {
        await shellApis.updateShell(shell.name, {
          displayName: displayName.trim() || undefined,
          baseImage: baseImage.trim() || undefined,
          requiresWorkspace,
        })
      } else {
        await shellApis.createShell(
          {
            name: name.trim(),
            displayName: displayName.trim() || undefined,
            baseShellRef,
            baseImage: baseImage.trim(),
            requiresWorkspace,
          },
          scope === 'group' ? groupName : undefined
        )
      }

      if (publicationGroups) {
        await publicationScope.savePublicationScope({
          sourceName: name.trim(),
          sourceNamespace: publicationNamespace,
          displayName: displayName.trim() || name.trim(),
        })
      }
      toast({
        title: isEditing ? t('common:shells.update_success') : t('common:shells.create_success'),
      })
      onClose()
    } catch (error) {
      toast({
        variant: 'destructive',
        title: isEditing
          ? t('common:shells.errors.update_failed')
          : t('common:shells.errors.create_failed'),
        description: (error as Error).message,
      })
    } finally {
      setSaving(false)
    }
  }

  const handleClose = useCallback(() => {
    // Clean up polling when closing
    if (pollingRef.current) {
      clearInterval(pollingRef.current)
      pollingRef.current = null
    }
    onClose()
  }, [onClose])

  // Get stage display text
  const getStageDisplayText = (status: ValidationStage | 'error' | 'success' | 'failed') => {
    switch (status) {
      case 'submitted':
        return t('common:shells.validation_stage_submitted')
      case 'pulling_image':
        return t('common:shells.validation_stage_pulling')
      case 'starting_container':
        return t('common:shells.validation_stage_starting')
      case 'running_checks':
        return t('common:shells.validation_stage_checking')
      case 'completed':
      case 'success':
        return t('common:shells.validation_passed')
      case 'failed':
      case 'error':
        return t('common:shells.validation_not_passed')
      default:
        return status
    }
  }

  return (
    <Dialog open={open} onOpenChange={open => !open && handleClose()}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>
            {isEditing ? t('common:shells.edit_title') : t('common:shells.create_title')}
          </DialogTitle>
          <DialogDescription>{t('common:shells.description')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-4">
          {/* Shell Name and Display Name - Two columns */}
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-2">
              <Label htmlFor="name" className="text-sm font-medium">
                {t('common:shells.shell_name')} <span className="text-red-400">*</span>
              </Label>
              <Input
                id="name"
                value={name}
                onChange={e => setName(e.target.value)}
                placeholder="my-custom-shell"
                disabled={isEditing}
                className="bg-base"
              />
              <p className="text-xs text-text-muted">
                {isEditing ? t('common:shells.name_readonly_hint') : t('common:shells.name_hint')}
              </p>
            </div>

            <div className="space-y-2">
              <Label htmlFor="displayName" className="text-sm font-medium">
                {t('common:shells.display_name')}
              </Label>
              <Input
                id="displayName"
                value={displayName}
                onChange={e => setDisplayName(e.target.value)}
                placeholder={t('common:shells.display_name_placeholder')}
                className="bg-base"
              />
              <p className="text-xs text-text-muted">{t('common:shells.display_name_hint')}</p>
            </div>
          </div>

          {/* Base Shell Reference */}
          <div className="space-y-2">
            <Label htmlFor="baseShellRef" className="text-sm font-medium">
              {t('common:shells.base_shell')} <span className="text-red-400">*</span>
            </Label>
            <Select
              value={baseShellRef}
              onValueChange={setBaseShellRef}
              disabled={isEditing || loadingBaseShells}
            >
              <SelectTrigger className="bg-base">
                <SelectValue placeholder={t('common:shells.select_base_shell')} />
              </SelectTrigger>
              <SelectContent>
                {baseShells.map(baseShell => (
                  <SelectItem key={baseShell.name} value={baseShell.name}>
                    <div className="flex items-center gap-2">
                      <span>{baseShell.displayName || baseShell.name}</span>
                      <span className="text-xs text-text-muted">({baseShell.shellType})</span>
                    </div>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-text-muted">{t('common:shells.base_shell_hint')}</p>

            {/* Software Requirements Display */}
            {baseShellRef &&
              (() => {
                const selectedShell = baseShells.find(s => s.name === baseShellRef)
                return selectedShell ? (
                  <SoftwareRequirements shellType={selectedShell.shellType} />
                ) : null
              })()}
          </div>

          {/* Requires Workspace Toggle - only show for local_engine shells */}
          {baseShellRef &&
            (() => {
              const selectedShell = baseShells.find(s => s.name === baseShellRef)
              // Only show for local_engine shells (ClaudeCode, Agno)
              if (selectedShell?.executionType !== 'local_engine') return null
              return (
                <div className="flex items-center justify-between py-3 px-1">
                  <div className="space-y-0.5">
                    <Label htmlFor="requiresWorkspace" className="text-sm font-medium">
                      {t('common:shells.requires_workspace')}
                    </Label>
                    <p className="text-xs text-text-muted">
                      {t('common:shells.requires_workspace_hint')}
                    </p>
                  </div>
                  <Switch
                    id="requiresWorkspace"
                    checked={requiresWorkspace}
                    onCheckedChange={setRequiresWorkspace}
                  />
                </div>
              )
            })()}

          {/* Base Image */}
          <div className="space-y-2">
            <Label htmlFor="baseImage" className="text-sm font-medium">
              {t('common:shells.base_image')} <span className="text-red-400">*</span>
            </Label>
            <Input
              id="baseImage"
              value={baseImage}
              onChange={e => {
                setBaseImage(e.target.value)
                // Reset validation status on change
                setValidationStatus(null)
                setValidationId(null)
                if (pollingRef.current) {
                  clearInterval(pollingRef.current)
                  pollingRef.current = null
                }
              }}
              placeholder="ghcr.io/your-org/your-image:latest"
              className="bg-base"
            />
            <p className="text-xs text-text-muted">{t('common:shells.base_image_hint')}</p>

            {/* Validation Status */}
            {validationStatus && (
              <div
                className={`mt-3 p-3 rounded-md border ${
                  validationStatus.status === 'success' || validationStatus.valid === true
                    ? 'bg-green-50 border-green-200 dark:bg-green-900/20 dark:border-green-800'
                    : validationStatus.status === 'submitted' ||
                        validationStatus.status === 'pulling_image' ||
                        validationStatus.status === 'starting_container' ||
                        validationStatus.status === 'running_checks'
                      ? 'bg-blue-50 border-blue-200 dark:bg-blue-900/20 dark:border-blue-800'
                      : 'bg-red-50 border-red-200 dark:bg-red-900/20 dark:border-red-800'
                }`}
              >
                <div className="flex items-center gap-2 mb-2">
                  {validationStatus.status === 'success' || validationStatus.valid === true ? (
                    <CheckCircleIcon className="w-5 h-5 text-green-600 dark:text-green-400" />
                  ) : validationStatus.status === 'submitted' ||
                    validationStatus.status === 'pulling_image' ||
                    validationStatus.status === 'starting_container' ||
                    validationStatus.status === 'running_checks' ? (
                    <Loader2 className="w-5 h-5 text-blue-600 dark:text-blue-400 animate-spin" />
                  ) : (
                    <XCircleIcon className="w-5 h-5 text-red-600 dark:text-red-400" />
                  )}
                  <span
                    className={`font-medium ${
                      validationStatus.status === 'success' || validationStatus.valid === true
                        ? 'text-green-700 dark:text-green-300'
                        : validationStatus.status === 'submitted' ||
                            validationStatus.status === 'pulling_image' ||
                            validationStatus.status === 'starting_container' ||
                            validationStatus.status === 'running_checks'
                          ? 'text-blue-700 dark:text-blue-300'
                          : 'text-red-700 dark:text-red-300'
                    }`}
                  >
                    {getStageDisplayText(validationStatus.status)}
                  </span>
                </div>

                {/* Progress bar for in-progress validation */}
                {validating && validationStatus.progress > 0 && (
                  <div className="mb-2">
                    <Progress value={validationStatus.progress} className="h-2" />
                    <p className="text-xs text-text-muted mt-1">
                      {validationStatus.message} ({validationStatus.progress}%)
                    </p>
                  </div>
                )}

                {!validating && (
                  <p className="text-sm text-text-secondary">{validationStatus.message}</p>
                )}

                {validationStatus.checks && validationStatus.checks.length > 0 && (
                  <ul className="mt-2 space-y-1 text-sm">
                    {validationStatus.checks.map((check, index) => (
                      <li key={index} className="flex items-center gap-2">
                        {check.status === 'pass' ? (
                          <CheckCircleIcon className="w-4 h-4 text-green-600 dark:text-green-400" />
                        ) : (
                          <XCircleIcon className="w-4 h-4 text-red-600 dark:text-red-400" />
                        )}
                        <span className="text-text-secondary">
                          {check.name}
                          {check.version && ` (${check.version})`}
                          {check.message && `: ${check.message}`}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                {validationStatus.errors && validationStatus.errors.length > 0 && (
                  <ul className="mt-2 space-y-1 text-sm text-red-600 dark:text-red-400">
                    {validationStatus.errors.map((error, index) => (
                      <li key={index}>{error}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {/* Validation required hint when save is disabled */}
            {isSaveDisabled() && !validating && (
              <p className="text-xs text-amber-600 dark:text-amber-400 mt-2">
                {t('common:shells.validation_required')}
              </p>
            )}
          </div>

          {publicationGroups && (
            <div data-testid="shell-publish-scope-section">
              <CapabilityScopeSelector
                value={publicationScope.target}
                groups={publicationScope.writableGroups}
                groupNames={publicationScope.groupNames}
                onChange={publicationScope.handleChange}
                existingResource={isEditing}
                multipleGroups
              />
            </div>
          )}
        </div>

        <DialogFooter className="flex items-center justify-between sm:justify-between">
          <Button
            variant="outline"
            onClick={handleValidateImage}
            disabled={validating || !baseImage || !baseShellRef}
          >
            {validating ? (
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            ) : (
              <BeakerIcon className="w-4 h-4 mr-1" />
            )}
            {t('common:shells.validate')}
          </Button>
          <div className="flex gap-2">
            <Button variant="outline" onClick={handleClose}>
              {t('common:actions.cancel')}
            </Button>
            <Button
              onClick={handleSave}
              disabled={saving || validating || isSaveDisabled() || publicationScope.loading}
              title={getSaveButtonTooltip()}
              className="bg-primary hover:bg-primary/90"
            >
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {saving ? t('common:actions.saving') : t('common:actions.save')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default ShellEditDialog
