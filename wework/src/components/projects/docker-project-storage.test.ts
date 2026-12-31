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

test('Docker project defaults keep the device path style through the Git parent directory', () => {
  expect(dockerProjectsDirectory('/home/wegent/')).toBe('/home/wegent/.wegent/workspace/projects')
  expect(dockerProjectsDirectory('D:\\agent')).toBe('D:\\agent\\.wegent\\workspace\\projects')
  expect(dockerProjectsDirectory('\\\\server\\share')).toBe(
    '\\\\server\\share\\.wegent\\workspace\\projects'
  )
})
