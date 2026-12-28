import { observeAnimationVisibility } from '../../dom-events'
import { memo, useState, type CSSProperties } from 'react'
import { memberVariant, spriteRows, type SpriteClip, type SpriteOptions } from './spriteLayout'
import type { SubagentAvatarArtProps } from './SubagentAvatar'

type Props = Pick<SubagentAvatarArtProps, 'state' | 'isLeader'> &
  SpriteOptions & {
    assignmentIndex?: number
    assignmentGroup?: string
    sheet: string
    clips: SpriteClip[]
    createdAt?: number
    preview?: boolean
  }

// Translate the image by one eighth of its intrinsic grid per frame.
const position = (index: number) => index * -12.5 + '%'
const duration = ({ frames, fps }: SpriteClip) => (frames * 1000) / fps

export const SpriteAvatar = memo(function SpriteAvatar({
  sheet,
  clips,
  variants = 1,
  assignmentIndex = 0,
  assignmentGroup,
  monochrome,
  state,
  isLeader,
  createdAt,
  preview,
}: Props) {
  const row = spriteRows.indexOf(
    isLeader ? (state === 'working' ? 'leaderWorking' : 'leader') : state
  )
  const offset = isLeader
    ? 0
    : memberVariant(variants, assignmentIndex, assignmentGroup) * spriteRows.length
  const vertical = (index: number) =>
    (-100 * (offset + index)) / (variants * spriteRows.length) + '%'
  const clip = clips[row]
  const intro = clips[spriteRows.indexOf('starting')]
  const looping = state === 'working' || state === 'idle'
  // Reopening the sidebar must not replay the intro for an already running agent again.
  const [mountedAt] = useState(Date.now)
  const age = preview ? 0 : Math.max(0, mountedAt - (createdAt ?? 0))
  const introActive = !isLeader && state === 'working' && age < duration(intro)
  const startDelay = introActive ? duration(intro) - age : 0
  const style = {
    '--sprite-row': vertical(row),
    '--sprite-height': 800 * variants + '%',
    '--intro-row': vertical(spriteRows.indexOf('starting')),
    '--sprite-end': position(clip.frames - 1),
    '--sprite-steps': Math.max(2, clip.frames),
    '--sprite-duration': duration(clip) + 'ms',
    '--sprite-rest': looping ? '0%' : position(clip.frames - 1),
    '--sprite-repeat': looping ? 'infinite' : '1',
    '--sprite-delay': looping ? 'calc(' + startDelay + 'ms - 420ms * var(--member, 0))' : '0ms',
    ...(introActive && {
      '--intro-end': position(intro.frames - 1),
      '--intro-steps': Math.max(2, intro.frames),
      '--intro-duration': duration(intro) + 'ms',
      '--intro-delay': -age + 'ms',
    }),
  } as CSSProperties
  return (
    <span
      ref={looping && !preview ? observeAnimationVisibility : undefined}
      className="subagent-sprite inline-block size-full overflow-hidden"
      aria-hidden="true"
      data-state={state}
      data-intro={introActive || undefined}
      data-animated={clip.frames > 1 || undefined}
      style={style}
    >
      {monochrome ? (
        <span
          className="block bg-current"
          style={{ maskImage: 'url("' + sheet + '")', maskSize: '100% 100%' }}
        />
      ) : (
        <img src={sheet} alt="" draggable={false} className="block max-w-none" />
      )}
    </span>
  )
})
