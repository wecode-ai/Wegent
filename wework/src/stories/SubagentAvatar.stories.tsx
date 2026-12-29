import type { Meta, StoryObj } from '@storybook/react-vite'
import {
  AgentFace,
  SubagentAvatarContext,
  RobotAvatar,
  type SubagentAvatarArtProps,
} from '@wegent/collaboration/conversation'
import { Bird, Feather } from 'lucide-react'

function Team({ state, count = 3 }: Pick<SubagentAvatarArtProps, 'state'> & { count?: number }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <AgentFace state={state} className="size-8" />
      {Array.from({ length: count }, (_, index) => (
        <span key={index} style={{ '--member': index } as React.CSSProperties}>
          <AgentFace
            state={state}
            seed={'member-' + index}
            assignmentGroup="example-team"
            assignmentIndex={index}
            className="size-6"
          />
        </span>
      ))}
    </div>
  )
}

const meta = {
  title: 'Business/SubagentAvatar',
  component: Team,
  args: { state: 'working' },
  argTypes: {
    state: {
      control: 'inline-radio',
      options: ['idle', 'working', 'done', 'interrupted', 'failed'],
    },
  },
} satisfies Meta<typeof Team>
export default meta
type Story = StoryObj<typeof meta>

export const Robots: Story = {
  render: args => (
    <SubagentAvatarContext.Provider value={RobotAvatar}>
      <Team {...args} />
    </SubagentAvatarContext.Provider>
  ),
}

export const Ducks: Story = { args: { count: 8 } }

export const StartSequence: Story = {
  render: () => (
    <div className="flex gap-3">
      <AgentFace state="working" seed="duck" createdAt={Date.now()} className="size-8" />
      <SubagentAvatarContext.Provider value={RobotAvatar}>
        <AgentFace state="working" seed="robot" createdAt={Date.now()} className="size-8" />
      </SubagentAvatarContext.Provider>
    </div>
  ),
}

function BirdAvatar({ isLeader, state }: SubagentAvatarArtProps) {
  const Icon = isLeader ? Bird : Feather
  return <Icon className="size-full" fill={state === 'working' ? 'currentColor' : 'none'} />
}

export const CustomArtwork: Story = {
  render: args => (
    <SubagentAvatarContext.Provider value={BirdAvatar}>
      <Team {...args} />
    </SubagentAvatarContext.Provider>
  ),
}
