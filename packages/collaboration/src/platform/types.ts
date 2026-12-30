// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { ComponentType, ReactNode } from "react";
import type { ProjectSettingsPagesProps } from "../project-manage/ProjectSettingsPages";

import type {
  CollaborationDefaultAssistant,
  CollaborationProject,
  CollaborationView,
  ProjectSettingsSectionId,
} from "../types";
import type { ProjectAgentConfigurationHost } from "../project-agent-config/types";
import type {
  ProjectCreateCollaborationGroupDraft,
  ProjectCreateCollaborationGroupDraftInput,
  ProjectCreateCollaborationGroupGenerationEvent,
  ProjectCreateGenerationModelCatalog,
  ProjectCreateGenerationProgressPhase,
  ProjectCreateResourceSetup,
} from "../project-create/types";

export type InitialIssueAssignee =
  | (import("./personalIssuesApi").IssueResourceInvitation & { instanceId?: string })
  | { kind: "human"; id: number; name: string };
export type CollaborationPlatformView = "spaces" | "resources";
export type CollaborationDomain = "local" | "cloud";
export type CollaborationPlatformRootView =
  | "home"
  | "projects"
  | "issues-assigned"
  | "issues-created"
  | "issues-participating"
  | "agents"
  | "teams"
  | "devices"
  | "inbox"
  | "stand-in"
  | "templates";
// Template discovery belongs to collaboration in Wework and to the marketplace in Wegent.

export type CollaborationWorkspaceView =
  | "home"
  | "projects"
  | "members"
  | "agents"
  | "collaboration-participants"
  | "collaboration-groups"
  | "execution-environments"
  | "settings";

export interface CollaborationPlatformLocation {
  platformView: CollaborationPlatformView;
  collaborationDomain?: CollaborationDomain;
  rootView?: CollaborationPlatformRootView;
  workspaceId: string | null;
  workspaceView: CollaborationWorkspaceView;
  projectId: string | null;
  projectView: CollaborationView;
  explicitBoard?: boolean;
  projectSettingsSection?: ProjectSettingsSectionId | null;
  agentTeamProjectId?: string;
  issueId: string | null;
}

export interface PersonalHomeActions {
  createIssue?(): void
  browseTemplates?(): void
}

export interface CollaborationPlatformHostAdapter {
  onInvitedIssueViewed?(): void;
  onProjectCreationStep?: ProjectCreateResourceSetup["onCreationStep"];
  sidebarHeaderActions?: ReactNode;
  SidebarHeader?: ComponentType<{
    actions?: ReactNode;
    createIssue?: () => void;
    createIssueLabel: string;
  }>;
  SidebarList?: ComponentType<{ primary: ReactNode; children: ReactNode }>;
  renderProjectWorkbench?(project: CollaborationProject, native: ReactNode): ReactNode;
  workbenchSettings?(project: CollaborationProject): { label: string; content: ReactNode };
  settingsPages?: ComponentType<ProjectSettingsPagesProps>;
  /** Stable authentication and backend identity, independent of optional data readiness. */
  accountScope: string;
  projectTemplateRequest?: {
    key: string;
    document: import("../templates/types").CollaborationTemplate;
    onHandled(): void;
  };
  templateStore?: import("../templates/store").CollaborationTemplateStore;
  templateNavigation?: boolean;
  canOpenProject?(project: CollaborationProject): boolean;
  issueHomeDraft?: {
    value: string;
    subscribe?(listener: () => void): () => void;
    getRevision(): number;
    projectId: string | null;
    onSelectProject(projectId: string): void;
    onChange(value: string): void;
  };
  renderPersonalHome?(props: {
    contentVisible: boolean;
    projects: CollaborationProject[];
    actions: PersonalHomeActions
    createIssue: ReactNode;
    createdIssue?: {
      key: string;
      issue: import("../ports/SharedWorkspaceApi").WorkspaceMyWorkItem;
      project: CollaborationProject;
      task?: import("../ports/SharedWorkspaceApi").WorkspaceRuntimeTaskAddress;
    };
    onCreatedIssueHandled?(key: string): void;
    onOpenIssue(
      issue: import("../ports/SharedWorkspaceApi").WorkspaceMyWorkItem,
    ): void;
  }): ReactNode;
  createIndependentIssue?(): void;
  agentInstances?: import("./agentInstance").AgentInstances;
  delegateIssue?(assignee: InitialIssueAssignee, projectId?: string): void;
  renderIssueList?(props: {
    scope: "assigned" | "created" | "participating";
    projects: CollaborationProject[];
    onOpenIssue(
      issue: import("../ports/SharedWorkspaceApi").WorkspaceMyWorkItem,
    ): void;
  }): ReactNode;
  renderStandInPage?(props: {
    projects: CollaborationProject[];
    onClose(): void;
  }): ReactNode;
  renderProjectSidebarBadge?(project: CollaborationProject): ReactNode;
  projectPins?: {
    keys: readonly string[];
    setPinned(key: string, pinned: boolean): Promise<void>;
    heading: string;
    pinLabel: string;
    unpinLabel: string;
    saveError: string;
  };
  convertLocalProjectToCloud?(project: CollaborationProject): void;
  openProjectConversation?(project: CollaborationProject): void;
  currentUser?: {
    id: number;
    name: string;
  };
  cloudAccess?: {
    authenticated: boolean;
    requestLogin(templateKey?: string): void;
  };
  renderIssueComposer?(
    props: import("./IssueHomeComposer").IssueHomeTaskComposerProps,
  ): ReactNode;
  location: CollaborationPlatformLocation;
  capabilities: {
    automation: boolean;
    dingtalkAitable: boolean;
    projectLocation?: "cloud" | "local";
    workspaceLocations?: readonly ("local" | "cloud")[];
    projectNavigation?: "workspaces" | "projects";
    sidebarPresentation?: "full" | "context";
  };
  defaultAssistant?: CollaborationDefaultAssistant;
  navigate(location: CollaborationPlatformLocation): void;
  manageResource?(
    kind: "agents" | "environments",
    resourceId?: string,
    source?: "local" | "cloud",
  ): void;
  renderExecutionEnvironmentPreferences?(): ReactNode;
  renderDeviceCreator?(input: {
    source: "local" | "cloud";
    workspaceId?: string;
    hasCloudDevice: boolean;
    onClose(): void;
    onCreated(deviceId?: number): Promise<void>;
  }): ReactNode;
  notify?(message: string, kind: "success" | "error"): void;
  openExternal?(url: string): void;
  workspaceOwnerOptions?: Array<{
    label: string;
    namespace: string;
  }>;
  projectAgentConfiguration?: ProjectAgentConfigurationHost;
  generateProjectCollaborationGroupDraft?(
    input: ProjectCreateCollaborationGroupDraftInput,
    onProgress?: (phase: ProjectCreateGenerationProgressPhase) => void,
    onEvent?: (event: ProjectCreateCollaborationGroupGenerationEvent) => void,
  ): Promise<ProjectCreateCollaborationGroupDraft>;
  loadProjectCollaborationGroupGenerationModels?(): Promise<ProjectCreateGenerationModelCatalog>;
}
