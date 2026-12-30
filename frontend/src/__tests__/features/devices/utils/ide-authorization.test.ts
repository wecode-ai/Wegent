/** @jest-environment node */
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { ideTarget, reopenIde } from '@/features/devices/utils/ide-authorization'
import { deviceApis } from '@/apis/devices'
import { projectApis } from '@/apis/projects'

jest.mock('@/apis/devices', () => ({ deviceApis: { startCodeServer: jest.fn() } }))
jest.mock('@/apis/projects', () => ({ projectApis: { startWeworkCodeServer: jest.fn() } }))

const proxy = 'https://proxy.example.org'
const launch = `${proxy}/cloud-1/s/code-0-abc/?token=temporary`

test('restores the original UTF-8 folder without treating its contents as login parameters', () => {
  const folder = '/workspace/项目 + #50%&project=17'
  const encoded = Buffer.from(folder).toString('base64url')
  expect(ideTarget(`device=cloud-1&folder=${encoded}`)).toEqual({ device: 'cloud-1', folder })
  expect(ideTarget('device=cloud-1&folder=L3dvcmtzcGFjZQ')).toEqual({
    device: 'cloud-1',
    folder: '/workspace',
  })
  expect(ideTarget('device=cloud-1&folder=_w')).toBeNull()
  expect(ideTarget('device=cloud-1&project=17&folder=Lw')).toBeNull()
  expect(ideTarget('device=../cloud-1')).toBeNull()
})

test('project recovery follows the authorized project binding after a device change', async () => {
  const url = `${proxy}/cloud-2/s/code-17-new/?token=temporary`
  jest.mocked(projectApis.startWeworkCodeServer).mockResolvedValueOnce({ url })
  await expect(
    reopenIde({ device: 'cloud-1', project: 17 }, 'https://PROXY.example.org:443/')
  ).resolves.toBe(url + '&__wegent_reauth=1')
})

test('does not create an unusable session when proxy recovery is disabled', async () => {
  await expect(reopenIde({ device: 'cloud-1' }, '')).rejects.toThrow(
    'Invalid IDE proxy configuration'
  )
  expect(deviceApis.startCodeServer).not.toHaveBeenCalled()
})

test('rejects a sibling directory returned by an older executor that trims the folder', async () => {
  const target = { device: 'cloud-1', folder: '/workspace/repo ' }
  const trimmed = launch + '&folder=%2Fworkspace%2Frepo'
  const exact = trimmed + '+'
  jest
    .mocked(deviceApis.startCodeServer)
    .mockResolvedValueOnce({ url: trimmed })
    .mockResolvedValueOnce({ url: exact })
  await expect(reopenIde(target, proxy)).rejects.toThrow('Invalid IDE launch destination')
  await expect(reopenIde(target, proxy)).resolves.toBe(exact + '&__wegent_reauth=1')
})

test.each([
  launch.replace('proxy.example.org', 'proxy.example.org.example.org'),
  launch + '&embed=1',
  launch + '&__wegent_probe=1',
  launch.replace('cloud-1', 'cloud-2'),
  launch.replace('code-0', 'code-17'),
  launch.replace('token=temporary', 'redirect=elsewhere'),
])('rejects an untrusted or mismatched launch destination %s', async url => {
  jest.mocked(deviceApis.startCodeServer).mockResolvedValueOnce({ url })
  await expect(reopenIde({ device: 'cloud-1' }, proxy)).rejects.toThrow(
    'Invalid IDE launch destination'
  )
})
