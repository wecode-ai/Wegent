// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { parentPort, workerData } from 'node:worker_threads'
import { publishInstalled, statusOf } from './marketplace.mjs'

try {
  parentPort.postMessage({ release: await publishInstalled(workerData) })
} catch (error) {
  parentPort.postMessage({ status: error.code === 'ENOENT' ? 409 : statusOf(error) })
}
