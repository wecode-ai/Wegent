import { expect, test } from 'vitest'
import { dockerProjectsDirectory, inDockerProjectVolume } from './docker-project-storage'

test('Docker volume boundaries exclude prefix siblings and parent traversal', () => {
  const home = '/home/wegent'
  expect(inDockerProjectVolume(home, dockerProjectsDirectory(home))).toBe(true)
  expect(inDockerProjectVolume(home, home + '/.wecode/wegent-executor/repo')).toBe(true)
  expect(inDockerProjectVolume(home, home + '/.wegent-old/repo')).toBe(false)
  expect(inDockerProjectVolume(home, home + '/.wegent/../work')).toBe(false)
  expect(inDockerProjectVolume(home, '/../../work')).toBe(false)
})
