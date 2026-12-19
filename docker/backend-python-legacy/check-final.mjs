// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { pathToFileURL } from 'node:url'

export async function checkFinal(image, actor, password, request = fetch) {
  if (!image?.startsWith('ghcr.io/') || !actor || !password) {
    throw new Error('Missing GHCR image or credentials')
  }
  const repository = image.slice('ghcr.io/'.length)
  const auth = new URL('https://ghcr.io/token')
  auth.searchParams.set('service', 'ghcr.io')
  auth.searchParams.set('scope', `repository:${repository}:pull,push`)
  const basic = Buffer.from(`${actor}:${password}`).toString('base64')
  const response = await request(auth, { headers: { Authorization: `Basic ${basic}` } })
  if (!response.ok) throw new Error(`GHCR authorization failed (${response.status})`)
  const { token } = await response.json()
  if (!token) throw new Error('GHCR returned no registry token')

  const manifest = await request(`https://ghcr.io/v2/${repository}/manifests/final`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json',
    },
  })
  if (manifest.ok) throw new Error(`${image}:final already exists`)
  if (manifest.status === 404) {
    const { errors } = await manifest.json()
    if (errors?.length === 1 && ['MANIFEST_UNKNOWN', 'NAME_UNKNOWN'].includes(errors[0].code)) {
      return
    }
  }
  throw new Error(`Cannot confirm absence of :final (HTTP ${manifest.status})`)
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { IMAGE, GITHUB_ACTOR, GITHUB_TOKEN } = process.env
  await checkFinal(IMAGE, GITHUB_ACTOR, GITHUB_TOKEN)
}
