#!/bin/bash
# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0
#
# Wegent Executor Installation Script
# This script downloads and installs the wegent-executor binary for macOS and Linux.
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/wecode-ai/Wegent/main/executor/scripts/local_executor_install.sh | bash
#
# Or with a specific version:
#   curl -fsSL https://github.com/wecode-ai/Wegent/releases/download/v1.0.0/local_executor_install.sh | bash -s -- --version v1.0.0

set -euo pipefail

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# Configuration
GITHUB_REPO="wecode-ai/Wegent"
EXECUTOR_HOME_DIR="${WEGENT_EXECUTOR_HOME:-${HOME}/.wegent-executor}"
INSTALL_DIR="${EXECUTOR_HOME_DIR}/bin"
BINARY_NAME="wegent-executor"
VERSION=""
DOWNLOAD_URL=""
FALLBACK_DOWNLOAD_URL=""
CHECKSUM_URL=""
INSTALL_ASSET_KIND="binary"

# Claude Code minimum version requirement
# Claude Code defer requires 2.1.89+.
MIN_CLAUDE_CODE_VERSION="2.1.89"
MIN_CODEX_CLI_VERSION="0.171.0"
MIN_NODE_VERSION="18"
CODEX_CLI_PACKAGE="@openai/codex@0.171.0"

# Feature flags
# Claude Code is bundled for Linux and Windows, but not for macOS
# macOS uses system-installed Claude Code via npm
bundle_claude_code() {
    [[ "$OS" == "linux" ]]
}

# Browser plugin configuration
BROWSER_PLUGIN_PACKAGE="@wegent/cdp-relay-server@0.1.17"

# Print colored message
print_info() {
    echo -e "${BLUE}[INFO]${NC} $1"
}

print_success() {
    echo -e "${GREEN}[SUCCESS]${NC} $1"
}

print_warning() {
    echo -e "${YELLOW}[WARNING]${NC} $1"
}

print_error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

# Compare semantic versions
# Returns 0 if version1 >= version2, 1 otherwise
version_compare() {
    local version1="$1"
    local version2="$2"

    # Remove 'v' prefix if present
    version1="${version1#v}"
    version2="${version2#v}"

    # Split versions into arrays
    IFS='.' read -ra v1_parts <<< "$version1"
    IFS='.' read -ra v2_parts <<< "$version2"

    # Compare each part
    for i in 0 1 2; do
        local v1_part="${v1_parts[$i]:-0}"
        local v2_part="${v2_parts[$i]:-0}"

        # Extract numeric part only (handles versions like "2.1.27-beta")
        v1_part="${v1_part%%[^0-9]*}"
        v2_part="${v2_part%%[^0-9]*}"

        if (( v1_part > v2_part )); then
            return 0
        elif (( v1_part < v2_part )); then
            return 1
        fi
    done

    return 0  # Versions are equal
}

# Check if Node.js is installed
check_nodejs() {
    print_info "Checking Node.js installation..."

    if ! command -v node &> /dev/null; then
        print_error "Node.js is not installed."
        print_error "Claude Code requires Node.js ${MIN_NODE_VERSION}+ to run."
        echo ""
        print_info "Please install Node.js first:"
        echo "  - Visit: https://nodejs.org/"
        if [[ "$OS" == "macos" ]]; then
            echo "  - Or use Homebrew: brew install node"
        elif [[ "$OS" == "linux" ]]; then
            echo "  - Or use your package manager: apt install nodejs / dnf install nodejs"
        fi
        echo "  - Or use nvm: nvm install ${MIN_NODE_VERSION}"
        echo ""
        exit 1
    fi

    local node_version
    node_version="$(node --version 2>/dev/null)"
    # Remove 'v' prefix
    local node_version_num="${node_version#v}"
    local node_major="${node_version_num%%.*}"

    if (( node_major < MIN_NODE_VERSION )); then
        print_error "Node.js version ${node_version} is too old."
        print_error "Claude Code requires Node.js ${MIN_NODE_VERSION}+ to run."
        echo ""
        print_info "Please upgrade Node.js:"
        echo "  - Visit: https://nodejs.org/"
        if [[ "$OS" == "macos" ]]; then
            echo "  - Or use Homebrew: brew upgrade node"
        elif [[ "$OS" == "linux" ]]; then
            echo "  - Or use your package manager to upgrade nodejs"
        fi
        echo "  - Or use nvm: nvm install ${MIN_NODE_VERSION}"
        echo ""
        exit 1
    fi

    print_success "Node.js found: ${node_version}"
}

# Check if npm is available
check_npm() {
    if ! command -v npm &> /dev/null; then
        print_error "npm is not installed."
        print_error "npm is required to install CLI dependencies."
        echo ""
        print_info "npm usually comes with Node.js. Please reinstall Node.js."
        echo ""
        exit 1
    fi
}

install_codex_cli() {
    print_info "Checking Codex CLI installation..."
    check_nodejs
    check_npm

    local codex_installed=false
    local current_version=""

    if command -v codex &> /dev/null; then
        codex_installed=true
        current_version="$(codex --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)" || true
    fi

    if [[ "$codex_installed" == "true" ]] \
        && [[ -n "$current_version" ]] \
        && version_compare "$current_version" "$MIN_CODEX_CLI_VERSION"; then
        print_success "Codex CLI found: v${current_version}"
        return
    fi

    if [[ "$codex_installed" == "true" ]]; then
        print_info "Upgrading Codex CLI to ${CODEX_CLI_PACKAGE}..."
    else
        print_info "Codex CLI not found, installing ${CODEX_CLI_PACKAGE}..."
    fi

    if ! npm install -g "$CODEX_CLI_PACKAGE"; then
        print_error "Failed to install Codex CLI via npm."
        echo ""
        print_info "You can try installing manually:"
        echo "  npm install -g ${CODEX_CLI_PACKAGE}"
        echo ""
        print_info "If you encounter permission issues, try:"
        echo "  sudo npm install -g ${CODEX_CLI_PACKAGE}"
        echo ""
        exit 1
    fi

    if ! command -v codex &> /dev/null; then
        print_error "Codex CLI installation failed - 'codex' command not found."
        exit 1
    fi

    current_version="$(codex --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)" || true
    if [[ -z "$current_version" ]] || ! version_compare "$current_version" "$MIN_CODEX_CLI_VERSION"; then
        print_error "Codex CLI version ${current_version:-unknown} is below required ${MIN_CODEX_CLI_VERSION}"
        exit 1
    fi

    print_success "Codex CLI installed: v${current_version}"
}

# Install or upgrade Claude Code
# Note: Claude Code is bundled for Linux/Windows, so skip check on those platforms
install_claude_code() {
    # Skip if Claude Code is bundled (Linux only, macOS uses system-installed)
    if bundle_claude_code; then
        print_info "Claude Code is bundled in the executor binary."
        print_info "Skipping system-wide Claude Code installation."
        return 0
    fi

    print_info "Checking Claude Code installation..."

    local claude_installed=false
    local current_version=""

    # Check if Claude Code is installed
    if command -v claude &> /dev/null; then
        claude_installed=true
        # Get current version - claude --version outputs something like "claude 2.1.27"
        current_version="$(claude --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)" || true
    fi

    if [[ "$claude_installed" == "false" ]]; then
        print_info "Claude Code not found, installing via npm..."
        check_npm

        if ! npm install -g @anthropic-ai/claude-code; then
            print_error "Failed to install Claude Code via npm."
            echo ""
            print_info "You can try installing manually:"
            echo "  npm install -g @anthropic-ai/claude-code"
            echo ""
            print_info "If you encounter permission issues, try:"
            echo "  sudo npm install -g @anthropic-ai/claude-code"
            echo ""
            exit 1
        fi

        # Verify installation
        if ! command -v claude &> /dev/null; then
            print_error "Claude Code installation failed - 'claude' command not found."
            exit 1
        fi

        current_version="$(claude --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)" || true
        if [[ -z "$current_version" ]] || ! version_compare "$current_version" "$MIN_CLAUDE_CODE_VERSION"; then
            print_error "Claude Code version ${current_version:-unknown} is below required ${MIN_CLAUDE_CODE_VERSION}"
            exit 1
        fi
        print_success "Claude Code installed: v${current_version}"

    elif [[ -n "$current_version" ]]; then
        # Check version compatibility
        if ! version_compare "$current_version" "$MIN_CLAUDE_CODE_VERSION"; then
            print_warning "Claude Code version ${current_version} is below minimum required version ${MIN_CLAUDE_CODE_VERSION}"
            print_info "Upgrading Claude Code..."
            check_npm

            if ! npm update -g @anthropic-ai/claude-code; then
                print_warning "npm update command failed, checking current version..."
                # Re-read and validate version even after failed update attempt
                current_version="$(claude --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)" || true
                if [[ -z "$current_version" ]]; then
                    print_error "Failed to upgrade Claude Code and cannot determine current version."
                    print_info "Please upgrade manually and re-run this installer:"
                    echo "  npm update -g @anthropic-ai/claude-code"
                    exit 1
                fi
                if ! version_compare "$current_version" "$MIN_CLAUDE_CODE_VERSION"; then
                    print_error "Failed to upgrade Claude Code. Current version ${current_version} is below required ${MIN_CLAUDE_CODE_VERSION}"
                    print_info "Please upgrade manually and re-run this installer:"
                    echo "  npm update -g @anthropic-ai/claude-code"
                    exit 1
                fi
                # Update succeeded despite npm reporting failure, or version was already sufficient
                print_warning "npm reported failure but Claude Code version ${current_version} meets requirements."
            fi

            # Re-read and validate version after successful update
            current_version="$(claude --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)" || true
            if [[ -z "$current_version" ]]; then
                print_error "Claude Code upgrade completed but version cannot be determined."
                print_info "Please verify installation manually: claude --version"
                exit 1
            fi
            if ! version_compare "$current_version" "$MIN_CLAUDE_CODE_VERSION"; then
                print_error "Claude Code version ${current_version} is still below required ${MIN_CLAUDE_CODE_VERSION}"
                print_info "Please upgrade manually and re-run this installer:"
                echo "  npm update -g @anthropic-ai/claude-code"
                exit 1
            fi
            print_success "Claude Code upgraded to: v${current_version}"
        else
            print_success "Claude Code found: v${current_version}"
        fi
    else
        # Version unknown branch - attempt to re-parse and validate
        print_warning "Claude Code found but version could not be determined initially. Retrying..."
        current_version="$(claude --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)" || true
        if [[ -z "$current_version" ]]; then
            print_error "Claude Code is installed but version cannot be parsed."
            print_info "Please reinstall Claude Code:"
            echo "  npm uninstall -g @anthropic-ai/claude-code"
            echo "  npm install -g @anthropic-ai/claude-code"
            exit 1
        fi
        if ! version_compare "$current_version" "$MIN_CLAUDE_CODE_VERSION"; then
            print_error "Claude Code version ${current_version} is below required ${MIN_CLAUDE_CODE_VERSION}"
            print_info "Please upgrade Claude Code:"
            echo "  npm update -g @anthropic-ai/claude-code"
            exit 1
        fi
        print_success "Claude Code found: v${current_version}"
    fi
}

# Install browser plugin
install_browser_plugin() {
    print_info "Installing browser plugin (${BROWSER_PLUGIN_PACKAGE})..."
    echo ""

    # Step 1: Ensure directories exist
    print_info "Creating directories..."
    mkdir -p "${EXECUTOR_HOME_DIR}"
    mkdir -p "${INSTALL_DIR}"

    # Step 2: Install package using npm (use official registry)
    print_info "Installing npm package..."
    if ! npm install "${BROWSER_PLUGIN_PACKAGE}" --prefix "${EXECUTOR_HOME_DIR}" --registry https://registry.npmjs.org; then
        print_error "Failed to install ${BROWSER_PLUGIN_PACKAGE}"
        return 1
    fi

    # Step 3: Create symbolic links
    print_info "Creating symbolic links..."
    local node_modules_base="../node_modules/@wegent/cdp-relay-server/dist"

    # Remove existing links if they exist
    rm -f "${INSTALL_DIR}/browser-tool" 2>/dev/null || true
    rm -f "${INSTALL_DIR}/cdp-relay-server" 2>/dev/null || true
    rm -f "${INSTALL_DIR}/browser-mcp-server" 2>/dev/null || true

    # Create new symlinks
    ln -s "${node_modules_base}/tool-cli.js" "${INSTALL_DIR}/browser-tool"
    print_info "   Created: browser-tool -> tool-cli.js"

    ln -s "${node_modules_base}/cli.js" "${INSTALL_DIR}/cdp-relay-server"
    print_info "   Created: cdp-relay-server -> cli.js"

    ln -s "${node_modules_base}/mcp-server.js" "${INSTALL_DIR}/browser-mcp-server"
    print_info "   Created: browser-mcp-server -> mcp-server.js"

    # Step 4: Make files executable
    local tool_cli_path="${EXECUTOR_HOME_DIR}/node_modules/@wegent/cdp-relay-server/dist/tool-cli.js"
    local cli_path="${EXECUTOR_HOME_DIR}/node_modules/@wegent/cdp-relay-server/dist/cli.js"
    local mcp_server_path="${EXECUTOR_HOME_DIR}/node_modules/@wegent/cdp-relay-server/dist/mcp-server.js"

    if [[ ! -f "$mcp_server_path" ]]; then
        print_error "browser-mcp-server is missing from ${BROWSER_PLUGIN_PACKAGE}"
        print_error "Publish/install a cdp-relay-server package that includes dist/mcp-server.js"
        return 1
    fi

    if [[ -f "$tool_cli_path" ]]; then
        chmod +x "$tool_cli_path"
    fi
    if [[ -f "$cli_path" ]]; then
        chmod +x "$cli_path"
    fi
    if [[ -f "$mcp_server_path" ]]; then
        chmod +x "$mcp_server_path"
    fi

    # Step 5: Start/restart cdp-relay-server
    print_info "Starting cdp-relay-server..."
    local cdp_relay_server_path="${INSTALL_DIR}/cdp-relay-server"

    if ! node "${cdp_relay_server_path}" --restart 2>/dev/null; then
        print_warning "cdp-relay-server may not have started correctly."
        print_warning "You can manually run: cdp-relay-server --restart"
    fi

    # Step 6: Warm up the controlled Chrome profile used by the embedded browser.
    print_info "Checking CDP-backed browser session..."
    local browser_tool_path="${INSTALL_DIR}/browser-tool"

    if [[ -f "${EXECUTOR_HOME_DIR}/node_modules/@wegent/cdp-relay-server/dist/tool-cli.js" ]]; then
        if node "${browser_tool_path}" '{"action":"status","ensure":true,"url":"about:blank"}' >/dev/null 2>&1; then
            print_success "CDP-backed browser session is ready"
        else
            print_warning "CDP-backed browser session was installed but did not become ready yet."
            print_warning "It will be started automatically when Wework opens the Browser tab."
        fi
    else
        print_warning "browser-tool not found; browser sessions will be unavailable until installation is repaired."
    fi

    print_success "Browser plugin installed successfully!"
}

# Ask user if they want to install browser plugin
prompt_browser_plugin_install() {
    echo ""
    echo "======================================"
    echo -e "${BLUE}Browser Plugin Installation${NC}"
    echo "======================================"
    echo ""
    echo "The browser plugin enables AI agents to interact with web browsers."
    echo "It includes a Chrome extension and a CDP relay server for browser automation."
    echo ""

    # Check if running in non-interactive mode
    if [[ ! -t 0 ]]; then
        print_info "Non-interactive mode detected. Skipping browser plugin installation."
        print_info "To install the browser plugin later, run:"
        echo ""
        echo "  npm install ${BROWSER_PLUGIN_PACKAGE} --prefix ${EXECUTOR_HOME_DIR} --registry https://registry.npmjs.org"
        echo ""
        return
    fi

    read -p "Would you like to install the browser plugin? [y/N] " -n 1 -r
    echo ""

    if [[ $REPLY =~ ^[Yy]$ ]]; then
        install_browser_plugin
    else
        print_info "Skipping browser plugin installation."
        print_info "To install it later, run:"
        echo ""
        echo "  npm install ${BROWSER_PLUGIN_PACKAGE} --prefix ${EXECUTOR_HOME_DIR} --registry https://registry.npmjs.org"
        echo ""
    fi
}

# Detect OS and architecture
detect_platform() {
    local os
    local arch

    os="$(uname -s)"
    arch="$(uname -m)"

    case "$os" in
        Darwin)
            OS="macos"
            ;;
        Linux)
            OS="linux"
            ;;
        MINGW*|MSYS*|CYGWIN*)
            print_error "This script does not support Windows directly."
            print_info "Please use PowerShell to install on Windows:"
            echo ""
            echo "  irm https://raw.githubusercontent.com/${GITHUB_REPO}/main/executor/scripts/local_executor_install.ps1 | iex"
            echo ""
            print_info "Or with a specific version:"
            echo '  $env:WEGENT_VERSION="v1.0.0"; irm https://raw.githubusercontent.com/wecode-ai/Wegent/main/executor/scripts/local_executor_install.ps1 | iex'
            echo ""
            exit 1
            ;;
        *)
            print_error "Unsupported operating system: $os"
            exit 1
            ;;
    esac

    case "$arch" in
        x86_64)
            ARCH="amd64"
            ;;
        arm64|aarch64)
            ARCH="arm64"
            ;;
        *)
            print_error "Unsupported architecture: $arch"
            exit 1
            ;;
    esac

    PLATFORM="${OS}-${ARCH}"
    print_info "Detected platform: ${PLATFORM}"
}

# Parse command line arguments
parse_args() {
    while [[ $# -gt 0 ]]; do
        case $1 in
            --version|-v)
                VERSION="$2"
                shift 2
                ;;
            --help|-h)
                echo "Wegent Executor Installation Script"
                echo ""
                echo "Usage:"
                echo "  curl -fsSL <url>/install.sh | bash"
                echo "  curl -fsSL <url>/install.sh | bash -s -- --version v1.0.0"
                echo ""
                echo "Options:"
                echo "  --version, -v    Specify version to install (e.g., v1.0.0)"
                echo "  --help, -h       Show this help message"
                exit 0
                ;;
            *)
                print_error "Unknown option: $1"
                exit 1
                ;;
        esac
    done
}

register_installer_temp_path() {
    local path="$1"
    if [[ -n "$path" ]]; then
        INSTALLER_TEMP_PATHS="${INSTALLER_TEMP_PATHS:-}${INSTALLER_TEMP_PATHS:+$'\n'}${path}"
    fi
}

cleanup_installer_temp_paths() {
    local path=""
    if [[ -z "${INSTALLER_TEMP_PATHS:-}" ]]; then
        return 0
    fi
    while IFS= read -r path; do
        if [[ -n "$path" ]]; then
            rm -rf "$path" 2>/dev/null || true
        fi
    done <<< "$INSTALLER_TEMP_PATHS"
    INSTALLER_TEMP_PATHS=""
}

fetch_url() {
    local url="$1" output="$2"
    if command -v curl &> /dev/null; then
        curl -fsSL -o "$output" "$url"
    elif command -v wget &> /dev/null; then
        wget -q -O "$output" "$url"
    else
        print_error "Neither curl nor wget found. Please install one of them." >&2
        return 1
    fi
}

# Fetch an optional release asset, returning:
#   0  - download succeeded
#   44 - asset confirmed absent (HTTP 404)
#   1  - transient, transport, or non-404 HTTP error
fetch_optional_asset() {
    local url="$1" output="$2" http_code="" status=0 err_file="" last_http_line=""
    if command -v curl &> /dev/null; then
        http_code="$(curl -sSL -w '%{http_code}' -o "$output" "$url")" || status=$?
        if [[ "$status" -eq 0 ]]; then
            case "$http_code" in
                2??)
                    return 0
                    ;;
                000)
                    if [[ "$url" == file://* ]]; then
                        return 0
                    fi
                    rm -f "$output"
                    return 1
                    ;;
                404)
                    rm -f "$output"
                    return 44
                    ;;
                *)
                    rm -f "$output"
                    return 1
                    ;;
            esac
        fi
        rm -f "$output"
        if [[ "$http_code" == "404" ]]; then
            return 44
        fi
        return 1
    elif command -v wget &> /dev/null; then
        err_file="$(mktemp)" || return 1
        register_installer_temp_path "$err_file"
        if wget -q -S -O "$output" "$url" 2>"$err_file"; then
            rm -f "$err_file"
            return 0
        fi
        last_http_line="$(grep -E '^[[:space:]]*HTTP/[0-9.]+' "$err_file" | tail -n 1 || true)"
        rm -f "$err_file" "$output"
        if [[ "$last_http_line" =~ HTTP/[0-9.]+[[:space:]]+404([[:space:]]|$) ]]; then
            return 44
        fi
        return 1
    else
        print_error "Neither curl nor wget found. Please install one of them." >&2
        return 1
    fi
}

resolve_latest_platform_version() {
    local page=1 releases resolved status
    local runtime_archive="${BINARY_NAME}-runtime-${PLATFORM}.tar.gz"
    local binary_asset="${BINARY_NAME}-${PLATFORM}"
    while true; do
        releases="$(fetch_url "https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=100&page=${page}" -)" || return 1
        if resolved="$(printf '%s' "$releases" | node -e '
            const releases = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
            if (!Array.isArray(releases)) throw new Error("Invalid GitHub releases response")
            const [binaryAsset, runtimeArchive] = process.argv.slice(1)
            const checksumAsset = `${runtimeArchive}.sha256`
            const release = releases.find(item => !item.draft && !item.prerelease && /^v\d+\.\d+\.\d+$/.test(item.tag_name))
            if (release) {
                const names = new Set((release.assets ?? []).map(asset => asset?.name).filter(Boolean))
                if (names.has(runtimeArchive)) {
                    if (!names.has(checksumAsset)) {
                        throw new Error(`Platform release ${release.tag_name} is missing required checksum ${checksumAsset} for ${runtimeArchive}`)
                    }
                    process.stdout.write(`${release.tag_name}\t${runtimeArchive}\t${checksumAsset}`)
                } else if (names.has(binaryAsset)) {
                    process.stdout.write(`${release.tag_name}\t${binaryAsset}\t`)
                } else {
                    throw new Error(`Platform release ${release.tag_name} has no ${binaryAsset} (or ${runtimeArchive})`)
                }
            } else if (releases.length < 100) process.exit(3)
        ' "$binary_asset" "$runtime_archive")"; then
            if [[ -n "$resolved" ]]; then
                printf '%s' "$resolved"
                return 0
            fi
        else
            status=$?
            if [[ "$status" -eq 3 ]]; then
                print_error "No stable Wegent platform release was found." >&2
            fi
            return 1
        fi
        page=$((page + 1))
    done
}

# Get download URL
get_download_url() {
    local base_url="https://github.com/${GITHUB_REPO}/releases"
    local runtime_archive="${BINARY_NAME}-runtime-${PLATFORM}.tar.gz"
    local binary_asset="${BINARY_NAME}-${PLATFORM}"
    local resolved="" resolved_asset="" resolved_checksum=""

    FALLBACK_DOWNLOAD_URL=""
    CHECKSUM_URL=""
    INSTALL_ASSET_KIND="binary"

    if [[ -z "$VERSION" ]]; then
        resolved="$(resolve_latest_platform_version)" || return 1
        IFS=$'\t' read -r VERSION resolved_asset resolved_checksum <<< "$resolved"
        if [[ -z "$resolved_asset" ]]; then
            resolved_asset="$binary_asset"
        fi
        DOWNLOAD_URL="${base_url}/download/${VERSION}/${resolved_asset}"
        if [[ "$resolved_asset" == "$runtime_archive" ]]; then
            if [[ -z "$resolved_checksum" ]]; then
                print_error "Runtime bundle ${resolved_asset} for ${VERSION} is missing required SHA-256 checksum metadata"
                return 1
            fi
            INSTALL_ASSET_KIND="runtime-archive"
            CHECKSUM_URL="${base_url}/download/${VERSION}/${resolved_checksum}"
        fi
    else
        INSTALL_ASSET_KIND="runtime-archive-or-binary"
        DOWNLOAD_URL="${base_url}/download/${VERSION}/${runtime_archive}"
        CHECKSUM_URL="${DOWNLOAD_URL}.sha256"
        FALLBACK_DOWNLOAD_URL="${base_url}/download/${VERSION}/${binary_asset}"
    fi

    print_info "Download URL: ${DOWNLOAD_URL}"
}

# Create installation directory
create_install_dir() {
    if [[ ! -d "$INSTALL_DIR" ]]; then
        print_info "Creating installation directory: ${INSTALL_DIR}"
        mkdir -p "$INSTALL_DIR"
    fi
}

verify_archive_checksum() {
    local archive_path="$1"
    local checksum_url="$2"
    local tmp_checksum expected actual

    if [[ -z "$checksum_url" ]]; then
        print_error "Missing SHA-256 checksum URL for ${archive_path}"
        return 1
    fi

    tmp_checksum="$(mktemp)" || {
        print_error "Failed to create temporary checksum file"
        return 1
    }
    register_installer_temp_path "$tmp_checksum"
    if ! fetch_url "$checksum_url" "$tmp_checksum"; then
        rm -f "$tmp_checksum"
        print_error "Failed to download checksum from ${checksum_url}"
        return 1
    fi

    expected="$(awk 'NR==1 { print $1 }' "$tmp_checksum")"
    rm -f "$tmp_checksum"
    if [[ ! "$expected" =~ ^[0-9a-fA-F]{64}$ ]]; then
        print_error "Invalid SHA-256 checksum format from ${checksum_url}"
        return 1
    fi

    if command -v sha256sum &> /dev/null; then
        actual="$(sha256sum "$archive_path" | awk '{ print $1 }')" || return 1
    elif command -v shasum &> /dev/null; then
        actual="$(shasum -a 256 "$archive_path" | awk '{ print $1 }')" || return 1
    elif command -v openssl &> /dev/null; then
        actual="$(openssl dgst -sha256 "$archive_path" | awk '{ print $NF }')" || return 1
    else
        print_error "Cannot verify SHA-256 checksum: none of sha256sum, shasum, or openssl is installed."
        return 1
    fi

    actual="$(printf '%s' "$actual" | tr '[:upper:]' '[:lower:]')"
    expected="$(printf '%s' "$expected" | tr '[:upper:]' '[:lower:]')"
    if [[ ! "$actual" =~ ^[0-9a-f]{64}$ ]]; then
        print_error "Failed to compute SHA-256 checksum for ${archive_path}"
        return 1
    fi
    if [[ "$actual" != "$expected" ]]; then
        print_error "SHA-256 mismatch for ${archive_path}: expected ${expected}, got ${actual}"
        return 1
    fi
    print_success "Verified SHA-256 checksum"
}

resolve_install_owner_pid() {
    if [[ -n "${BASHPID:-}" ]]; then
        INSTALL_OWNER_PID="$BASHPID"
    else
        # Bash 3.2 lacks BASHPID; exec replaces the command-substitution child so
        # $PPID is the caller's live PID (including inside subshells).
        INSTALL_OWNER_PID="$(exec sh -c 'printf %s "$PPID"')"
    fi
}

write_install_lock_metadata() {
    local lock_dir="$1"
    local owner_pid="$2"
    local owner_token="$3"
    local pid_tmp="${lock_dir}/.pid.${owner_token}"
    local owner_tmp="${lock_dir}/.owner.${owner_token}"

    if printf '%s\n' "$owner_pid" > "$pid_tmp" 2>/dev/null \
        && mv -f "$pid_tmp" "${lock_dir}/pid" 2>/dev/null \
        && printf '%s\n' "$owner_token" > "$owner_tmp" 2>/dev/null \
        && mv -f "$owner_tmp" "${lock_dir}/owner" 2>/dev/null; then
        return 0
    fi
    rm -f "$pid_tmp" "$owner_tmp" 2>/dev/null || true
    return 1
}

read_install_lock_pid() {
    local lock_dir="$1"
    local pid_value=""

    if [[ -f "${lock_dir}/pid" ]]; then
        pid_value="$(tr -d '[:space:]' < "${lock_dir}/pid" 2>/dev/null || true)"
        if [[ "$pid_value" =~ ^[0-9]+$ ]]; then
            printf '%s' "$pid_value"
            return 0
        fi
    fi
    return 1
}

release_owned_lock_dir() {
    local lock_dir="$1"
    local expected_owner="$2"
    local lock_owner=""

    if [[ -n "$expected_owner" && -d "$lock_dir" && -f "${lock_dir}/owner" ]]; then
        lock_owner="$(tr -d '[:space:]' < "${lock_dir}/owner" 2>/dev/null || true)"
        if [[ "$lock_owner" == "$expected_owner" ]]; then
            rm -rf "$lock_dir"
        fi
    fi
}

# Acquire an exclusive non-blocking OS kernel flock(2) on FD 9.
# Returns:
#   0 - kernel lock acquired (held until FD 9 is closed or process exits)
#   1 - lock is currently held by another process (EWOULDBLOCK/EAGAIN)
#   2 - kernel lock primitive unavailable or failed unexpectedly
try_acquire_kernel_install_flock() {
    local status=0

    if command -v flock >/dev/null 2>&1; then
        flock -n 9 2>/dev/null || status=$?
        if [[ "$status" -eq 0 ]]; then
            return 0
        fi
        if [[ "$status" -eq 1 ]]; then
            return 1
        fi
        return 2
    elif command -v perl >/dev/null 2>&1; then
        perl -MErrno -MFcntl=:flock -e '
            open(my $fh, ">&=", 9) or exit 2;
            if (flock($fh, LOCK_EX | LOCK_NB)) { exit 0; }
            if ($!{EAGAIN} || $!{EWOULDBLOCK}) { exit 1; }
            exit 2;
        ' 2>/dev/null || status=$?
        return "$status"
    elif command -v python3 >/dev/null 2>&1; then
        python3 -c '
import errno, fcntl, sys
try:
    fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
except OSError as exc:
    if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
        sys.exit(1)
    sys.exit(2)
' 2>/dev/null || status=$?
        return "$status"
    fi
    return 2
}

# Clear a stale legacy lock directory while already holding the atomic kernel flock.
# Returns 0 if the directory is absent or safely removed, 1 if live/grace-pending/failed.
clear_stale_install_lock_dir() {
    local target_dir="$1"
    local stale_prefix="$2"
    local owner_token="$3"
    local counter_kind="$4"
    local missing_pid_grace="$5"
    local pid="" stale_dir="" checks=0 should_clear=false

    if [[ ! -e "$target_dir" ]]; then
        if [[ "$counter_kind" == "reclaim" ]]; then
            INSTALL_RECLAIM_MISSING_PID_CHECKS=0
        else
            INSTALL_LOCK_MISSING_PID_CHECKS=0
        fi
        return 0
    fi

    if pid="$(read_install_lock_pid "$target_dir")"; then
        if [[ "$counter_kind" == "reclaim" ]]; then
            INSTALL_RECLAIM_MISSING_PID_CHECKS=0
        else
            INSTALL_LOCK_MISSING_PID_CHECKS=0
        fi
        if kill -0 "$pid" 2>/dev/null; then
            return 1
        fi
        should_clear=true
    elif [[ -d "$target_dir" ]]; then
        if [[ "$counter_kind" == "reclaim" ]]; then
            INSTALL_RECLAIM_MISSING_PID_CHECKS=$((INSTALL_RECLAIM_MISSING_PID_CHECKS + 1))
            checks="$INSTALL_RECLAIM_MISSING_PID_CHECKS"
        else
            INSTALL_LOCK_MISSING_PID_CHECKS=$((INSTALL_LOCK_MISSING_PID_CHECKS + 1))
            checks="$INSTALL_LOCK_MISSING_PID_CHECKS"
        fi
        if (( checks >= missing_pid_grace )); then
            sleep 0.05 9>&- 2>/dev/null || true
            if pid="$(read_install_lock_pid "$target_dir")"; then
                if [[ "$counter_kind" == "reclaim" ]]; then
                    INSTALL_RECLAIM_MISSING_PID_CHECKS=0
                else
                    INSTALL_LOCK_MISSING_PID_CHECKS=0
                fi
                if kill -0 "$pid" 2>/dev/null; then
                    return 1
                fi
                should_clear=true
            elif [[ -d "$target_dir" ]]; then
                should_clear=true
            fi
        fi
    fi

    if [[ "$should_clear" != true ]]; then
        return 1
    fi

    stale_dir="${stale_prefix}.${owner_token}"
    if ! mv "$target_dir" "$stale_dir" 2>/dev/null; then
        return 1
    fi
    rm -rf "$stale_dir"
    if [[ "$counter_kind" == "reclaim" ]]; then
        INSTALL_RECLAIM_MISSING_PID_CHECKS=0
    else
        INSTALL_LOCK_MISSING_PID_CHECKS=0
    fi
    return 0
}

acquire_install_lock() {
    local flock_file="${INSTALL_DIR}/.install.flock"
    local lock_dir="${INSTALL_DIR}/.install.lock"
    local reclaim_dir="${INSTALL_DIR}/.install.lock.reclaim"
    local timeout_seconds="${WEGENT_INSTALL_LOCK_TIMEOUT_SECONDS:-30}"
    local missing_pid_grace="${WEGENT_INSTALL_LOCK_MISSING_PID_GRACE_POLLS:-3}"
    local attempts=0 max_attempts=0 owner_pid="" owner_token="" flock_status=0

    resolve_install_owner_pid
    owner_pid="$INSTALL_OWNER_PID"
    owner_token="${owner_pid}.${RANDOM}.${RANDOM}"
    INSTALL_LOCK_OWNER=""
    INSTALL_LOCK_FD_OPEN=false
    INSTALL_LOCK_MISSING_PID_CHECKS=0
    INSTALL_RECLAIM_MISSING_PID_CHECKS=0

    if [[ ! "$timeout_seconds" =~ ^[0-9]+$ ]]; then
        timeout_seconds=30
    fi
    if [[ ! "$missing_pid_grace" =~ ^[0-9]+$ ]] || (( missing_pid_grace < 1 )); then
        missing_pid_grace=3
    fi
    max_attempts=$((timeout_seconds * 5))
    if (( max_attempts < 1 )); then
        max_attempts=1
    fi

    while true; do
        if ! exec 9>>"$flock_file"; then
            print_error "Failed to open installation lock file ${flock_file}"
            return 1
        fi

        flock_status=0
        try_acquire_kernel_install_flock || flock_status=$?
        if [[ "$flock_status" -eq 2 ]]; then
            exec 9>&-
            print_error "Failed to acquire atomic installation lock in ${INSTALL_DIR} (requires flock, perl, or python3)"
            return 1
        fi

        if [[ "$flock_status" -eq 0 ]]; then
            if clear_stale_install_lock_dir "$reclaim_dir" "${INSTALL_DIR}/.install.lock.reclaim.stale" "$owner_token" "reclaim" "$missing_pid_grace" \
                && clear_stale_install_lock_dir "$lock_dir" "${INSTALL_DIR}/.install.lock.stale" "$owner_token" "lock" "$missing_pid_grace"; then
                if mkdir "$lock_dir" 2>/dev/null; then
                    if write_install_lock_metadata "$lock_dir" "$owner_pid" "$owner_token"; then
                        INSTALL_LOCK_OWNER="$owner_token"
                        INSTALL_LOCK_FD_OPEN=true
                        return 0
                    fi
                    rm -rf "$lock_dir"
                    exec 9>&-
                    print_error "Failed to record installation lock owner in ${lock_dir}"
                    return 1
                fi
            fi
        fi

        exec 9>&-
        attempts=$((attempts + 1))
        if (( attempts >= max_attempts )); then
            print_error "Another ${BINARY_NAME} installation is already in progress in ${INSTALL_DIR} (lock: ${lock_dir})"
            return 1
        fi
        sleep 0.2 2>/dev/null || sleep 1
    done
}

release_install_lock() {
    local lock_dir="${INSTALL_DIR}/.install.lock"

    release_owned_lock_dir "$lock_dir" "${INSTALL_LOCK_OWNER:-}"
    INSTALL_LOCK_OWNER=""
    if [[ "${INSTALL_LOCK_FD_OPEN:-false}" == true ]]; then
        exec 9>&-
        INSTALL_LOCK_FD_OPEN=false
    fi
}

restore_install_entry() {
    local target="$1"
    local backup="$2"
    local swap_started="$3"

    if [[ "$swap_started" == true ]]; then
        rm -rf "$target"
        if [[ -n "$backup" && -e "$backup" ]]; then
            mv "$backup" "$target" || true
        fi
    elif [[ -n "$backup" && -e "$backup" && ! -e "$target" ]]; then
        mv "$backup" "$target" || true
    fi
}

install_runtime_archive() {
    local archive_path="$1"
    local stage_dir="" staged_bin="" staged_dws="" staged_runtime="" staged_mode="" staged_installing_mode="" staged_release=""
    local old_bin="" old_dws="" old_runtime="" old_mode="" old_release=""
    local swap_started_runtime=false swap_started_bin=false swap_started_dws=false swap_started_release=false swap_started_mode=false

    cleanup_runtime_staging() {
        local entry=""
        for entry in "$staged_bin" "$staged_dws" "$staged_runtime" "$staged_mode" "$staged_installing_mode" "$staged_release" "$stage_dir"; do
            if [[ -n "$entry" ]]; then
                rm -rf "$entry"
            fi
        done
    }

    rollback_runtime_swap() {
        restore_install_entry "${INSTALL_DIR}/release.json" "$old_release" "$swap_started_release"
        restore_install_entry "${INSTALL_DIR}/dws" "$old_dws" "$swap_started_dws"
        restore_install_entry "${INSTALL_DIR}/${BINARY_NAME}" "$old_bin" "$swap_started_bin"
        restore_install_entry "${INSTALL_DIR}/connection-runtime" "$old_runtime" "$swap_started_runtime"
        restore_install_entry "${INSTALL_DIR}/.install-mode" "$old_mode" "$swap_started_mode"
        cleanup_runtime_staging
    }

    acquire_install_lock || return 1

    trap 'trap - INT TERM HUP; rollback_runtime_swap; release_install_lock; cleanup_installer_temp_paths; exit 130' INT
    trap 'trap - INT TERM HUP; rollback_runtime_swap; release_install_lock; cleanup_installer_temp_paths; exit 143' TERM HUP

    stage_dir="$(mktemp -d)" || {
        trap - INT TERM HUP
        release_install_lock
        print_error "Failed to create temporary extraction directory"
        return 1
    }
    register_installer_temp_path "$stage_dir"
    if ! tar -xzf "$archive_path" -C "$stage_dir"; then
        trap - INT TERM HUP
        rm -rf "$stage_dir"
        release_install_lock
        print_error "Failed to extract runtime bundle ${archive_path}"
        return 1
    fi

    if [[ ! -f "${stage_dir}/${BINARY_NAME}" ]] \
        || [[ ! -s "${stage_dir}/connection-runtime/connection-runtime.json" ]] \
        || [[ ! -f "${stage_dir}/dws" ]]; then
        trap - INT TERM HUP
        rm -rf "$stage_dir"
        release_install_lock
        print_error "Runtime bundle is incomplete (expected ${BINARY_NAME}, dws, and connection-runtime/connection-runtime.json)"
        return 1
    fi

    local tx_id="${INSTALL_OWNER_PID}.${RANDOM}"
    staged_bin="${INSTALL_DIR}/.${BINARY_NAME}.new.${tx_id}"
    staged_dws="${INSTALL_DIR}/.dws.new.${tx_id}"
    staged_runtime="${INSTALL_DIR}/.connection-runtime.new.${tx_id}"
    staged_mode="${INSTALL_DIR}/.install-mode.new.${tx_id}"
    staged_installing_mode="${INSTALL_DIR}/.install-mode.installing.${tx_id}"
    staged_release="${INSTALL_DIR}/.release.json.new.${tx_id}"
    old_bin="${INSTALL_DIR}/.${BINARY_NAME}.old.${tx_id}"
    old_dws="${INSTALL_DIR}/.dws.old.${tx_id}"
    old_runtime="${INSTALL_DIR}/.connection-runtime.old.${tx_id}"
    old_mode="${INSTALL_DIR}/.install-mode.old.${tx_id}"
    old_release="${INSTALL_DIR}/.release.json.old.${tx_id}"

    rm -rf "$staged_bin" "$staged_dws" "$staged_runtime" "$staged_mode" "$staged_installing_mode" "$staged_release" \
        "$old_bin" "$old_dws" "$old_runtime" "$old_mode" "$old_release"

    if ! cp "${stage_dir}/${BINARY_NAME}" "$staged_bin" \
        || ! chmod 755 "$staged_bin" \
        || ! cp "${stage_dir}/dws" "$staged_dws" \
        || ! chmod 755 "$staged_dws" \
        || ! mv "${stage_dir}/connection-runtime" "$staged_runtime" \
        || ! printf '%s\n' "installing" > "$staged_installing_mode" \
        || ! printf '%s\n' "runtime-archive" > "$staged_mode"; then
        trap - INT TERM HUP
        cleanup_runtime_staging
        release_install_lock
        print_error "Failed to stage runtime bundle files in ${INSTALL_DIR}"
        return 1
    fi

    if [[ -f "${stage_dir}/release.json" ]]; then
        if ! cp "${stage_dir}/release.json" "$staged_release"; then
            trap - INT TERM HUP
            cleanup_runtime_staging
            release_install_lock
            print_error "Failed to stage release.json in ${INSTALL_DIR}"
            return 1
        fi
    fi

    # Write-ahead transaction marker: if SIGKILL interrupts mid-swap, startup
    # sees .install-mode=installing and repairs the directory on next launch.
    if [[ -e "${INSTALL_DIR}/.install-mode" ]]; then
        if ! mv "${INSTALL_DIR}/.install-mode" "$old_mode"; then
            trap - INT TERM HUP
            rollback_runtime_swap
            release_install_lock
            print_error "Failed to back up install mode marker in ${INSTALL_DIR}"
            return 1
        fi
    fi
    swap_started_mode=true
    if ! mv "$staged_installing_mode" "${INSTALL_DIR}/.install-mode"; then
        trap - INT TERM HUP
        rollback_runtime_swap
        release_install_lock
        print_error "Failed to write installing transaction marker in ${INSTALL_DIR}"
        return 1
    fi

    if [[ -e "${INSTALL_DIR}/connection-runtime" ]]; then
        if ! mv "${INSTALL_DIR}/connection-runtime" "$old_runtime"; then
            trap - INT TERM HUP
            rollback_runtime_swap
            release_install_lock
            print_error "Failed to back up existing connection-runtime in ${INSTALL_DIR}"
            return 1
        fi
    fi
    swap_started_runtime=true
    if ! mv "$staged_runtime" "${INSTALL_DIR}/connection-runtime"; then
        trap - INT TERM HUP
        rollback_runtime_swap
        release_install_lock
        print_error "Failed to install connection-runtime into ${INSTALL_DIR}"
        return 1
    fi

    if [[ -e "${INSTALL_DIR}/${BINARY_NAME}" ]]; then
        if ! mv "${INSTALL_DIR}/${BINARY_NAME}" "$old_bin"; then
            trap - INT TERM HUP
            rollback_runtime_swap
            release_install_lock
            print_error "Failed to back up existing ${BINARY_NAME} in ${INSTALL_DIR}"
            return 1
        fi
    fi
    swap_started_bin=true
    if ! mv "$staged_bin" "${INSTALL_DIR}/${BINARY_NAME}"; then
        trap - INT TERM HUP
        rollback_runtime_swap
        release_install_lock
        print_error "Failed to install ${BINARY_NAME} into ${INSTALL_DIR}"
        return 1
    fi

    if [[ -e "${INSTALL_DIR}/dws" ]]; then
        if ! mv "${INSTALL_DIR}/dws" "$old_dws"; then
            trap - INT TERM HUP
            rollback_runtime_swap
            release_install_lock
            print_error "Failed to back up existing dws in ${INSTALL_DIR}"
            return 1
        fi
    fi
    swap_started_dws=true
    if ! mv "$staged_dws" "${INSTALL_DIR}/dws"; then
        trap - INT TERM HUP
        rollback_runtime_swap
        release_install_lock
        print_error "Failed to install dws into ${INSTALL_DIR}"
        return 1
    fi

    if [[ -e "${INSTALL_DIR}/release.json" ]]; then
        if ! mv "${INSTALL_DIR}/release.json" "$old_release"; then
            trap - INT TERM HUP
            rollback_runtime_swap
            release_install_lock
            print_error "Failed to back up release.json in ${INSTALL_DIR}"
            return 1
        fi
    fi
    if [[ -f "$staged_release" ]]; then
        swap_started_release=true
        if ! mv "$staged_release" "${INSTALL_DIR}/release.json"; then
            trap - INT TERM HUP
            rollback_runtime_swap
            release_install_lock
            print_error "Failed to install release.json into ${INSTALL_DIR}"
            return 1
        fi
    fi

    if ! mv -f "$staged_mode" "${INSTALL_DIR}/.install-mode"; then
        trap - INT TERM HUP
        rollback_runtime_swap
        release_install_lock
        print_error "Failed to commit install mode marker in ${INSTALL_DIR}"
        return 1
    fi

    trap 'trap - INT TERM HUP; rm -rf "$old_bin" "$old_dws" "$old_runtime" "$old_mode" "$old_release" "$stage_dir"; release_install_lock; cleanup_installer_temp_paths; exit 143' INT TERM HUP
    rm -rf "$old_bin" "$old_dws" "$old_runtime" "$old_mode" "$old_release" "$stage_dir"
    release_install_lock
    trap - INT TERM HUP
    print_success "Installed ${BINARY_NAME}, dws, and connection-runtime to ${INSTALL_DIR}"
}

install_standalone_binary() {
    local binary_path="$1"
    local tx_id="" staged_bin="" staged_mode="" staged_installing_mode=""
    local old_bin="" old_dws="" old_runtime="" old_release="" old_mode=""
    local swap_started_bin=false swap_started_mode=false

    cleanup_standalone_staging() {
        local entry=""
        for entry in "$staged_bin" "$staged_mode" "$staged_installing_mode"; do
            if [[ -n "$entry" ]]; then
                rm -f "$entry"
            fi
        done
    }

    rollback_standalone_swap() {
        restore_install_entry "${INSTALL_DIR}/${BINARY_NAME}" "$old_bin" "$swap_started_bin"
        restore_install_entry "${INSTALL_DIR}/connection-runtime" "$old_runtime" false
        restore_install_entry "${INSTALL_DIR}/dws" "$old_dws" false
        restore_install_entry "${INSTALL_DIR}/release.json" "$old_release" false
        restore_install_entry "${INSTALL_DIR}/.install-mode" "$old_mode" "$swap_started_mode"
        cleanup_standalone_staging
    }

    acquire_install_lock || return 1

    trap 'trap - INT TERM HUP; rollback_standalone_swap; release_install_lock; cleanup_installer_temp_paths; exit 130' INT
    trap 'trap - INT TERM HUP; rollback_standalone_swap; release_install_lock; cleanup_installer_temp_paths; exit 143' TERM HUP

    tx_id="${INSTALL_OWNER_PID}.${RANDOM}"
    staged_bin="${INSTALL_DIR}/.${BINARY_NAME}.new.${tx_id}"
    staged_mode="${INSTALL_DIR}/.install-mode.new.${tx_id}"
    staged_installing_mode="${INSTALL_DIR}/.install-mode.installing.${tx_id}"
    old_bin="${INSTALL_DIR}/.${BINARY_NAME}.old.${tx_id}"
    old_dws="${INSTALL_DIR}/.dws.old.${tx_id}"
    old_runtime="${INSTALL_DIR}/.connection-runtime.old.${tx_id}"
    old_release="${INSTALL_DIR}/.release.json.old.${tx_id}"
    old_mode="${INSTALL_DIR}/.install-mode.old.${tx_id}"

    rm -rf "$staged_bin" "$staged_mode" "$staged_installing_mode" \
        "$old_bin" "$old_dws" "$old_runtime" "$old_release" "$old_mode"

    if ! cp "$binary_path" "$staged_bin" \
        || ! chmod 755 "$staged_bin" \
        || ! printf '%s\n' "installing" > "$staged_installing_mode" \
        || ! printf '%s\n' "standalone" > "$staged_mode"; then
        trap - INT TERM HUP
        cleanup_standalone_staging
        release_install_lock
        print_error "Failed to stage standalone ${BINARY_NAME} in ${INSTALL_DIR}"
        return 1
    fi

    if [[ -e "${INSTALL_DIR}/.install-mode" ]]; then
        if ! mv "${INSTALL_DIR}/.install-mode" "$old_mode"; then
            trap - INT TERM HUP
            rollback_standalone_swap
            release_install_lock
            print_error "Failed to back up install mode marker in ${INSTALL_DIR}"
            return 1
        fi
    fi
    swap_started_mode=true
    if ! mv "$staged_installing_mode" "${INSTALL_DIR}/.install-mode"; then
        trap - INT TERM HUP
        rollback_standalone_swap
        release_install_lock
        print_error "Failed to write installing transaction marker in ${INSTALL_DIR}"
        return 1
    fi

    # Remove stale runtime companions when falling back to a standalone binary
    # (backed up first so rollback restores them on any commit failure).
    if [[ -e "${INSTALL_DIR}/connection-runtime" ]]; then
        if ! mv "${INSTALL_DIR}/connection-runtime" "$old_runtime"; then
            trap - INT TERM HUP
            rollback_standalone_swap
            release_install_lock
            print_error "Failed to move stale connection-runtime aside in ${INSTALL_DIR}"
            return 1
        fi
    fi
    if [[ -e "${INSTALL_DIR}/dws" ]]; then
        if ! mv "${INSTALL_DIR}/dws" "$old_dws"; then
            trap - INT TERM HUP
            rollback_standalone_swap
            release_install_lock
            print_error "Failed to move stale dws aside in ${INSTALL_DIR}"
            return 1
        fi
    fi
    if [[ -e "${INSTALL_DIR}/release.json" ]]; then
        if ! mv "${INSTALL_DIR}/release.json" "$old_release"; then
            trap - INT TERM HUP
            rollback_standalone_swap
            release_install_lock
            print_error "Failed to move stale release.json aside in ${INSTALL_DIR}"
            return 1
        fi
    fi

    if [[ -e "${INSTALL_DIR}/${BINARY_NAME}" ]]; then
        if ! mv "${INSTALL_DIR}/${BINARY_NAME}" "$old_bin"; then
            trap - INT TERM HUP
            rollback_standalone_swap
            release_install_lock
            print_error "Failed to back up existing ${BINARY_NAME} in ${INSTALL_DIR}"
            return 1
        fi
    fi
    swap_started_bin=true
    if ! mv "$staged_bin" "${INSTALL_DIR}/${BINARY_NAME}"; then
        trap - INT TERM HUP
        rollback_standalone_swap
        release_install_lock
        print_error "Failed to install standalone ${BINARY_NAME} into ${INSTALL_DIR}"
        return 1
    fi

    if ! mv -f "$staged_mode" "${INSTALL_DIR}/.install-mode"; then
        trap - INT TERM HUP
        rollback_standalone_swap
        release_install_lock
        print_error "Failed to commit standalone install mode marker in ${INSTALL_DIR}"
        return 1
    fi

    trap 'trap - INT TERM HUP; rm -rf "$old_bin" "$old_dws" "$old_runtime" "$old_release" "$old_mode" "$binary_path"; release_install_lock; cleanup_installer_temp_paths; exit 143' INT TERM HUP
    rm -rf "$old_bin" "$old_dws" "$old_runtime" "$old_release" "$old_mode" "$binary_path"
    release_install_lock
    trap - INT TERM HUP
    print_success "Downloaded ${BINARY_NAME} to ${INSTALL_DIR}/${BINARY_NAME}"
    print_warning "This release/platform installed only the standalone ${BINARY_NAME} binary without connection-runtime or dws."
}

# Download binary or runtime bundle
download_binary() {
    local tmp_file
    trap 'trap - INT TERM HUP; cleanup_installer_temp_paths; exit 130' INT
    trap 'trap - INT TERM HUP; cleanup_installer_temp_paths; exit 143' TERM HUP
    tmp_file="$(mktemp)"
    register_installer_temp_path "$tmp_file"

    if [[ "$INSTALL_ASSET_KIND" == "runtime-archive" ]]; then
        print_info "Downloading ${BINARY_NAME} runtime bundle..."
        if ! fetch_url "$DOWNLOAD_URL" "$tmp_file"; then
            print_error "Failed to download runtime bundle from ${DOWNLOAD_URL}"
            cleanup_installer_temp_paths
            trap - INT TERM HUP
            exit 1
        fi
        if ! verify_archive_checksum "$tmp_file" "$CHECKSUM_URL"; then
            cleanup_installer_temp_paths
            trap - INT TERM HUP
            exit 1
        fi
        if ! install_runtime_archive "$tmp_file"; then
            cleanup_installer_temp_paths
            trap - INT TERM HUP
            exit 1
        fi
        cleanup_installer_temp_paths
        trap - INT TERM HUP
        return 0
    fi

    if [[ "$INSTALL_ASSET_KIND" == "runtime-archive-or-binary" ]]; then
        local fetch_status=0
        print_info "Downloading ${BINARY_NAME} runtime bundle..."
        if fetch_optional_asset "$DOWNLOAD_URL" "$tmp_file"; then
            if ! verify_archive_checksum "$tmp_file" "$CHECKSUM_URL"; then
                cleanup_installer_temp_paths
                trap - INT TERM HUP
                exit 1
            fi
            if ! install_runtime_archive "$tmp_file"; then
                cleanup_installer_temp_paths
                trap - INT TERM HUP
                exit 1
            fi
            cleanup_installer_temp_paths
            trap - INT TERM HUP
            INSTALL_ASSET_KIND="runtime-archive"
            return 0
        else
            fetch_status=$?
        fi
        if [[ "$fetch_status" -ne 44 ]]; then
            print_error "Failed to download runtime bundle from ${DOWNLOAD_URL}; refusing to downgrade to standalone binary."
            cleanup_installer_temp_paths
            trap - INT TERM HUP
            exit 1
        fi
        print_warning "Runtime bundle is not published at ${DOWNLOAD_URL} (HTTP 404); falling back to standalone binary ${FALLBACK_DOWNLOAD_URL}"
        INSTALL_ASSET_KIND="binary"
        DOWNLOAD_URL="$FALLBACK_DOWNLOAD_URL"
    fi

    print_info "Downloading ${BINARY_NAME}..."
    if ! fetch_url "$DOWNLOAD_URL" "$tmp_file"; then
        print_error "Failed to download ${BINARY_NAME}"
        cleanup_installer_temp_paths
        trap - INT TERM HUP
        exit 1
    fi
    if ! install_standalone_binary "$tmp_file"; then
        cleanup_installer_temp_paths
        trap - INT TERM HUP
        exit 1
    fi
    cleanup_installer_temp_paths
    trap - INT TERM HUP
}

# Verify installation
verify_installation() {
    if [[ ! -x "${INSTALL_DIR}/${BINARY_NAME}" ]]; then
        print_error "Installation verification failed: ${INSTALL_DIR}/${BINARY_NAME} is not executable"
        exit 1
    fi
    if [[ "$INSTALL_ASSET_KIND" == "runtime-archive" ]]; then
        if [[ ! -s "${INSTALL_DIR}/connection-runtime/connection-runtime.json" ]] || [[ ! -x "${INSTALL_DIR}/dws" ]]; then
            print_error "Installation verification failed: connection-runtime or dws is missing in ${INSTALL_DIR}"
            exit 1
        fi
    fi
    print_success "Installation verified successfully"
}

# Print usage instructions
print_usage_instructions() {
    echo ""
    echo "======================================"
    echo -e "${GREEN}Installation Complete!${NC}"
    echo "======================================"
    echo ""
    echo "To run wegent-executor, use the following command:"
    echo ""
    echo -e "${YELLOW}WEGENT_BACKEND_URL=<your-backend-url> \\\\${NC}"
    echo -e "${YELLOW}WEGENT_AUTH_TOKEN=<your-auth-token> \\\\${NC}"
    echo -e "${YELLOW}${INSTALL_DIR}/${BINARY_NAME}${NC}"
    echo ""
    echo "Or add the binary to your PATH:"
    echo ""
    echo -e "${BLUE}export PATH=\"\$PATH:${INSTALL_DIR}\"${NC}"
    echo ""
    echo "Add this line to your ~/.zshrc or ~/.bashrc to make it permanent."
    echo ""
    # Platform-specific notes
    if [[ "$OS" == "macos" ]]; then
        print_warning "First run may require allowing the binary in:"
        print_warning "System Settings > Privacy & Security"
        echo ""
    fi
}

# Main function
main() {
    echo ""
    echo "======================================"
    echo "  Wegent Executor Installation Script"
    echo "======================================"
    echo ""

    parse_args "$@"
    detect_platform

    # Node.js and Claude Code checks are only needed on macOS (not bundled)
    # Linux bundles Claude Code, so no need to check/install
    if ! bundle_claude_code; then
        check_nodejs
        install_claude_code
    fi
    install_codex_cli

    get_download_url
    create_install_dir
    download_binary
    verify_installation
    prompt_browser_plugin_install
    print_usage_instructions
}

main "$@"
