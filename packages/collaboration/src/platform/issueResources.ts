import type { WorkspaceStandInSettings } from '../ports/SharedWorkspaceApi'

export interface IssueAgentOffer {
  grant_id: string
  name: string
}

export interface IssueAgentOffers {
  offered_device?: IssueAgentOffer
  offered_model?: IssueAgentOffer
}

export interface IssueRunSettingsDraft extends WorkspaceStandInSettings {
  personalDevice?: boolean
  personalModel?: boolean
}

export function selectedIssueOffers(
  offers: IssueAgentOffers,
  draft: Pick<IssueRunSettingsDraft, 'personalDevice' | 'personalModel'>
) {
  return {
    offered_device: draft.personalDevice ? undefined : offers.offered_device,
    offered_model: draft.personalModel ? undefined : offers.offered_model,
  }
}

// Each dimension has a single source. Never submit both a grant and a private identity.
export function offeredRunInput(
  message: string,
  offers: IssueAgentOffers,
  device: { device_id: string; status: string } | null,
  model: WorkspaceStandInSettings['model']
) {
  const { offered_device: runner, offered_model: provider } = offers
  if (!runner && device?.status !== 'online') return
  if (!provider && (model?.source !== 'cloud' || !model.cloud_model)) return
  return {
    message,
    ...(runner ? { device_grant_id: runner.grant_id } : { device_id: device?.device_id }),
    ...(provider
      ? { model_grant_id: provider.grant_id }
      : { model: model?.cloud_model ?? undefined }),
  }
}

export interface IssueAgentBinding {
  executionDeviceId: string
  model: WorkspaceStandInSettings['model']
  personalDevice: boolean
  personalModel: boolean
}

export function issueAgentBinding(settings: IssueRunSettingsDraft): IssueAgentBinding {
  const { executionDeviceId, model, personalDevice, personalModel } = settings
  return {
    executionDeviceId,
    model: model ?? null,
    personalDevice: personalDevice ?? true,
    personalModel: personalModel ?? true,
  }
}
