const PROVIDER_CAPABILITIES = new Map([
  ['codex', { personalApprovalSync: false, personalMessageSync: true }],
  ['claude_code', { personalApprovalSync: true, personalMessageSync: true }],
  ['claude', { personalApprovalSync: true, personalMessageSync: true }],
  ['acp', { personalApprovalSync: true, personalMessageSync: true }],
])

function resolveCapabilities(runtime) {
  if (typeof runtime !== 'string') return undefined
  return PROVIDER_CAPABILITIES.get(runtime.trim().toLowerCase())
}

export function supportsPersonalApprovalSync(runtime) {
  return resolveCapabilities(runtime)?.personalApprovalSync === true
}

export function supportsPersonalMessageSync(runtime) {
  return resolveCapabilities(runtime)?.personalMessageSync === true
}
