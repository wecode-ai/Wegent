import { createCustomMcp } from '../mcpService'
import { readCodexConfig, writeCodexConfigValue } from '../userConfig'

export const customMcp = createCustomMcp({ readCodexConfig, writeCodexConfigValue })
