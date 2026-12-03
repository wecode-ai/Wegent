#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail

if [ "$#" -ne 6 ]; then
  echo "Usage: $0 <executor-binary> <connection-runtime-archive> <dws-binary> <version> <revision> <output-directory>" >&2
  exit 2
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec bash "$script_dir/package-executor-runtime.sh" linux-amd64 "$@"
