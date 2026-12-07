import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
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
    "fetch_url",
    "fetch_optional_asset",
    "verify_archive_checksum",
    "install_owner_pid",
    "acquire_install_lock",
    "release_install_lock",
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
          if [[ "$1" == "$INSTALL_DIR/.dws.new."* && "$2" == "$INSTALL_DIR/dws" ]]; then
            kill -TERM $$
          fi
          command mv "$@"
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
    assert.equal(readFileSync(join(termDir, ".install-mode"), "utf8").trim(), "runtime-archive");
    assert.equal(existsSync(join(termDir, ".install.lock")), false);

    // Concurrent installers on the same INSTALL_DIR must serialize and never leave mixed components.
    const concurrentDir = join(workDir, "concurrent-bin");
    mkdirSync(concurrentDir, { recursive: true });
    const concurrentResult = spawnSync(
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
        (install_runtime_archive "$TEST_ARCHIVE_A") &
        pid_a=$!
        (install_runtime_archive "$TEST_ARCHIVE_B") &
        pid_b=$!
        wait "$pid_a"
        wait "$pid_b"
      `,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          TEST_INSTALL_DIR: concurrentDir,
          TEST_ARCHIVE_A: archivePath,
          TEST_ARCHIVE_B: rollbackArchive,
        },
      },
    );
    assert.equal(concurrentResult.status, 0, concurrentResult.stderr);
    const finalBin = readFileSync(join(concurrentDir, "wegent-executor"), "utf8");
    const finalDws = readFileSync(join(concurrentDir, "dws"), "utf8");
    const finalRuntime = readFileSync(
      join(concurrentDir, "connection-runtime", "connection-runtime.json"),
      "utf8",
    );
    const isConsistentA =
      finalBin.includes("2.0.39") &&
      finalDws.includes("1.0.58") &&
      finalRuntime === '{"schemaVersion":1}\n';
    const isConsistentB =
      finalBin.includes("2.0.40") &&
      finalDws.includes("1.0.59") &&
      finalRuntime === '{"schemaVersion":2}\n';
    assert.equal(
      isConsistentA || isConsistentB,
      true,
      `Concurrent installers left mixed components: bin=${finalBin} dws=${finalDws} runtime=${finalRuntime}`,
    );
    assert.equal(existsSync(join(concurrentDir, ".install.lock")), false);

    // An active lock held by another live process must block concurrent mutation until timeout.
    const lockContention = spawnSync(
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
        ${installFunctions}
        sleep 5 &
        holder_pid=$!
        trap 'kill "$holder_pid" 2>/dev/null || true' EXIT
        mkdir -p "$INSTALL_DIR/.install.lock"
        printf '%s\\n' "$holder_pid" > "$INSTALL_DIR/.install.lock/pid"
        printf '%s\\n' "external-holder" > "$INSTALL_DIR/.install.lock/owner"
        install_runtime_archive "$TEST_ARCHIVE_B"
      `,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          TEST_INSTALL_DIR: concurrentDir,
          TEST_ARCHIVE_B: rollbackArchive,
        },
      },
    );
    assert.notEqual(lockContention.status, 0);
    assert.match(lockContention.stderr, /installation is already in progress/);
    assert.equal(existsSync(join(concurrentDir, ".install.lock")), true);

    // A stale lock whose recorded PID is dead must be reclaimed atomically.
    const staleReclaim = spawnSync(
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
        true &
        dead_pid=$!
        wait "$dead_pid"
        printf '%s\\n' "$dead_pid" > "$INSTALL_DIR/.install.lock/pid"
        install_runtime_archive "$TEST_ARCHIVE_A"
      `,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          TEST_INSTALL_DIR: concurrentDir,
          TEST_ARCHIVE_A: archivePath,
        },
      },
    );
    assert.equal(staleReclaim.status, 0, staleReclaim.stderr);
    assert.match(readFileSync(join(concurrentDir, "wegent-executor"), "utf8"), /2\.0\.39/);
    assert.equal(existsSync(join(concurrentDir, ".install.lock")), false);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
