export const awayModeOptions = ['preventSleep', 'pauseQuestions'] as const
export type AwayOption = (typeof awayModeOptions)[number]
export type AwayMode = Readonly<Record<AwayOption, boolean>>

export const inactiveAwayMode: AwayMode = { preventSleep: false, pauseQuestions: false }

export function isAwayMode(value: Record<string, unknown>): value is AwayMode {
  return awayModeOptions.every(option => typeof value[option] === 'boolean')
}
