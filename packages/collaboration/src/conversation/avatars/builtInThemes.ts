import duck from './duck/manifest.json'
import robot from './robot/manifest.json'
import { spriteCellSize, spriteLayout } from './spriteLayout'

// Built-ins ship already laid out in playback order. No archive or canvas work on startup.
function builtin(manifest: typeof duck & { monochrome?: boolean }, sheet: string) {
  const width = spriteCellSize(manifest.variants) * manifest.columns
  const { clips, variants, monochrome } = spriteLayout(manifest, width, width * manifest.variants)
  return { manifest, artwork: { sheet, clips, variants, monochrome } }
}

export const builtInThemes = {
  robot: builtin(robot, new URL('./robot/spritesheet.webp', import.meta.url).href),
  duck: builtin(duck, new URL('./duck/spritesheet.webp', import.meta.url).href),
}
