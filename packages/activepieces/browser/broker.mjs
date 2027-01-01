// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { readFile } from 'node:fs/promises'
import { brokerSettings, loadProfile } from './policy.mjs'
import { createBroker } from './service.mjs'

async function start() {
  const { socketPath, host, port, certFile, keyFile } = brokerSettings(process.env)
  const broker = await createBroker({
    socketPath,
    host,
    port,
    profile: await loadProfile(process.env),
    tls: { cert: await readFile(certFile), key: await readFile(keyFile) },
  })
  const stop = () => broker.close()
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}

start().catch(() => {
  console.error(
    'Browser broker failed to start. Check the protected socket directory and TLS listener.'
  )
  process.exitCode = 1
})
