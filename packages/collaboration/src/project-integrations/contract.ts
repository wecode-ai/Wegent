import type { CollaborationProject, CollaborationIssue } from '../types'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { WorkbenchClient } from '../project-workbench/client'

export type BrowserSource = {
  id: string
  kind: 'browser'
  url: string
  access?: 'page' | 'site' | 'interact'
}
export interface SourcePage {
  step(args: State): Promise<unknown>
  close(): Promise<void>
}
export type Source =
  | BrowserSource
  | {
      id: string
      kind: 'http'
      url: string
      query?: string[]
      format?: 'json' | 'text' | 'response'
    }
  | { id: string; kind: 'table'; url: string; table?: number; columns?: string[] }
  | { id: string; kind: 'mcp'; url: string; tool: string; auth?: 'device' }
  | { id: string; kind: 'connector'; connector: string; tool: string }

export type PostField =
  | { fromBinding: string }
  | {
      type: 'string' | 'number' | 'boolean'
      required?: boolean
      maxLength?: number
      array?: 'repeat' | 'brackets'
      enum?: (string | number | boolean)[]
    }

export interface BrowserPost {
  id: string
  kind: 'browserPost'
  sourceId: string
  path: string
  encoding: 'form' | 'json'
  account: { selector: string; attribute?: string; fromBinding: string }
  fields: Record<string, PostField>
  /** Top-level scalars or "<field>.length" for an array count without its contents. */
  resultFields?: string[]
  review?: 'required'
}
export type Destination =
  | BrowserPost
  | { id: string; kind?: undefined; url: string; review?: 'required' }
export interface PostResult {
  status: ReceiptStatus | 'none'
  httpStatus?: number
  fields?: Record<string, string | boolean | number | null>
}
export interface Definition {
  version: 1
  id: string
  name: string
  program: string | { url: string }
  sdk?: boolean
  sources?: Source[]
  model?: boolean
  issues?: boolean
  collections?: string[]
  actions?: Destination[]
}
export type RunMode = 'preview' | 'sync' | 'review' | 'confirm' | 'retry' | 'decline'
export type ReceiptStatus = 'pending' | 'sent' | 'declined'
export interface RunHeader {
  at: number
  mode: RunMode
  outcome: 'started' | 'complete' | 'waiting' | 'sent' | 'declined' | 'failed' | 'stopped'
  error?: Failure
  pending?: number
}
export interface RunReport extends RunHeader {
  samples?: Array<{ label: string; value: unknown }>
  steps: string[]
  issues: number
  records: number
  sent: number
  waiting: number
  pending: number
  declined: number
  eventId?: string
}
export interface Checkpoint {
  state: State
  report?: RunReport
}
export interface Installed {
  live?: import('./remote').WireStatus
  interval?: number
  lastRun?: RunHeader
  definition: Pick<Definition, 'id' | 'name'>
  revision: number
}
export interface ProgramPage {
  items: Installed[]
  cursor?: string
}
export interface McpEndpoint {
  url: string
  tools: string[]
}

export interface McpGrant {
  ref: string
  unannotated: string[]
}

export interface Binding extends Installed {
  /** Opaque device references only. Credentials never enter a program, plan or report. */
  mcp?: Record<string, string>
  definition: Definition
  model?: string
  modelLabel?: string
  installation?: { id: string; revision: number }
  automatic?: string[]
  postValues?: Record<string, string>
}
export interface Model {
  id: string
  label: string
  generate(instruction: string, input: unknown, signal: AbortSignal): Promise<string>
}
export interface Change {
  createTags?: string[]
  key: string
  title: string
  description: string
  status: string
}
export interface Link {
  id: string
  digest: string
}
export interface Action {
  id: string
  key: string
  body: unknown
  bodyDigest?: string
}
export interface Delivery extends Action {
  eventId: string
  integration: string
}
export interface ReviewedDelivery {
  event: Delivery
  status: 'ready' | 'pending'
  decline?: boolean
}
export interface DocumentChange {
  issueKey?: string
  newerBy?: string
  collection: string
  key: string
  revision: number
  value: unknown
}
export type State = Record<string, unknown>
export interface Plan {
  incomplete?: 'model' | 'read'
  issues: Change[]
  actions: Action[]
  data: DocumentChange[]
  state: State
}
export interface ExecutionDevice {
  id: string
  label: string
  offline?: boolean
}

export interface DeviceTransport {
  subscribe(subscription: string, wake: () => void): Promise<() => void>
  request<T>(op: string, params: State, signal: AbortSignal): Promise<T>
}

export interface IntegrationDevice {
  scope: string
  deviceId?: string
  label?: string
  remote?: DeviceTransport
  destinations?(signal: AbortSignal): Promise<ExecutionDevice[]>
  connect?(id: string, signal: AbortSignal): Promise<IntegrationDevice>
  developmentModels?(): Promise<Model[]>
  execute?: typeof import('./sandbox').execute
  watching?(program: Installed, interval: number, signal: AbortSignal): Promise<boolean>
  watch?(program: Installed, interval: number | undefined, signal: AbortSignal): Promise<void>
  account: AbortSignal
  userId: string
  workbench?: WorkbenchClient
  author?(prompt: string): void
  models(): Promise<Model[]>
  headers(url: string, index: number, signal: AbortSignal): Promise<string[]>
  /** User-initiated navigation only. Never exposed to a collector program. */
  openBrowserSource?(url: string): boolean
  openPage?(source: BrowserSource, signal: AbortSignal): SourcePage
  authorizeMcp?(
    id: string,
    endpoint: McpEndpoint,
    authorization: string,
    signal: AbortSignal
  ): Promise<McpGrant>
  approveMcp?(id: string, ref: string, tools: string[], signal: AbortSignal): Promise<void>
  revokeMcp?(id: string, ref: string, signal: AbortSignal): Promise<void>
  read(
    source: Exclude<Source, BrowserSource>,
    args: State,
    signal: AbortSignal,
    binding?: Binding
  ): Promise<unknown>
  list(
    signal: AbortSignal,
    query?: { programIds?: string[]; cursor?: string; replaceCursor?: string }
  ): Promise<ProgramPage>
  get(installed: Installed, signal: AbortSignal): Promise<Binding>
  save(binding: Binding, signal: AbortSignal): Promise<Binding>
  remove(binding: Installed, signal: AbortSignal): Promise<void>
  links(binding: Binding, keys: string[], signal: AbortSignal): Promise<Record<string, Link>>
  commit(binding: Binding, updates: Record<string, Link>, signal: AbortSignal): Promise<void>
  checkpoint(binding: Installed, signal: AbortSignal, begin?: RunHeader): Promise<Checkpoint>
  finish(binding: Binding, signal: AbortSignal, report: RunReport, state?: State): Promise<void>
  receipt(
    binding: Binding,
    id: string,
    key: string,
    signal: AbortSignal
  ): Promise<ReceiptStatus | 'none'>
  postResult?(binding: Binding, id: string, key: string, signal: AbortSignal): Promise<PostResult>
  receipts(
    binding: Binding,
    events: { eventId: string; digest: string }[],
    signal: AbortSignal
  ): Promise<Record<string, ReceiptStatus>>
  deliver(
    binding: Binding,
    payload: Delivery,
    signal: AbortSignal,
    reviewed?: ReviewedDelivery['status'] | 'decline',
    keepPage?: boolean
  ): Promise<void>
  exclusive<T>(id: string, signal: AbortSignal, run: () => Promise<T>): Promise<T>
}
export interface Target extends JobTarget {
  project: CollaborationProject
}

export interface JobTarget {
  project: Pick<CollaborationProject, 'id' | 'project_store'> & { status?: string }
  api: Pick<SharedWorkspaceApi, 'projects' | 'issues'>
  device: IntegrationDevice
  changed(issues: CollaborationIssue[]): void
}
export type Failure =
  | 'definition'
  | 'saveUncertain'
  | 'invalidURL'
  | 'invalidOutput'
  | 'arguments'
  | 'read'
  | 'page'
  | 'browser'
  | 'browserBlocked'
  | 'browserAccount'
  | 'browserTarget'
  | 'permission'
  | 'changed'
  | 'busy'
  | 'conflict'
  | 'model'
  | 'commit'
  | 'unconfirmed'
  | 'offline'
  | 'auth'
  | 'program'
  | 'mcpAuth'
  | 'deviceCapability'
  | 'deviceUnavailable'
  | 'mcpCatalog'
  | 'storage'
  | 'limit'
  | 'workbench'
  | 'tool'
export class IntegrationError extends Error {
  readonly code: Failure
  readonly source?: string
  constructor(code: Failure, source?: string) {
    super(code)
    this.code = code
    this.source = source
  }
}
/** Only recoverable read errors can cross into a program. No exception text or stack. */
export function recoverable(error: unknown): error is IntegrationError {
  return (
    error instanceof IntegrationError &&
    ['read', 'page', 'browser', 'browserTarget', 'tool', 'model'].includes(error.code)
  )
}
export class IssueConflict extends IntegrationError {
  readonly current: Pick<CollaborationIssue, 'id' | 'version' | 'title' | 'description' | 'status'>
  readonly proposed: Change
  constructor(issue: CollaborationIssue, proposed: Change) {
    super('conflict')
    const { id, version, title, description, status } = issue
    this.current = { id, version, title, description, status }
    this.proposed = proposed
  }
}
export function requireValue(
  condition: unknown,
  code: Failure = 'definition',
  source?: string
): asserts condition {
  if (!condition) throw new IntegrationError(code, source)
}
export function canManageSources(project: CollaborationProject) {
  return (
    project.project_store === 'local' ||
    project.access_role === 'Owner' ||
    project.access_role === 'Maintainer'
  )
}
