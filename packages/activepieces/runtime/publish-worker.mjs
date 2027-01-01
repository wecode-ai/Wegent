// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { parentPort, workerData } from 'node:worker_threads'
import { publishRelease } from './import.mjs'
import { publishInstalled, statusOf } from './marketplace.mjs'

try {
  const { bytes, release, library } = workerData
  const result = release
    ? publishRelease(bytes, release, library)
    : await publishInstalled(workerData)
  parentPort.postMessage({ release: result })
} catch (error) {
  parentPort.postMessage({ status: error.code === 'ENOENT' ? 409 : statusOf(error) })
}
