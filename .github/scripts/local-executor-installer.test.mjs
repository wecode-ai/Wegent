import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const releases = JSON.parse(
  readFileSync(
    new URL("../fixtures/executor-platform-releases.json", import.meta.url),
    "utf8",
  ),
);
const source = readFileSync(
  new URL("../../executor/scripts/local_executor_install.sh", import.meta.url),
  "utf8",
);
const functions = [
  "fetch_url",
  "resolve_latest_platform_version",
  "get_download_url",
]
  .map((name) => {
    const definition = source.match(
      new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, "m"),
    );
    assert.ok(definition, `Missing installer function ${name}`);
    return definition[0];
  })
  .join("\n");

function resolve(
  pages,
  {
    version = "",
    fail = false,
    platform = "macos-arm64",
    wgetOnly = false,
  } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), "wegent-installer-releases-"));
  const fixtures = join(directory, "pages.json");
  const requests = join(directory, "requests");
  writeFileSync(fixtures, JSON.stringify(pages));
  try {
    const result = spawnSync(
      "bash",
      [
        "-c",
        `
        set -euo pipefail
        GITHUB_REPO=wecode-ai/Wegent
        BINARY_NAME=wegent-executor
        PLATFORM="$INSTALLER_TEST_PLATFORM"
        VERSION="$INSTALLER_TEST_VERSION"
        print_info() { :; }
        print_error() { printf '%s\\n' "$*" >&2; }
        fixture_response() {
          node -e '
            const fs = require("node:fs")
            const url = process.argv.at(-1)
            fs.appendFileSync(process.env.INSTALLER_TEST_REQUESTS, url + "\\n")
            if (process.env.INSTALLER_TEST_FAIL === "true") process.exit(7)
            const pages = JSON.parse(fs.readFileSync(process.env.INSTALLER_TEST_FIXTURES, "utf8"))
            const page = Number(new URL(url).searchParams.get("page"))
            process.stdout.write(JSON.stringify(pages[page - 1] ?? []))
          ' -- "$@"
        }
        curl() { fixture_response "$@"; }
        wget() { printf 'fixture wget selected\\n' >&2; fixture_response "$@"; }
        command() {
          if [[ "$INSTALLER_TEST_WGET_ONLY" == true && "$1" == -v && "$2" == curl ]]; then
            return 1
          fi
          builtin command "$@"
        }
        ${functions}
        get_download_url
        printf '%s' "$DOWNLOAD_URL"
      `,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          INSTALLER_TEST_VERSION: version,
          INSTALLER_TEST_PLATFORM: platform,
          INSTALLER_TEST_FAIL: String(fail),
          INSTALLER_TEST_WGET_ONLY: String(wgetOnly),
          INSTALLER_TEST_FIXTURES: fixtures,
          INSTALLER_TEST_REQUESTS: requests,
        },
      },
    );
    return {
      ...result,
      requests: existsSync(requests)
        ? readFileSync(requests, "utf8").trim().split("\n")
        : [],
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

for (const platform of [
  "macos-arm64",
  "macos-amd64",
  "linux-arm64",
  "linux-amd64",
]) {
  test(`Unix installer selects the stable platform release for ${platform}`, () => {
    const result = resolve([releases], { platform });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      `https://github.com/wecode-ai/Wegent/releases/download/v2.0.25/wegent-executor-${platform}`,
    );
    assert.equal(result.requests.length, 1);
  });
}

test("Unix installer paginates past desktop releases", () => {
  const result = resolve([
    Array.from({ length: 100 }, () => releases[0]),
    releases,
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\/download\/v2\.0\.25\//);
  assert.equal(result.requests.length, 2);
  assert.match(result.requests[1], /page=2$/);
});

test("Unix installer keeps wget-only hosts supported", () => {
  const result = resolve([releases], { wgetOnly: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\/download\/v2\.0\.25\//);
  assert.match(result.stderr, /fixture wget selected/);
});

test("Unix installer preserves an explicit version without querying the release catalog", () => {
  const result = resolve([], { version: "v1.2.3" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\/download\/v1\.2\.3\//);
  assert.deepEqual(result.requests, []);
});

test("Unix installer fails when no stable platform release exists", () => {
  const result = resolve([[releases[0], releases[1], releases[2]]]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No stable Wegent platform release/);
  assert.equal(result.requests.length, 1);
});

test("Unix installer reports a missing artifact instead of installing an older release", () => {
  const missing = releases.map((release) =>
    release.tag_name === "v2.0.25" ? { ...release, assets: [] } : release,
  );
  const result = resolve([missing]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /v2\.0\.25 has no wegent-executor-macos-arm64/);
  assert.equal(result.requests.length, 1);
});

test("Unix installer preserves release catalog transport errors", () => {
  const result = resolve([releases], { fail: true });
  assert.notEqual(result.status, 0);
  assert.equal(result.requests.length, 1);
  assert.equal(result.stdout, "");
});

for (const platform of ["linux-amd64", "linux-arm64"]) {
  test(`Unix installer prefers the full runtime bundle when published for ${platform}`, () => {
    const withBundle = releases.map((release) =>
      release.tag_name === "v2.0.25"
        ? {
            ...release,
            assets: [
              ...release.assets,
              {
                name: `wegent-executor-runtime-${platform}.tar.gz`,
                browser_download_url: `https://github.com/wecode-ai/Wegent/releases/download/v2.0.25/wegent-executor-runtime-${platform}.tar.gz`,
              },
              {
                name: `wegent-executor-runtime-${platform}.tar.gz.sha256`,
                browser_download_url: `https://github.com/wecode-ai/Wegent/releases/download/v2.0.25/wegent-executor-runtime-${platform}.tar.gz.sha256`,
              },
            ],
          }
        : release,
    );
    const result = resolve([withBundle], { platform });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      `https://github.com/wecode-ai/Wegent/releases/download/v2.0.25/wegent-executor-runtime-${platform}.tar.gz`,
    );
  });
}

test("Unix installer rejects a runtime bundle release missing its SHA-256 checksum asset", () => {
  const withoutChecksum = releases.map((release) =>
    release.tag_name === "v2.0.25"
      ? {
          ...release,
          assets: [
            ...release.assets,
            {
              name: "wegent-executor-runtime-linux-amd64.tar.gz",
              browser_download_url:
                "https://github.com/wecode-ai/Wegent/releases/download/v2.0.25/wegent-executor-runtime-linux-amd64.tar.gz",
            },
          ],
        }
      : release,
  );
  const result = resolve([withoutChecksum], { platform: "linux-amd64" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /missing required checksum/i);
});

test("Unix installer verifies SHA-256 and installs executor, dws, and connection-runtime atomically", () => {
  const installFunctions = [
    "register_installer_temp_path",
    "cleanup_installer_temp_paths",
    "fetch_url",
    "fetch_optional_asset",
    "verify_archive_checksum",
    "resolve_install_owner_pid",
    "write_install_lock_metadata",
    "read_install_lock_pid",
    "release_owned_lock_dir",
    "try_acquire_kernel_install_flock",
    "clear_stale_install_lock_dir",
    "acquire_install_lock",
    "release_install_lock",
    "restore_install_entry",
    "install_runtime_archive",
    "install_standalone_binary",
    "download_binary",
    "verify_installation",
  ]
    .map((name) => {
      const definition = source.match(
        new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, "m"),
      );
      assert.ok(definition, `Missing installer function ${name}`);
      return definition[0];
    })
    .join("\n");

  const workDir = mkdtempSync(join(tmpdir(), "wegent-installer-bundle-"));
  try {
    const bundleStage = join(workDir, "stage");
    const installDir = join(workDir, "install-bin");
    mkdirSync(join(bundleStage, "connection-runtime", "node"), { recursive: true });
    mkdirSync(installDir, { recursive: true });
    writeFileSync(join(bundleStage, "wegent-executor"), "#!/bin/sh\necho 2.0.39\n");
    writeFileSync(join(bundleStage, "dws"), "#!/bin/sh\necho '{\"version\":\"1.0.58\"}'\n");
    chmodSync(join(bundleStage, "wegent-executor"), 0o755);
    chmodSync(join(bundleStage, "dws"), 0o755);
    writeFileSync(
      join(bundleStage, "connection-runtime", "connection-runtime.json"),
      '{"schemaVersion":1}\n',
    );
    writeFileSync(join(bundleStage, "release.json"), '{"version":"2.0.39"}\n');

    const archivePath = join(workDir, "wegent-executor-runtime-linux-amd64.tar.gz");
    const tarResult = spawnSync(
      "tar",
      ["-czf", archivePath, "-C", bundleStage, "wegent-executor", "dws", "connection-runtime", "release.json"],
      { encoding: "utf8" },
    );
    assert.equal(tarResult.status, 0, tarResult.stderr);

    const sha256 = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
    const checksumPath = `${archivePath}.sha256`;
    writeFileSync(checksumPath, `${sha256}  wegent-executor-runtime-linux-amd64.tar.gz\n`);

    // Seed an existing connection-runtime to verify clean replacement.
    mkdirSync(join(installDir, "connection-runtime"), { recursive: true });
    writeFileSync(join(installDir, "connection-runtime", "stale.txt"), "old\n");

    const runInstall = (checksumFile) =>
      spawnSync(
        "bash",
        [
          "-c",
          `
          set -euo pipefail
          BINARY_NAME=wegent-executor
          INSTALL_DIR="$TEST_INSTALL_DIR"
          INSTALL_ASSET_KIND="runtime-archive"
          DOWNLOAD_URL="file://$TEST_ARCHIVE"
          CHECKSUM_URL="file://$TEST_CHECKSUM"
          FALLBACK_DOWNLOAD_URL=""
          print_info() { :; }
          print_success() { :; }
          print_warning() { printf '%s\\n' "$*" >&2; }
          print_error() { printf '%s\\n' "$*" >&2; }
          curl() {
            local out="" url=""
            while [[ $# -gt 0 ]]; do
              case "$1" in
                -o) out="$2"; shift 2 ;;
                -*) shift ;;
                *) url="$1"; shift ;;
              esac
            done
            cp "\${url#file://}" "$out"
          }
          ${installFunctions}
          download_binary
          verify_installation
        `,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            TEST_INSTALL_DIR: installDir,
            TEST_ARCHIVE: archivePath,
            TEST_CHECKSUM: checksumFile,
          },
        },
      );

    const ok = runInstall(checksumPath);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(existsSync(join(installDir, "wegent-executor")), true);
    assert.equal(existsSync(join(installDir, "dws")), true);
    assert.equal(
      readFileSync(join(installDir, "connection-runtime", "connection-runtime.json"), "utf8"),
      '{"schemaVersion":1}\n',
    );
    assert.equal(readFileSync(join(installDir, ".install-mode"), "utf8").trim(), "runtime-archive");
    assert.equal(existsSync(join(installDir, "connection-runtime", "stale.txt")), false);

    // Mismatched checksum must fail without overwriting the installed files.
    const badChecksumPath = join(workDir, "bad.sha256");
    writeFileSync(badChecksumPath, `${"0".repeat(64)}  wegent-executor-runtime-linux-amd64.tar.gz\n`);
    const bad = runInstall(badChecksumPath);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /SHA-256 mismatch/);
    assert.equal(
      readFileSync(join(installDir, "connection-runtime", "connection-runtime.json"), "utf8"),
      '{"schemaVersion":1}\n',
    );

    // Failure after replacing connection-runtime and wegent-executor must roll back all components.
    const rollbackStage = join(workDir, "rollback-stage");
    mkdirSync(join(rollbackStage, "connection-runtime", "node"), { recursive: true });
    writeFileSync(join(rollbackStage, "wegent-executor"), "#!/bin/sh\necho 2.0.40\n");
    writeFileSync(join(rollbackStage, "dws"), "#!/bin/sh\necho '{\"version\":\"1.0.59\"}'\n");
    chmodSync(join(rollbackStage, "wegent-executor"), 0o755);
    chmodSync(join(rollbackStage, "dws"), 0o755);
    writeFileSync(
      join(rollbackStage, "connection-runtime", "connection-runtime.json"),
      '{"schemaVersion":2}\n',
    );
    const rollbackArchive = join(workDir, "rollback-runtime.tar.gz");
    const rollbackTar = spawnSync(
      "tar",
      ["-czf", rollbackArchive, "-C", rollbackStage, "wegent-executor", "dws", "connection-runtime"],
      { encoding: "utf8" },
    );
    assert.equal(rollbackTar.status, 0, rollbackTar.stderr);

    const partialFailure = spawnSync(
      "bash",
      [
        "-c",
        `
        set -euo pipefail
        BINARY_NAME=wegent-executor
        INSTALL_DIR="$TEST_INSTALL_DIR"
        print_info() { :; }
        print_success() { :; }
        print_warning() { printf '%s\\n' "$*" >&2; }
        print_error() { printf '%s\\n' "$*" >&2; }
        mv() {
          if [[ "$1" == "$INSTALL_DIR/.dws.new."* && "$2" == "$INSTALL_DIR/dws" ]]; then
            return 1
          fi
          command mv "$@"
        }
        ${installFunctions}
        if ! install_runtime_archive "$TEST_ARCHIVE"; then
          exit 42
        fi
        exit 0
      `,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          TEST_INSTALL_DIR: installDir,
          TEST_ARCHIVE: rollbackArchive,
        },
      },
    );
    assert.equal(partialFailure.status, 42, partialFailure.stderr);
    assert.match(readFileSync(join(installDir, "wegent-executor"), "utf8"), /2\.0\.39/);
    assert.match(readFileSync(join(installDir, "dws"), "utf8"), /1\.0\.58/);
    assert.equal(
      readFileSync(join(installDir, "connection-runtime", "connection-runtime.json"), "utf8"),
      '{"schemaVersion":1}\n',
    );
    assert.equal(readFileSync(join(installDir, ".install-mode"), "utf8").trim(), "runtime-archive");

    // Standalone fallback marks .install-mode=standalone and honors WEGENT_EXECUTOR_HOME.
    const customHome = join(workDir, "custom-home");
    const standaloneSource = join(workDir, "standalone-bin");
    writeFileSync(standaloneSource, "#!/bin/sh\necho standalone\n");
    const standaloneResult = spawnSync(
      "bash",
      [
        "-c",
        `
        set -euo pipefail
        eval "$(grep -E '^(EXECUTOR_HOME_DIR|INSTALL_DIR|BINARY_NAME)=' "$INSTALLER_SCRIPT")"
        mkdir -p "$INSTALL_DIR"
        INSTALL_ASSET_KIND="binary"
        DOWNLOAD_URL="file://$TEST_STANDALONE"
        CHECKSUM_URL=""
        FALLBACK_DOWNLOAD_URL=""
        print_info() { :; }
        print_success() { :; }
        print_warning() { printf '%s\\n' "$*" >&2; }
        print_error() { printf '%s\\n' "$*" >&2; }
        curl() {
          local out="" url=""
          while [[ $# -gt 0 ]]; do
            case "$1" in
              -o) out="$2"; shift 2 ;;
              -*) shift ;;
              *) url="$1"; shift ;;
            esac
          done
          cp "\${url#file://}" "$out"
        }
        ${installFunctions}
        download_binary
        verify_installation
      `,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          WEGENT_EXECUTOR_HOME: customHome,
          INSTALLER_SCRIPT: new URL("../../executor/scripts/local_executor_install.sh", import.meta.url).pathname,
          TEST_STANDALONE: standaloneSource,
        },
      },
    );
    assert.equal(standaloneResult.status, 0, standaloneResult.stderr);
    assert.equal(existsSync(join(customHome, "bin", "wegent-executor")), true);
    assert.equal(
      readFileSync(join(customHome, "bin", ".install-mode"), "utf8").trim(),
      "standalone",
    );

    // Explicit --version flow: transient HTTP 503 must NOT downgrade to standalone.
    const transientDir = join(workDir, "transient-bin");
    mkdirSync(transientDir, { recursive: true });
    const runOptionalFlow = ({ targetDir, archiveCode, checksumCode = "200", hideHashTools = false }) =>
      spawnSync(
        "bash",
        [
          "-c",
          `
          set -euo pipefail
          BINARY_NAME=wegent-executor
          INSTALL_DIR="$TEST_INSTALL_DIR"
          INSTALL_ASSET_KIND="runtime-archive-or-binary"
          DOWNLOAD_URL="https://example.invalid/wegent-executor-runtime-linux-amd64.tar.gz"
          CHECKSUM_URL="https://example.invalid/wegent-executor-runtime-linux-amd64.tar.gz.sha256"
          FALLBACK_DOWNLOAD_URL="https://example.invalid/wegent-executor-linux-amd64"
          print_info() { :; }
          print_success() { :; }
          print_warning() { printf '%s\\n' "$*" >&2; }
          print_error() { printf '%s\\n' "$*" >&2; }
          command() {
            if [[ "$TEST_HIDE_HASH_TOOLS" == "true" && "$1" == -v ]] && [[ "$2" == sha256sum || "$2" == shasum || "$2" == openssl ]]; then
              return 1
            fi
            builtin command "$@"
          }
          curl() {
            local out="" url="" write_code=false
            while [[ $# -gt 0 ]]; do
              case "$1" in
                -o) out="$2"; shift 2 ;;
                -w) write_code=true; shift 2 ;;
                -*) shift ;;
                *) url="$1"; shift ;;
              esac
            done
            if [[ "$url" == *.tar.gz ]]; then
              if [[ "$TEST_ARCHIVE_CODE" == "200" ]]; then
                cp "$TEST_ARCHIVE" "$out"
              fi
              if [[ "$write_code" == true ]]; then
                printf '%s' "$TEST_ARCHIVE_CODE"
                return 0
              fi
              [[ "$TEST_ARCHIVE_CODE" == "200" ]]
              return $?
            fi
            if [[ "$url" == *.sha256 ]]; then
              if [[ "$TEST_CHECKSUM_CODE" == "200" ]]; then
                cp "$TEST_CHECKSUM" "$out"
                return 0
              fi
              return 22
            fi
            cp "$TEST_STANDALONE" "$out"
            return 0
          }
          ${installFunctions}
          download_binary
          verify_installation
        `,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            TEST_INSTALL_DIR: targetDir,
            TEST_ARCHIVE: archivePath,
            TEST_CHECKSUM: checksumPath,
            TEST_STANDALONE: standaloneSource,
            TEST_ARCHIVE_CODE: archiveCode,
            TEST_CHECKSUM_CODE: checksumCode,
            TEST_HIDE_HASH_TOOLS: String(hideHashTools),
          },
        },
      );

    const transientFailure = runOptionalFlow({ targetDir: transientDir, archiveCode: "503" });
    assert.notEqual(transientFailure.status, 0);
    assert.match(transientFailure.stderr, /refusing to downgrade/i);
    assert.equal(existsSync(join(transientDir, "wegent-executor")), false);
    assert.equal(existsSync(join(transientDir, ".install-mode")), false);

    // Explicit --version flow: confirmed HTTP 404 falls back to standalone cleanly.
    const notFoundDir = join(workDir, "notfound-bin");
    mkdirSync(notFoundDir, { recursive: true });
    const confirmedFallback = runOptionalFlow({ targetDir: notFoundDir, archiveCode: "404" });
    assert.equal(confirmedFallback.status, 0, confirmedFallback.stderr);
    assert.equal(existsSync(join(notFoundDir, "wegent-executor")), true);
    assert.equal(readFileSync(join(notFoundDir, ".install-mode"), "utf8").trim(), "standalone");

    // Explicit --version flow: missing .sha256 checksum must fail without installing.
    const missingChecksumDir = join(workDir, "missing-checksum-bin");
    mkdirSync(missingChecksumDir, { recursive: true });
    const missingChecksum = runOptionalFlow({
      targetDir: missingChecksumDir,
      archiveCode: "200",
      checksumCode: "404",
    });
    assert.notEqual(missingChecksum.status, 0);
    assert.match(missingChecksum.stderr, /Failed to download checksum/i);
    assert.equal(existsSync(join(missingChecksumDir, "wegent-executor")), false);

    // Missing all SHA-256 tools must fail without installing the unverified runtime archive.
    const noHashToolsDir = join(workDir, "no-hash-tools-bin");
    mkdirSync(noHashToolsDir, { recursive: true });
    const noHashTools = runOptionalFlow({
      targetDir: noHashToolsDir,
      archiveCode: "200",
      checksumCode: "200",
      hideHashTools: true,
    });
    assert.notEqual(noHashTools.status, 0);
    assert.match(noHashTools.stderr, /Cannot verify SHA-256 checksum/i);
    assert.equal(existsSync(join(noHashToolsDir, "wegent-executor")), false);

    // Standalone fallback must remove stale runtime companions and roll back on marker commit failure.
    const standaloneCleanupDir = join(workDir, "standalone-cleanup-bin");
    mkdirSync(standaloneCleanupDir, { recursive: true });
    const seedRuntime = spawnSync(
      "bash",
      [
        "-c",
        `
        set -euo pipefail
        BINARY_NAME=wegent-executor
        INSTALL_DIR="$TEST_INSTALL_DIR"
        print_info() { :; }
        print_success() { :; }
        print_warning() { printf '%s\\n' "$*" >&2; }
        print_error() { printf '%s\\n' "$*" >&2; }
        ${installFunctions}
        install_runtime_archive "$TEST_ARCHIVE"
      `,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, TEST_INSTALL_DIR: standaloneCleanupDir, TEST_ARCHIVE: archivePath },
      },
    );
    assert.equal(seedRuntime.status, 0, seedRuntime.stderr);

    const markerFail = spawnSync(
      "bash",
      [
        "-c",
        `
        set -euo pipefail
        BINARY_NAME=wegent-executor
        INSTALL_DIR="$TEST_INSTALL_DIR"
        print_info() { :; }
        print_success() { :; }
        print_warning() { printf '%s\\n' "$*" >&2; }
        print_error() { printf '%s\\n' "$*" >&2; }
        mv() {
          if [[ "$1" == "-f" && "$2" == "$INSTALL_DIR/.install-mode.new."* && "$3" == "$INSTALL_DIR/.install-mode" ]]; then
            return 1
          fi
          command mv "$@"
        }
        ${installFunctions}
        if ! install_standalone_binary "$TEST_STANDALONE"; then
          exit 43
        fi
      `,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, TEST_INSTALL_DIR: standaloneCleanupDir, TEST_STANDALONE: standaloneSource },
      },
    );
    assert.equal(markerFail.status, 43, markerFail.stderr);
    assert.match(readFileSync(join(standaloneCleanupDir, "wegent-executor"), "utf8"), /2\.0\.39/);
    assert.equal(existsSync(join(standaloneCleanupDir, "dws")), true);
    assert.equal(existsSync(join(standaloneCleanupDir, "connection-runtime", "connection-runtime.json")), true);
    assert.equal(readFileSync(join(standaloneCleanupDir, ".install-mode"), "utf8").trim(), "runtime-archive");
    assert.equal(existsSync(join(standaloneCleanupDir, ".install.lock")), false);

    const standaloneCopy = join(workDir, "standalone-copy");
    writeFileSync(standaloneCopy, "#!/bin/sh\necho standalone\n");
    const standaloneClean = spawnSync(
      "bash",
      [
        "-c",
        `
        set -euo pipefail
        BINARY_NAME=wegent-executor
        INSTALL_DIR="$TEST_INSTALL_DIR"
        print_info() { :; }
        print_success() { :; }
        print_warning() { printf '%s\\n' "$*" >&2; }
        print_error() { printf '%s\\n' "$*" >&2; }
        ${installFunctions}
        install_standalone_binary "$TEST_STANDALONE"
      `,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, TEST_INSTALL_DIR: standaloneCleanupDir, TEST_STANDALONE: standaloneCopy },
      },
    );
    assert.equal(standaloneClean.status, 0, standaloneClean.stderr);
    assert.match(readFileSync(join(standaloneCleanupDir, "wegent-executor"), "utf8"), /standalone/);
    assert.equal(existsSync(join(standaloneCleanupDir, "dws")), false);
    assert.equal(existsSync(join(standaloneCleanupDir, "connection-runtime")), false);
    assert.equal(existsSync(join(standaloneCleanupDir, "release.json")), false);
    assert.equal(readFileSync(join(standaloneCleanupDir, ".install-mode"), "utf8").trim(), "standalone");

    // SIGTERM mid-swap must roll back all replaced components cleanly and release the lock.
    const termDir = join(workDir, "sigterm-bin");
    mkdirSync(termDir, { recursive: true });
    assert.equal(
      spawnSync(
        "bash",
        [
          "-c",
          `
          set -euo pipefail
          BINARY_NAME=wegent-executor
          INSTALL_DIR="$TEST_INSTALL_DIR"
          print_info() { :; }
          print_success() { :; }
          print_warning() { :; }
          print_error() { printf '%s\\n' "$*" >&2; }
          ${installFunctions}
          install_runtime_archive "$TEST_ARCHIVE"
        `,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, TEST_INSTALL_DIR: termDir, TEST_ARCHIVE: archivePath },
        },
      ).status,
      0,
    );
    // SIGTERM arriving AFTER a live rename completes (before any post-mv flag could update)
    // must still roll back every component cleanly and release the lock.
    const termInterrupted = spawnSync(
      "bash",
      [
        "-c",
        `
        set -euo pipefail
        BINARY_NAME=wegent-executor
        INSTALL_DIR="$TEST_INSTALL_DIR"
        print_info() { :; }
        print_success() { :; }
        print_warning() { :; }
        print_error() { printf '%s\\n' "$*" >&2; }
        mv() {
          command mv "$@"
          if [[ "$1" == "$INSTALL_DIR/.dws.new."* && "$2" == "$INSTALL_DIR/dws" ]]; then
            kill -TERM $$
          fi
        }
        ${installFunctions}
        install_runtime_archive "$TEST_ARCHIVE"
      `,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, TEST_INSTALL_DIR: termDir, TEST_ARCHIVE: rollbackArchive },
      },
    );
    assert.notEqual(termInterrupted.status, 0);
    assert.match(readFileSync(join(termDir, "wegent-executor"), "utf8"), /2\.0\.39/);
    assert.match(readFileSync(join(termDir, "dws"), "utf8"), /1\.0\.58/);
    assert.equal(
      readFileSync(join(termDir, "connection-runtime", "connection-runtime.json"), "utf8"),
      '{"schemaVersion":1}\n',
    );
    assert.equal(readFileSync(join(termDir, "release.json"), "utf8"), '{"version":"2.0.39"}\n');
    assert.equal(readFileSync(join(termDir, ".install-mode"), "utf8").trim(), "runtime-archive");
    assert.equal(existsSync(join(termDir, ".install.lock")), false);

    // SIGTERM arriving AFTER standalone binary rename completes must also restore prior runtime companions.
    const standaloneTermCopy = join(workDir, "standalone-term-bin");
    writeFileSync(standaloneTermCopy, "#!/bin/sh\necho standalone-term\n");
    chmodSync(standaloneTermCopy, 0o755);
    const standaloneTermInterrupted = spawnSync(
      "bash",
      [
        "-c",
        `
        set -euo pipefail
        BINARY_NAME=wegent-executor
        INSTALL_DIR="$TEST_INSTALL_DIR"
        print_info() { :; }
        print_success() { :; }
        print_warning() { :; }
        print_error() { printf '%s\\n' "$*" >&2; }
        mv() {
          command mv "$@"
          if [[ "$1" == "$INSTALL_DIR/.wegent-executor.new."* && "$2" == "$INSTALL_DIR/wegent-executor" ]]; then
            kill -TERM $$
          fi
        }
        ${installFunctions}
        install_standalone_binary "$TEST_STANDALONE"
      `,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, TEST_INSTALL_DIR: termDir, TEST_STANDALONE: standaloneTermCopy },
      },
    );
    assert.notEqual(standaloneTermInterrupted.status, 0);
    assert.match(readFileSync(join(termDir, "wegent-executor"), "utf8"), /2\.0\.39/);
    assert.match(readFileSync(join(termDir, "dws"), "utf8"), /1\.0\.58/);
    assert.equal(
      readFileSync(join(termDir, "connection-runtime", "connection-runtime.json"), "utf8"),
      '{"schemaVersion":1}\n',
    );
    assert.equal(readFileSync(join(termDir, "release.json"), "utf8"), '{"version":"2.0.39"}\n');
    assert.equal(readFileSync(join(termDir, ".install-mode"), "utf8").trim(), "runtime-archive");
    assert.equal(existsSync(join(termDir, ".install.lock")), false);

    // Deterministic live-lock concurrency: holder records its live subshell PID, blocks a contender
    // and times out a third installer while paused, then strictly serializes A before B on release.
    const concurrentDir = join(workDir, "concurrent-bin");
    const syncDir = join(workDir, "concurrent-sync");
    mkdirSync(concurrentDir, { recursive: true });
    mkdirSync(syncDir, { recursive: true });
    const concurrentResult = spawnSync(
      "bash",
      [
        "-c",
        `
        set -euo pipefail
        BINARY_NAME=wegent-executor
        INSTALL_DIR="$TEST_INSTALL_DIR"
        SYNC_DIR="$TEST_SYNC_DIR"
        EVENTS_LOG="$SYNC_DIR/events.log"
        print_info() { :; }
        print_success() { :; }
        print_warning() { :; }
        print_error() { printf '%s\\n' "$*" >&2; }
        ${installFunctions}
        release_install_lock() {
          if [[ -n "\${INSTALL_LOCK_OWNER:-}" ]]; then
            printf '%s_exit\\n' "$TEST_LABEL" >> "$EVENTS_LOG"
          fi
          release_owned_lock_dir "$INSTALL_DIR/.install.lock" "\${INSTALL_LOCK_OWNER:-}"
          INSTALL_LOCK_OWNER=""
          if [[ "\${INSTALL_LOCK_FD_OPEN:-false}" == true ]]; then
            exec 9>&-
            INSTALL_LOCK_FD_OPEN=false
          fi
        }
        tar() {
          printf '%s_enter\\n' "$TEST_LABEL" >> "$EVENTS_LOG"
          if [[ "$TEST_LABEL" == "A" ]]; then
            : > "$SYNC_DIR/a_holding"
            while [[ ! -f "$SYNC_DIR/release_a" ]]; do
              sleep 0.05
            done
          fi
          command tar "$@"
        }
        (
          TEST_LABEL="A"
          install_runtime_archive "$TEST_ARCHIVE_A"
        ) &
        pid_a=$!
        while [[ ! -f "$SYNC_DIR/a_holding" ]]; do
          sleep 0.05
        done
        recorded_pid="$(tr -d '[:space:]' < "$INSTALL_DIR/.install.lock/pid")"
        if [[ "$recorded_pid" != "$pid_a" ]] || ! kill -0 "$recorded_pid" 2>/dev/null; then
          echo "Lock did not record live subshell PID: expected=$pid_a got=$recorded_pid" >&2
          : > "$SYNC_DIR/release_a"
          wait "$pid_a" || true
          exit 1
        fi
        (
          TEST_LABEL="B"
          install_runtime_archive "$TEST_ARCHIVE_B"
        ) &
        pid_b=$!
        # A third installer with a 1s timeout must fail while A holds the live lock,
        # proving neither B nor C can falsely reclaim A's lock.
        if (TEST_LABEL="C" WEGENT_INSTALL_LOCK_TIMEOUT_SECONDS=1 install_runtime_archive "$TEST_ARCHIVE_B") 2>"$SYNC_DIR/c.err"; then
          echo "Third installer bypassed live lock" >&2
          : > "$SYNC_DIR/release_a"
          wait "$pid_a" "$pid_b" || true
          exit 1
        fi
        if grep -q '^B_enter$' "$EVENTS_LOG"; then
          echo "Contender B entered critical section while A held live lock" >&2
          : > "$SYNC_DIR/release_a"
          wait "$pid_a" "$pid_b" || true
          exit 1
        fi
        : > "$SYNC_DIR/release_a"
        wait "$pid_a"
        wait "$pid_b"
      `,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          TEST_INSTALL_DIR: concurrentDir,
          TEST_SYNC_DIR: syncDir,
          TEST_ARCHIVE_A: archivePath,
          TEST_ARCHIVE_B: rollbackArchive,
        },
      },
    );
    assert.equal(concurrentResult.status, 0, concurrentResult.stderr);
    assert.match(readFileSync(join(syncDir, "c.err"), "utf8"), /installation is already in progress/);
    assert.deepEqual(
      readFileSync(join(syncDir, "events.log"), "utf8").trim().split("\n"),
      ["A_enter", "A_exit", "B_enter", "B_exit"],
    );
    assert.match(readFileSync(join(concurrentDir, "wegent-executor"), "utf8"), /2\.0\.40/);
    assert.match(readFileSync(join(concurrentDir, "dws"), "utf8"), /1\.0\.59/);
    assert.equal(
      readFileSync(join(concurrentDir, "connection-runtime", "connection-runtime.json"), "utf8"),
      '{"schemaVersion":2}\n',
    );
    assert.equal(existsSync(join(concurrentDir, ".install.lock")), false);

    // Deterministic stale-lock reclaim race: two contenders racing on a dead-PID lock must
    // serialize cleanly so the loser cannot delete the winner's newly-created live lock.
    const reclaimRaceDir = join(workDir, "reclaim-race-bin");
    const reclaimSyncDir = join(workDir, "reclaim-race-sync");
    mkdirSync(reclaimRaceDir, { recursive: true });
    mkdirSync(reclaimSyncDir, { recursive: true });
    const staleReclaimRace = spawnSync(
      "bash",
      [
        "-c",
        `
        set -euo pipefail
        BINARY_NAME=wegent-executor
        INSTALL_DIR="$TEST_INSTALL_DIR"
        SYNC_DIR="$TEST_SYNC_DIR"
        EVENTS_LOG="$SYNC_DIR/reclaim.log"
        print_info() { :; }
        print_success() { :; }
        print_warning() { :; }
        print_error() { printf '%s\\n' "$*" >&2; }
        ${installFunctions}
        release_install_lock() {
          if [[ -n "\${INSTALL_LOCK_OWNER:-}" ]]; then
            printf 'exit\\n' >> "$EVENTS_LOG"
          fi
          release_owned_lock_dir "$INSTALL_DIR/.install.lock" "\${INSTALL_LOCK_OWNER:-}"
          INSTALL_LOCK_OWNER=""
          if [[ "\${INSTALL_LOCK_FD_OPEN:-false}" == true ]]; then
            exec 9>&-
            INSTALL_LOCK_FD_OPEN=false
          fi
        }
        true &
        dead_pid=$!
        wait "$dead_pid"
        mkdir -p "$INSTALL_DIR/.install.lock"
        printf '%s\\n' "$dead_pid" > "$INSTALL_DIR/.install.lock/pid"
        printf '%s\\n' "dead-owner" > "$INSTALL_DIR/.install.lock/owner"
        tar() {
          printf 'enter\\n' >> "$EVENTS_LOG"
          if mkdir "$SYNC_DIR/first_winner" 2>/dev/null; then
            : > "$SYNC_DIR/winner_holding"
            while [[ ! -f "$SYNC_DIR/release_winner" ]]; do
              sleep 0.05
            done
          fi
          command tar "$@"
        }
        (
          install_runtime_archive "$TEST_ARCHIVE_A"
        ) &
        pid_1=$!
        (
          install_runtime_archive "$TEST_ARCHIVE_B"
        ) &
        pid_2=$!
        while [[ ! -f "$SYNC_DIR/winner_holding" ]]; do
          sleep 0.05
        done
        # Give the loser several polling cycles while the winner holds its newly-reclaimed lock.
        sleep 0.7
        enter_count="$(grep -c '^enter$' "$EVENTS_LOG")"
        if [[ "$enter_count" -ne 1 ]]; then
          echo "Stale-lock reclaim race allowed concurrent entry: enter_count=$enter_count" >&2
          : > "$SYNC_DIR/release_winner"
          wait "$pid_1" "$pid_2" || true
          exit 1
        fi
        : > "$SYNC_DIR/release_winner"
        wait "$pid_1"
        wait "$pid_2"
      `,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          TEST_INSTALL_DIR: reclaimRaceDir,
          TEST_SYNC_DIR: reclaimSyncDir,
          TEST_ARCHIVE_A: archivePath,
          TEST_ARCHIVE_B: rollbackArchive,
        },
      },
    );
    assert.equal(staleReclaimRace.status, 0, staleReclaimRace.stderr);
    assert.deepEqual(
      readFileSync(join(reclaimSyncDir, "reclaim.log"), "utf8").trim().split("\n"),
      ["enter", "exit", "enter", "exit"],
    );
    assert.equal(existsSync(join(reclaimRaceDir, ".install.lock")), false);
    assert.equal(existsSync(join(reclaimRaceDir, ".install.lock.reclaim")), false);

    // End-to-end upgrade from an older Linux ARM64 standalone fallback (.install-mode=standalone)
    // to a newly published full runtime bundle (.install-mode=runtime-archive + dws + connection-runtime).
    const arm64UpgradeDir = join(workDir, "arm64-upgrade-bin");
    mkdirSync(arm64UpgradeDir, { recursive: true });
    const oldArm64Binary = join(workDir, "wegent-executor-linux-arm64-old");
    writeFileSync(oldArm64Binary, "#!/bin/sh\necho 2.0.38-arm64-standalone\n");
    chmodSync(oldArm64Binary, 0o755);
    const arm64Fallback = spawnSync(
      "bash",
      [
        "-c",
        `
        set -euo pipefail
        BINARY_NAME=wegent-executor
        INSTALL_DIR="$TEST_INSTALL_DIR"
        INSTALL_ASSET_KIND="runtime-archive-or-binary"
        DOWNLOAD_URL="https://example.invalid/wegent-executor-runtime-linux-arm64.tar.gz"
        CHECKSUM_URL="https://example.invalid/wegent-executor-runtime-linux-arm64.tar.gz.sha256"
        FALLBACK_DOWNLOAD_URL="file://$TEST_OLD_BINARY"
        print_info() { :; }
        print_success() { :; }
        print_warning() { printf '%s\\n' "$*" >&2; }
        print_error() { printf '%s\\n' "$*" >&2; }
        curl() {
          local out="" url="" write_code=false
          while [[ $# -gt 0 ]]; do
            case "$1" in
              -o) out="$2"; shift 2 ;;
              -w) write_code=true; shift 2 ;;
              -*) shift ;;
              *) url="$1"; shift ;;
            esac
          done
          if [[ "$url" == https://example.invalid/* ]]; then
            if [[ "$write_code" == true ]]; then printf '404'; fi
            return 0
          fi
          cp "\${url#file://}" "$out"
          if [[ "$write_code" == true ]]; then printf '200'; fi
        }
        ${installFunctions}
        download_binary
      `,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, TEST_INSTALL_DIR: arm64UpgradeDir, TEST_OLD_BINARY: oldArm64Binary },
      },
    );
    assert.equal(arm64Fallback.status, 0, arm64Fallback.stderr);
    assert.equal(readFileSync(join(arm64UpgradeDir, ".install-mode"), "utf8").trim(), "standalone");
    assert.equal(existsSync(join(arm64UpgradeDir, "dws")), false);
    assert.equal(existsSync(join(arm64UpgradeDir, "connection-runtime")), false);

    // Now publish the full runtime bundle for Linux ARM64 and upgrade the exact same directory.
    const arm64Upgrade = spawnSync(
      "bash",
      [
        "-c",
        `
        set -euo pipefail
        BINARY_NAME=wegent-executor
        INSTALL_DIR="$TEST_INSTALL_DIR"
        INSTALL_ASSET_KIND="runtime-archive"
        DOWNLOAD_URL="file://$TEST_ARCHIVE"
        CHECKSUM_URL="file://$TEST_CHECKSUM"
        FALLBACK_DOWNLOAD_URL=""
        print_info() { :; }
        print_success() { :; }
        print_warning() { printf '%s\\n' "$*" >&2; }
        print_error() { printf '%s\\n' "$*" >&2; }
        curl() {
          local out="" url=""
          while [[ $# -gt 0 ]]; do
            case "$1" in
              -o) out="$2"; shift 2 ;;
              -*) shift ;;
              *) url="$1"; shift ;;
            esac
          done
          cp "\${url#file://}" "$out"
        }
        ${installFunctions}
        download_binary
        verify_installation
      `,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          TEST_INSTALL_DIR: arm64UpgradeDir,
          TEST_ARCHIVE: archivePath,
          TEST_CHECKSUM: checksumPath,
        },
      },
    );
    assert.equal(arm64Upgrade.status, 0, arm64Upgrade.stderr);
    assert.match(readFileSync(join(arm64UpgradeDir, "wegent-executor"), "utf8"), /2\.0\.39/);
    assert.match(readFileSync(join(arm64UpgradeDir, "dws"), "utf8"), /1\.0\.58/);
    assert.equal(
      readFileSync(join(arm64UpgradeDir, "connection-runtime", "connection-runtime.json"), "utf8"),
      '{"schemaVersion":1}\n',
    );
    assert.equal(
      readFileSync(join(arm64UpgradeDir, ".install-mode"), "utf8").trim(),
      "runtime-archive",
    );

    // SIGTERM during partial download or tar extraction must clean up partial archives,
    // unpacked stage directories, and locks without disturbing the existing installation.
    for (const [label, hookCmd] of [
      [
        "partial-download-term",
        'fetch_url() { printf "partial-archive-bytes" > "$2"; kill -TERM $$; sleep 10; }',
      ],
      [
        "tar-extract-term",
        'tar() { command tar "$@"; kill -TERM $$; sleep 10; }',
      ],
    ]) {
      const cleanupDir = join(workDir, `sigterm-clean-${label}`);
      const cleanupTmp = join(workDir, `sigterm-tmp-${label}`);
      mkdirSync(cleanupDir, { recursive: true });
      mkdirSync(cleanupTmp, { recursive: true });
      writeFileSync(join(cleanupDir, "wegent-executor"), "#!/bin/sh\necho standalone-preserved\n");
      chmodSync(join(cleanupDir, "wegent-executor"), 0o755);
      writeFileSync(join(cleanupDir, ".install-mode"), "standalone\n");
      const termCleanResult = spawnSync(
        "bash",
        [
          "-c",
          `
          set -euo pipefail
          BINARY_NAME=wegent-executor
          INSTALL_DIR="$TEST_INSTALL_DIR"
          INSTALL_ASSET_KIND="runtime-archive"
          DOWNLOAD_URL="file://$TEST_ARCHIVE"
          CHECKSUM_URL="file://$TEST_CHECKSUM"
          TMPDIR="$TEST_TMPDIR"
          export TMPDIR
          print_info() { :; }
          print_success() { :; }
          print_warning() { :; }
          print_error() { printf '%s\\n' "$*" >&2; }
          curl() {
            local out="" url=""
            while [[ $# -gt 0 ]]; do
              case "$1" in
                -o) out="$2"; shift 2 ;;
                -*) shift ;;
                *) url="$1"; shift ;;
              esac
            done
            cp "\${url#file://}" "$out"
          }
          ${installFunctions}
          ${hookCmd}
          download_binary
        `,
        ],
        {
          encoding: "utf8",
          timeout: 10000,
          env: {
            ...process.env,
            TEST_INSTALL_DIR: cleanupDir,
            TEST_TMPDIR: cleanupTmp,
            TEST_ARCHIVE: archivePath,
            TEST_CHECKSUM: checksumPath,
          },
        },
      );
      assert.notEqual(termCleanResult.status, 0, label);
      assert.deepEqual(
        readdirSync(cleanupTmp),
        [],
        `${label}: TMPDIR must have zero leaked partial archives or unpacked stage dirs`,
      );
      assert.equal(existsSync(join(cleanupDir, ".install.lock")), false, label);
      assert.equal(readFileSync(join(cleanupDir, ".install-mode"), "utf8").trim(), "standalone", label);
      assert.match(readFileSync(join(cleanupDir, "wegent-executor"), "utf8"), /standalone-preserved/, label);
    }

    // Bounded exit when stale-lock reclaim fails due to a live reclaimer (no infinite loop / busy-spin).
    const liveReclaimDir = join(workDir, "live-reclaim-bin");
    const liveReclaimSleepLog = join(workDir, "live-reclaim-sleeps");
    mkdirSync(liveReclaimDir, { recursive: true });
    const liveReclaimResult = spawnSync(
      "bash",
      [
        "-c",
        `
        set -euo pipefail
        BINARY_NAME=wegent-executor
        INSTALL_DIR="$TEST_INSTALL_DIR"
        WEGENT_INSTALL_LOCK_TIMEOUT_SECONDS=1
        print_info() { :; }
        print_success() { :; }
        print_warning() { :; }
        print_error() { printf '%s\\n' "$*" >&2; }
        sleep() {
          printf '%s\\n' "$1" >> "$TEST_SLEEP_LOG"
          command sleep 0.01
        }
        ${installFunctions}
        true &
        dead_pid=$!
        wait "$dead_pid"
        mkdir -p "$INSTALL_DIR/.install.lock" "$INSTALL_DIR/.install.lock.reclaim"
        printf '%s\\n' "$dead_pid" > "$INSTALL_DIR/.install.lock/pid"
        printf '%s\\n' "$$" > "$INSTALL_DIR/.install.lock.reclaim/pid"
        printf '%s\\n' "live-reclaimer" > "$INSTALL_DIR/.install.lock.reclaim/owner"
        acquire_install_lock
      `,
      ],
      {
        encoding: "utf8",
        timeout: 10000,
        env: {
          ...process.env,
          TEST_INSTALL_DIR: liveReclaimDir,
          TEST_SLEEP_LOG: liveReclaimSleepLog,
        },
      },
    );
    assert.notEqual(liveReclaimResult.status, 0);
    assert.match(liveReclaimResult.stderr, /installation is already in progress/);
    assert.equal(existsSync(join(liveReclaimDir, ".install.lock.reclaim")), true);
    assert.equal(
      readFileSync(join(liveReclaimSleepLog), "utf8").trim().split("\n").length,
      4,
      "Contended reclaim must sleep between bounded attempts (max_attempts=5 -> 4 sleeps)",
    );

    // Bounded exit when moving the stale lock aside keeps failing (no bypass of attempts/sleep).
    const failedMoveDir = join(workDir, "failed-move-bin");
    const failedMoveSleepLog = join(workDir, "failed-move-sleeps");
    mkdirSync(failedMoveDir, { recursive: true });
    const failedMoveResult = spawnSync(
      "bash",
      [
        "-c",
        `
        set -euo pipefail
        BINARY_NAME=wegent-executor
        INSTALL_DIR="$TEST_INSTALL_DIR"
        WEGENT_INSTALL_LOCK_TIMEOUT_SECONDS=1
        print_info() { :; }
        print_success() { :; }
        print_warning() { :; }
        print_error() { printf '%s\\n' "$*" >&2; }
        sleep() {
          printf '%s\\n' "$1" >> "$TEST_SLEEP_LOG"
          command sleep 0.01
        }
        mv() {
          if [[ "$1" == "$INSTALL_DIR/.install.lock" && "$2" == "$INSTALL_DIR/.install.lock.stale."* ]]; then
            return 1
          fi
          command mv "$@"
        }
        ${installFunctions}
        true &
        dead_pid=$!
        wait "$dead_pid"
        mkdir -p "$INSTALL_DIR/.install.lock"
        printf '%s\\n' "$dead_pid" > "$INSTALL_DIR/.install.lock/pid"
        acquire_install_lock
      `,
      ],
      {
        encoding: "utf8",
        timeout: 10000,
        env: {
          ...process.env,
          TEST_INSTALL_DIR: failedMoveDir,
          TEST_SLEEP_LOG: failedMoveSleepLog,
        },
      },
    );
    assert.notEqual(failedMoveResult.status, 0);
    assert.match(failedMoveResult.stderr, /installation is already in progress/);
    assert.equal(existsSync(join(failedMoveDir, ".install.lock.reclaim")), false);
    assert.equal(
      readFileSync(failedMoveSleepLog, "utf8").trim().split("\n").length,
      4,
      "Failed stale-lock move must count attempts and sleep rather than spin infinitely",
    );

    // Interrupted lock/reclaim initialization recovery:
    // 1) .install.lock without pid, 2) dead .install.lock + .install.lock.reclaim without pid,
    // 3) both .install.lock (no pid) and .install.lock.reclaim (corrupt pid) simultaneously.
    for (const [label, setupCmd] of [
      ["lock-missing-pid", 'mkdir -p "$INSTALL_DIR/.install.lock"'],
      [
        "reclaim-missing-pid",
        'true & dead_pid=$!; wait "$dead_pid"; mkdir -p "$INSTALL_DIR/.install.lock" "$INSTALL_DIR/.install.lock.reclaim"; printf "%s\\n" "$dead_pid" > "$INSTALL_DIR/.install.lock/pid"',
      ],
      [
        "both-corrupt-or-missing-pid",
        'mkdir -p "$INSTALL_DIR/.install.lock" "$INSTALL_DIR/.install.lock.reclaim"; printf "corrupt\\n" > "$INSTALL_DIR/.install.lock.reclaim/pid"',
      ],
    ]) {
      const initDir = join(workDir, `init-${label}`);
      mkdirSync(initDir, { recursive: true });
      const initResult = spawnSync(
        "bash",
        [
          "-c",
          `
          set -euo pipefail
          BINARY_NAME=wegent-executor
          INSTALL_DIR="$TEST_INSTALL_DIR"
          WEGENT_INSTALL_LOCK_TIMEOUT_SECONDS=2
          print_info() { :; }
          print_success() { :; }
          print_warning() { :; }
          print_error() { printf '%s\\n' "$*" >&2; }
          sleep() { command sleep 0.01; }
          ${installFunctions}
          ${setupCmd}
          acquire_install_lock
          recorded_pid="$(tr -d '[:space:]' < "$INSTALL_DIR/.install.lock/pid")"
          [[ "$recorded_pid" == "$INSTALL_OWNER_PID" ]]
          release_install_lock
        `,
        ],
        {
          encoding: "utf8",
          timeout: 10000,
          env: { ...process.env, TEST_INSTALL_DIR: initDir },
        },
      );
      assert.equal(initResult.status, 0, `${label}: ${initResult.stderr}`);
      assert.equal(existsSync(join(initDir, ".install.lock")), false, label);
      assert.equal(existsSync(join(initDir, ".install.lock.reclaim")), false, label);
    }

    // Deterministic "dual stale locks + dual reclaimers" interleaving test:
    // Both .install.lock and .install.lock.reclaim are stale (tested with both dead PIDs and
    // missing/corrupt PIDs). Winner pauses mid-reclaim right after clearing .install.lock.reclaim
    // AND again inside the critical section while the loser actively polls; atomic kernel flock
    // must prevent the loser from stealing the reclaim or removing the winner's new live lock.
    for (const [label, setupCmd] of [
      [
        "dual-stale-dead-pids",
        'true & dead_pid=$!; wait "$dead_pid"; mkdir -p "$INSTALL_DIR/.install.lock" "$INSTALL_DIR/.install.lock.reclaim"; printf "%s\\n" "$dead_pid" > "$INSTALL_DIR/.install.lock/pid"; printf "%s\\n" "$dead_pid" > "$INSTALL_DIR/.install.lock.reclaim/pid"',
      ],
      [
        "dual-stale-missing-pids",
        'mkdir -p "$INSTALL_DIR/.install.lock" "$INSTALL_DIR/.install.lock.reclaim"; printf "corrupt\\n" > "$INSTALL_DIR/.install.lock.reclaim/pid"',
      ],
    ]) {
      const dualDir = join(workDir, `dual-reclaim-${label}`);
      const dualSync = join(workDir, `dual-reclaim-sync-${label}`);
      mkdirSync(dualDir, { recursive: true });
      mkdirSync(dualSync, { recursive: true });
      const dualResult = spawnSync(
        "bash",
        [
          "-c",
          `
          set -euo pipefail
          BINARY_NAME=wegent-executor
          INSTALL_DIR="$TEST_INSTALL_DIR"
          SYNC_DIR="$TEST_SYNC_DIR"
          EVENTS_LOG="$SYNC_DIR/events.log"
          CONTENDER_SLEEPS="$SYNC_DIR/contender.sleeps"
          print_info() { :; }
          print_success() { :; }
          print_warning() { :; }
          print_error() { printf '%s\\n' "$*" >&2; }
          sleep() {
            if [[ "$1" == "0.2" ]]; then
              printf 'poll\\n' >> "$CONTENDER_SLEEPS"
              command sleep 0.02 9>&-
              return 0
            fi
            command sleep 0.01 9>&-
          }
          mv() {
            command mv "$@"
            if [[ "$1" == "$INSTALL_DIR/.install.lock.reclaim" && "$2" == "$INSTALL_DIR/.install.lock.reclaim.stale."* ]]; then
              if mkdir "$SYNC_DIR/mid_reclaim_claimed" 2>/dev/null; then
                : > "$SYNC_DIR/mid_reclaim_holding"
                while [[ ! -f "$SYNC_DIR/release_mid_reclaim" ]]; do
                  command sleep 0.02 9>&-
                done
              fi
            fi
          }
          ${installFunctions}
          release_install_lock() {
            if [[ -n "\${INSTALL_LOCK_OWNER:-}" ]]; then
              printf 'exit\\n' >> "$EVENTS_LOG"
            fi
            release_owned_lock_dir "$INSTALL_DIR/.install.lock" "\${INSTALL_LOCK_OWNER:-}"
            INSTALL_LOCK_OWNER=""
            if [[ "\${INSTALL_LOCK_FD_OPEN:-false}" == true ]]; then
              exec 9>&-
              INSTALL_LOCK_FD_OPEN=false
            fi
          }
          tar() {
            printf 'enter\\n' >> "$EVENTS_LOG"
            if mkdir "$SYNC_DIR/critical_claimed" 2>/dev/null; then
              printf '%s\\n' "$INSTALL_OWNER_PID" > "$SYNC_DIR/winner_pid"
              : > "$SYNC_DIR/critical_holding"
              while [[ ! -f "$SYNC_DIR/release_critical" ]]; do
                command sleep 0.02 9>&-
              done
            fi
            command tar "$@"
          }
          ${setupCmd}
          (install_runtime_archive "$TEST_ARCHIVE_A") &
          pid_1=$!
          (install_runtime_archive "$TEST_ARCHIVE_B") &
          pid_2=$!

          while [[ ! -f "$SYNC_DIR/mid_reclaim_holding" ]]; do
            command sleep 0.02
          done
          polls_before="$(wc -l < "$CONTENDER_SLEEPS" 2>/dev/null | tr -d '[:space:]' || echo 0)"
          while [[ "$(wc -l < "$CONTENDER_SLEEPS" 2>/dev/null | tr -d '[:space:]' || echo 0)" -lt $((polls_before + 5)) ]]; do
            command sleep 0.02
          done
          if [[ -s "$EVENTS_LOG" ]]; then
            echo "${label}: loser entered critical section while winner was paused mid-reclaim" >&2
            : > "$SYNC_DIR/release_mid_reclaim"
            : > "$SYNC_DIR/release_critical"
            wait "$pid_1" "$pid_2" || true
            exit 1
          fi

          : > "$SYNC_DIR/release_mid_reclaim"
          while [[ ! -f "$SYNC_DIR/critical_holding" ]]; do
            command sleep 0.02
          done
          polls_mid="$(wc -l < "$CONTENDER_SLEEPS" 2>/dev/null | tr -d '[:space:]' || echo 0)"
          while [[ "$(wc -l < "$CONTENDER_SLEEPS" 2>/dev/null | tr -d '[:space:]' || echo 0)" -lt $((polls_mid + 5)) ]]; do
            command sleep 0.02
          done
          winner_pid="$(tr -d '[:space:]' < "$SYNC_DIR/winner_pid")"
          recorded_pid="$(tr -d '[:space:]' < "$INSTALL_DIR/.install.lock/pid" 2>/dev/null || true)"
          enter_count="$(grep -c '^enter$' "$EVENTS_LOG" || true)"
          if [[ "$recorded_pid" != "$winner_pid" ]] || ! kill -0 "$winner_pid" 2>/dev/null || [[ "$enter_count" -ne 1 ]]; then
            echo "${label}: loser disturbed winner live lock (winner=$winner_pid recorded=$recorded_pid enters=$enter_count)" >&2
            : > "$SYNC_DIR/release_critical"
            wait "$pid_1" "$pid_2" || true
            exit 1
          fi

          : > "$SYNC_DIR/release_critical"
          wait "$pid_1"
          wait "$pid_2"
        `,
        ],
        {
          encoding: "utf8",
          timeout: 15000,
          env: {
            ...process.env,
            TEST_INSTALL_DIR: dualDir,
            TEST_SYNC_DIR: dualSync,
            TEST_ARCHIVE_A: archivePath,
            TEST_ARCHIVE_B: rollbackArchive,
          },
        },
      );
      assert.equal(dualResult.status, 0, `${label}: ${dualResult.stderr}`);
      assert.deepEqual(
        readFileSync(join(dualSync, "events.log"), "utf8").trim().split("\n"),
        ["enter", "exit", "enter", "exit"],
        label,
      );
      assert.equal(existsSync(join(dualDir, ".install.lock")), false, label);
      assert.equal(existsSync(join(dualDir, ".install.lock.reclaim")), false, label);
    }

    // Metadata write failures and atomic lock primitive failures must fail fast (zero retries/sleeps)
    // and clean up both lock directory and kernel FD so subsequent installs succeed immediately.
    for (const [label, setupCmd, overrideCmd, expectedErr] of [
      [
        "fresh-lock-metadata",
        ":",
        'mv() { if [[ "$1" == "-f" && "$3" == "$INSTALL_DIR/.install.lock/pid" ]]; then return 1; fi; command mv "$@"; }',
        /Failed to record installation lock owner/,
      ],
      [
        "reclaimed-lock-metadata",
        'true & dead_pid=$!; wait "$dead_pid"; mkdir -p "$INSTALL_DIR/.install.lock" "$INSTALL_DIR/.install.lock.reclaim"; printf "%s\\n" "$dead_pid" > "$INSTALL_DIR/.install.lock/pid"; printf "%s\\n" "$dead_pid" > "$INSTALL_DIR/.install.lock.reclaim/pid"',
        'mv() { if [[ "$1" == "-f" && "$3" == "$INSTALL_DIR/.install.lock/pid" ]]; then return 1; fi; command mv "$@"; }',
        /Failed to record installation lock owner/,
      ],
      [
        "atomic-flock-unavailable",
        ":",
        "try_acquire_kernel_install_flock() { return 2; }",
        /Failed to acquire atomic installation lock/,
      ],
    ]) {
      const metaDir = join(workDir, `meta-${label}`);
      const metaSleepLog = join(workDir, `meta-${label}-sleeps`);
      mkdirSync(metaDir, { recursive: true });
      const metaResult = spawnSync(
        "bash",
        [
          "-c",
          `
          set -euo pipefail
          BINARY_NAME=wegent-executor
          INSTALL_DIR="$TEST_INSTALL_DIR"
          WEGENT_INSTALL_LOCK_TIMEOUT_SECONDS=2
          print_info() { :; }
          print_success() { :; }
          print_warning() { :; }
          print_error() { printf '%s\\n' "$*" >&2; }
          sleep() {
            printf '%s\\n' "$1" >> "$TEST_SLEEP_LOG"
            command sleep 0.01
          }
          ${installFunctions}
          ${overrideCmd}
          ${setupCmd}
          acquire_install_lock
        `,
        ],
        {
          encoding: "utf8",
          timeout: 10000,
          env: {
            ...process.env,
            TEST_INSTALL_DIR: metaDir,
            TEST_SLEEP_LOG: metaSleepLog,
          },
        },
      );
      assert.notEqual(metaResult.status, 0, label);
      assert.match(metaResult.stderr, expectedErr, label);
      assert.equal(existsSync(metaSleepLog), false, `${label}: fatal lock error must not retry`);
      assert.equal(existsSync(join(metaDir, ".install.lock")), false, label);
      assert.equal(existsSync(join(metaDir, ".install.lock.reclaim")), false, label);
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
