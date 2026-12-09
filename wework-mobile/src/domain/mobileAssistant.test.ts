import { describe, expect, it } from 'vitest'
import type { RuntimeTaskAddress } from '@/types/runtime'
import {
  assistantConversationItem,
  assistantConversationRole,
  projectAssistantHome,
} from './mobileAssistant'

describe('assistant conversation ownership', () => {
  const address: RuntimeTaskAddress = {
    deviceId: 'device-a',
    taskId: 'stand-in-chat-7-role-editor-session-new',
    runtimeHandle: {
      origin: {
        type: 'stand_in_identity',
        initiatedBy: 'stand_in_identity',
        userId: 7,
        deviceId: 'device-a',
        standInId: 'editor',
        runtimeTaskId: 'stand-in-chat-7-role-editor-session-new',
        conversationIdentityTaskId: 'stand-in-chat-7-role-editor',
      },
    },
  }

  it('requires the PC runtime identity to match the account, device and task', () => {
    expect(assistantConversationRole(address, 7)).toBe('editor')
    expect(assistantConversationRole(address, 8)).toBeNull()
    expect(assistantConversationRole({ ...address, deviceId: 'device-b' }, 7)).toBeNull()
    expect(assistantConversationRole({ ...address, taskId: 'other' }, 7)).toBeNull()
    expect(assistantConversationRole({ ...address, runtimeHandle: null }, 7)).toBeNull()
  })
})

describe('assistant home', () => {
  it('keeps the default conversation in the hero and includes other assistants without history', () => {
    const primary = { id: '@primary', name: '默认助理', deviceId: 'cloud', ownerId: 7 }
    const specialist = { id: 'editor', name: '审阅助理', deviceId: 'cloud', ownerId: 7 }
    const unused = { id: 'writer', name: '写作助理', deviceId: 'cloud', ownerId: 7 }
    const conversation = (taskId: string) =>
      assistantConversationItem({ deviceId: 'cloud', taskId }, taskId, 'cloud')
    const recent = conversation('default-new')
    const other = conversation('editor-task')
    expect(
      projectAssistantHome(
        [primary, specialist, unused],
        [
          { roleId: '@primary', item: recent },
          { roleId: 'editor', item: other },
          { roleId: '@primary', item: conversation('default-old') },
        ],
        7
      )
    ).toEqual({
      primary,
      primaryConversation: recent,
      otherConversations: [{ assistant: specialist, item: other }, { assistant: unused }],
    })
    expect(projectAssistantHome([unused], [], 7).primary).toBeUndefined()
  })
})
