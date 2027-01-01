export const codexRpcMetadata = {
  backgroundExecutorMethods: [
    'runtime.codex.models.list',
    'runtime.codex.rate_limits.read',
    'runtime.codex.plugin.sync_bundled',
  ] as const,
  modelDiagnosticMethods: [
    'runtime.codex.runtime_config.update',
    'runtime.codex.ensure_started',
    'runtime.codex.models.list',
  ] as const,
  highPriorityExecutorMethods: ['runtime.codex.runtime_config.update'] as const,
}
