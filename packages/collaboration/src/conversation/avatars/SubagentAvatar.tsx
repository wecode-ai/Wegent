import { createContext, use, type ComponentType } from 'react'
import { getProcessingAnchor, getSubagentState } from '../blocks/subagentPresentation'
import type { SubagentBlock } from '../blocks/types'
import type { ResumedAssignments } from '../blocks/subagentTurns'
import { SpriteAvatar } from './SpriteAvatar'
import type { SpriteClip, SpriteOptions } from './spriteLayout'
export type { SpriteSheet, SpriteClip, SpriteOptions } from './spriteLayout'
import { builtInThemes } from './builtInThemes'

export function DuckAvatar({
  state = 'idle',
  isLeader = false,
  seed,
  assignmentGroup,
  assignmentIndex = 0,
  createdAt,
}: Partial<SubagentAvatarArtProps>) {
  return (
    <AvatarThemeFrame
      {...builtInThemes.duck.artwork}
      state={state}
      isLeader={isLeader}
      assignmentIndex={assignmentIndex}
      assignmentGroup={assignmentGroup ?? seed}
      createdAt={createdAt}
    />
  )
}

export function RobotAvatar({
  state,
  isLeader,
  assignmentIndex,
  createdAt,
}: SubagentAvatarArtProps) {
  return (
    <AvatarThemeFrame
      {...builtInThemes.robot.artwork}
      state={state}
      isLeader={isLeader}
      assignmentIndex={assignmentIndex}
      createdAt={createdAt}
    />
  )
}

export const subagentAvatars = { robot: RobotAvatar, duck: DuckAvatar }
export type SubagentAvatarStyle = keyof typeof subagentAvatars
export const subagentAvatarStyles = Object.keys(subagentAvatars) as SubagentAvatarStyle[]
export const defaultSubagentAvatarStyle: SubagentAvatarStyle = 'duck'

export function isSubagentAvatarStyle(value: unknown): value is SubagentAvatarStyle {
  return typeof value === 'string' && Object.hasOwn(subagentAvatars, value)
}

export interface SubagentAvatarArtProps {
  state: ReturnType<typeof getSubagentState> | 'idle'
  isLeader: boolean
  assignmentIndex: number
  assignmentGroup?: string
  seed?: string
  createdAt?: number
}

export type ImportedAvatarStyle = `custom:${string}`

export function isImportedAvatarStyle(value: unknown): value is ImportedAvatarStyle {
  return (
    typeof value === 'string' &&
    value.startsWith('custom:') &&
    value.length > 7 &&
    value.length <= 103
  )
}

export const SubagentAvatarContext = createContext<
  ComponentType<SubagentAvatarArtProps> | (SpriteOptions & { sheet: string; clips?: SpriteClip[] })
>(subagentAvatars[defaultSubagentAvatarStyle])

export const ResumedAvatarContext = createContext<ResumedAssignments | undefined>(undefined)

const memberFrames = {
  idle: 2,
  working: 3,
  done: 4,
  interrupted: 5,
  failed: 6,
}

export function AvatarThemeFrame({
  sheet,
  clips,
  variants,
  monochrome,
  assignmentIndex,
  assignmentGroup,
  createdAt,
  preview,
  state,
  isLeader,
}: Pick<SubagentAvatarArtProps, 'state' | 'isLeader'> &
  SpriteOptions & {
    assignmentIndex?: number
    assignmentGroup?: string
    sheet: string
    clips?: SpriteClip[]
    createdAt?: number
    preview?: boolean
  }) {
  if (clips)
    return (
      <SpriteAvatar
        key={state}
        sheet={sheet}
        clips={clips}
        variants={variants}
        monochrome={monochrome}
        assignmentIndex={assignmentIndex}
        assignmentGroup={assignmentGroup}
        state={state}
        isLeader={isLeader}
        createdAt={createdAt}
        preview={preview}
      />
    )
  const frame = isLeader ? Number(state === 'working') : memberFrames[state]
  return (
    <span
      className="subagent-theme-frame relative inline-block size-full overflow-hidden"
      aria-hidden="true"
      data-state={state}
    >
      <img
        alt=""
        draggable={false}
        className="absolute top-0 h-full w-[700%] max-w-none"
        style={{ left: -100 * frame + '%' }}
        src={sheet}
      />
    </span>
  )
}

export function SubagentAvatar({
  block,
  className = 'size-6',
}: {
  block: SubagentBlock
  className?: string
}) {
  return (
    <AgentFace
      state={getSubagentState(block)}
      seed={getProcessingAnchor(block)}
      assignmentIndex={block.assignmentIndex}
      assignmentGroup={block.assignmentGroup}
      createdAt={block.createdAt}
      className={className}
    />
  )
}

export function AgentFace({
  state,
  className,
  seed,
  assignmentGroup,
  assignmentIndex = 0,
  createdAt,
}: {
  state: SubagentAvatarArtProps['state']
  className: string
  seed?: string
  assignmentGroup?: string
  assignmentIndex?: number
  createdAt?: number
}) {
  const Artwork = use(SubagentAvatarContext)
  const original = seed ? use(ResumedAvatarContext)?.get(seed) : undefined
  if (original) {
    assignmentIndex = original.assignmentIndex ?? assignmentIndex
    assignmentGroup = original.assignmentGroup ?? assignmentGroup
  }
  return (
    <span
      className={`subagent-face inline-flex shrink-0 ${className}`}
      data-state={state}
      data-avatar-seed={seed}
      aria-hidden="true"
    >
      {typeof Artwork === 'object' && 'sheet' in Artwork ? (
        <AvatarThemeFrame
          {...Artwork}
          assignmentIndex={assignmentIndex}
          assignmentGroup={assignmentGroup ?? seed}
          createdAt={createdAt}
          state={state}
          isLeader={!seed}
        />
      ) : (
        <Artwork
          createdAt={createdAt}
          state={state}
          isLeader={!seed}
          assignmentIndex={assignmentIndex}
          assignmentGroup={assignmentGroup}
          seed={seed}
        />
      )}
    </span>
  )
}
