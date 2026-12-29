// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { deviceApis } from '@/apis/devices'
import { projectApis } from '@/apis/projects'

const devicePattern = /^[A-Za-z0-9_-]{1,128}$/

export function ideTarget(search: string) {
  const params = new URLSearchParams(search)
  const device = params.get('device')
  const project = params.get('project')
  const encoded = params.get('folder')
  if (!device || !devicePattern.test(device)) return null
  if (project !== null) {
    if (encoded !== null || !/^[1-9]\d*$/.test(project) || !Number.isSafeInteger(Number(project))) {
      return null
    }
    return { device, project: Number(project) }
  }
  if (!encoded) return { device }
  if (!/^[\w-]+$/.test(encoded)) return null
  try {
    const bytes = atob(encoded.replace(/-/g, '+').replace(/_/g, '/'))
    const folder = new TextDecoder('utf-8', { fatal: true }).decode(
      Uint8Array.from(bytes, c => c.charCodeAt(0))
    )
    return folder.includes('\0') ? null : { device, folder }
  } catch {
    return null
  }
}

type Target = NonNullable<ReturnType<typeof ideTarget>>

export async function reopenIde(target: Target, proxyOrigin: string) {
  const proxy = proxyOrigin.replace(/\/+$/, '')
  if (!proxy || !proxy.startsWith('https://') || new URL(proxy).origin !== proxy) {
    throw new Error('Invalid IDE proxy configuration')
  }
  // Project access and the current binding must be resolved by the project API.
  const { url } = target.project
    ? await projectApis.startWeworkCodeServer(target.project)
    : await deviceApis.startCodeServer(target.device, target.folder)
  const launch = new URL(url)
  // Older executors may trim the requested path and return a different directory.
  const folders = launch.searchParams.getAll('folder')
  const match = /^\/([A-Za-z0-9_-]{1,128})\/s\/code-(\d+)-[A-Za-z0-9_-]+\/$/.exec(launch.pathname)
  if (
    launch.protocol !== 'https:' ||
    launch.origin !== proxy ||
    launch.username ||
    launch.password ||
    !match ||
    (!target.project && match[1] !== target.device) ||
    match[2] !== String(target.project ?? 0) ||
    (target.folder !== undefined && (folders.length !== 1 || folders[0] !== target.folder)) ||
    launch.hash ||
    launch.searchParams.has('embed') ||
    launch.searchParams.has('__wegent_probe') ||
    !launch.searchParams.get('token')
  ) {
    throw new Error('Invalid IDE launch destination')
  }
  launch.searchParams.set('__wegent_reauth', '1')
  return launch.href
}
