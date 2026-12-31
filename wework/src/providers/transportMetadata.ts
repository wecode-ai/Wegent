import { acpRpcMetadata } from './acp/rpcMetadata'
import { claudeRpcMetadata } from './claudecode/rpcMetadata'
import { codexRpcMetadata } from './codex/rpcMetadata'

const PROVIDER_RPC_METADATA = [codexRpcMetadata, claudeRpcMetadata, acpRpcMetadata] as const

export const PROVIDER_BACKGROUND_EXECUTOR_METHODS: ReadonlySet<string> = new Set(
  PROVIDER_RPC_METADATA.flatMap(metadata => metadata.backgroundExecutorMethods)
)

export const PROVIDER_MODEL_DIAGNOSTIC_METHODS: ReadonlySet<string> = new Set(
  PROVIDER_RPC_METADATA.flatMap(metadata => metadata.modelDiagnosticMethods)
)

export const PROVIDER_HIGH_PRIORITY_EXECUTOR_METHODS: ReadonlySet<string> = new Set(
  PROVIDER_RPC_METADATA.flatMap(metadata => metadata.highPriorityExecutorMethods)
)
