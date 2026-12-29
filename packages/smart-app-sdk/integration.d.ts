export type Json = null | boolean | string | number | Json[] | { [key: string]: Json }
export interface IssueFields {
  /** Applied on creation only. Later syncs preserve all user-managed tags. */
  createTags?: string[]
  title: string
  description: string
  status: string
}
export interface PageElement {
  tag: string
  text: string
  href?: string
  attributes: Record<string, string>
  children?: Record<string, PageElement[]>
}
export interface PageControl {
  role: string
  name: string
  ref: string
}
export type PageTarget = string | Pick<PageControl, 'ref'>
export interface PageResponse {
  status: number
  type: string
  body: string
}
export interface BrowserPage {
  inspect(): Promise<{ text: string; controls: PageControl[]; truncated: boolean }>
  queryAll(selector: string, children?: string[]): Promise<PageElement[]>
  text(selector?: string): Promise<string>
  html(selector?: string): Promise<string>
  waitFor(condition: string | { selector?: string; text?: string }): Promise<true>
  scroll(pixels: number, selector?: string): Promise<number>
  goto(url: string): Promise<true>
  get(url: string): Promise<PageResponse>
  watch(url: string): Promise<true>
  response(): Promise<PageResponse>
  click(target: PageTarget): Promise<true>
  fill(target: PageTarget, text: string): Promise<true>
  select(target: PageTarget, text: string): Promise<true>
  close(): Promise<void>
}
export type RunMode = 'preview' | 'sync' | 'review' | 'confirm' | 'retry' | 'decline'
/** Read failures can be caught in the program. Permission failures and cancellation abort the run. */
export interface ReadFailure extends Error {
  code: 'read' | 'page' | 'browser' | 'browserTarget' | 'tool' | 'model'
  source?: string
}
export interface ProgramContext {
  /** Execution restarts from the entry point. Revision is 0 for a new, unsaved program. */
  run: { mode: RunMode; revision: number }
  browser(id: string): BrowserPage
  project: {
    id: string
    name: string
    statuses: string[]
    model: boolean
    now: number
    modelLabel?: string
    file?: Json
  }
  /** Last committed device checkpoint. Return the full replacement in ProgramResult.state. */
  state: Record<string, Json>
  call<T = unknown>(method: string, params: Record<string, unknown>): Promise<T>
}
export interface ProgramResult {
  /** Publish only complete, ordered snapshots, fail the run and keep its checkpoints. */
  incomplete?: 'model' | 'read'
  issues?: Array<IssueFields & { key: string }>
  data?: Array<{
    collection: string
    key: string
    revision: number
    value: Json
    newerBy?: string
    /** Save this plan's matching Issue ID as value.issueId on an ordinary record. */
    issueKey?: string
  }>
  actions?: Array<{ id: string; key: string; body: Json }>
  state?: Record<string, Json>
}
export interface IntegrationContext extends Omit<ProgramContext, 'state'> {
  /** Inspect a JSON sample in preview only. The sample is never added to the AI prompt or saved run. */
  debug(label: string, value: Json): Promise<void>
  /** HTTP arguments must be scalar values with names declared in the source's query list.
   * The format is JSON by default. Use text for CSV/XML, or response for PageResponse.
   */
  sources: {
    read<T = unknown>(id: string, args?: Record<string, unknown>): Promise<T>
    /** Return the next arguments or null/undefined to finish. Stop with break to avoid another read. */
    pages<T = unknown, A extends Record<string, unknown> = Record<string, unknown>>(
      id: string,
      first: A,
      nextPage: (page: T, args: A) => A | null | undefined | Promise<A | null | undefined>
    ): AsyncIterable<T>
  }
  model: {
    /** Parse a JSON answer. Validate its shape before using the data. */
    json<T = unknown>(
      instruction: string,
      input: unknown,
      options?: { cache?: boolean }
    ): Promise<T>
    /** Disable reuse between preview, save and review. Calls within a run are independent. */
    generate(instruction: string, input: unknown, options?: { cache?: boolean }): Promise<string>
  }
  issues: {
    /** Reading is not consent to overwrite edits made by a project member. */
    get(key: string): Promise<(IssueFields & { id: string; version: number }) | null>
    upsert(key: string, fields: IssueFields): void
  }
  data: {
    /** Request details to distinguish preview, ownership, a peer in flight and earlier work. */
    claim(
      collection: string,
      key: string,
      signature: string,
      output: { collection: string; key: string },
      options: { detail: true }
    ): Promise<'acquired' | 'available' | 'occupied' | 'processed' | 'exists'>
    claim(
      collection: string,
      key: string,
      signature: string,
      output: { collection: string; key: string }
    ): Promise<boolean>
    get<T = Json>(collection: string, key: string): Promise<{ revision: number; value: T } | null>
    /** Stage an optimistic write against the revision read during this run. */
    upsert<T extends Json = Json>(
      collection: string,
      key: string,
      value: T | ((previous: T | undefined) => T | Promise<T>)
    ): Promise<void>
    /** For a complete machine-owned snapshot only, newerBy names its monotonically
     * increasing sequence or lexically ordered time field. Normal writes require exact revisions. */
    put(
      collection: string,
      key: string,
      value: Json,
      revision?: number,
      options?: { newerBy: string } | { issueKey: string }
    ): void
  }
  actions: {
    /** The latest durable device receipt. Pending means the destination may already have acted. */
    status(id: string, key: string): Promise<'none' | 'pending' | 'sent' | 'declined'>
    /** Local browser POST receipt. A sent request still requires business verification. */
    result(
      id: string,
      key: string
    ): Promise<{
      status: 'none' | 'pending' | 'sent' | 'declined'
      httpStatus?: number
      /** Declared top-level scalars and array counts keyed by "<field>.length". */
      fields?: Record<string, string | number | boolean | null>
    }>
    /** Use a stable key per immutable payload. A decision reruns the program to validate the proposal. */
    propose(id: string, key: string, body: Json): void
  }
  /** Staged locally until a full sync with no outstanding actions succeeds. */
  state: {
    get<T = Json>(key: string): T | undefined
    changed(key: string, fingerprint: string | number): boolean
    set(key: string, value: Json): void
    delete(key: string): void
  }
}
type SnapshotFailure = { incomplete: 'model' | 'read' }
export function defineIntegration(
  run: (ctx: IntegrationContext) => void | SnapshotFailure | Promise<void | SnapshotFailure>
): (ctx: ProgramContext) => Promise<ProgramResult>
