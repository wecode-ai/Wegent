#!/bin/bash
# E2E Test Local Runner
# This script starts all required services and runs E2E tests locally
#
# Usage:
#   ./scripts/run-e2e-local.sh [mode]
#
# Modes:
#   run      - Run tests headless (default)
#   ui       - Run with Playwright UI mode
#   debug    - Run with debugger
#   headed   - Run tests with visible browser
#   report   - Show test report

set -e

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Get the project root directory
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$SCRIPT_DIR")"

# Log directory
LOG_DIR="$PROJECT_ROOT/logs/e2e"
mkdir -p "$LOG_DIR"
BACKEND_LOG="$LOG_DIR/backend.log"
FRONTEND_LOG="$LOG_DIR/frontend.log"

echo -e "${GREEN}========================================${NC}"
echo -e "${GREEN}  Wegent E2E Test Local Runner${NC}"
echo -e "${GREEN}========================================${NC}"
echo -e "${YELLOW}Logs will be saved to: $LOG_DIR${NC}"

generate_internal_service_token() {
    if command -v openssl >/dev/null 2>&1; then
        openssl rand -hex 32
        return
    fi

    if command -v python3 >/dev/null 2>&1; then
        python3 - << 'PY'
import secrets

print(secrets.token_hex(32))
PY
        return
    fi

    return 1
}

ensure_internal_service_token() {
    if [ -n "${INTERNAL_SERVICE_TOKEN:-}" ]; then
        export INTERNAL_SERVICE_TOKEN
        return
    fi

    INTERNAL_SERVICE_TOKEN=$(generate_internal_service_token) || {
        echo -e "${RED}Error: Unable to generate INTERNAL_SERVICE_TOKEN. Install openssl or python3.${NC}"
        exit 1
    }
    export INTERNAL_SERVICE_TOKEN
}

ensure_internal_service_token
STARTED_DOCKER=()

# Function to cleanup on exit
cleanup() {
    echo -e "\n${YELLOW}Cleaning up...${NC}"
    
    # Kill background processes
    if [ ! -z "$BACKEND_PID" ]; then
        echo "Stopping backend (PID: $BACKEND_PID)..."
        kill $BACKEND_PID 2>/dev/null || true
    fi
    
    if [ ! -z "$FRONTEND_PID" ]; then
        echo "Stopping frontend (PID: $FRONTEND_PID)..."
        kill $FRONTEND_PID 2>/dev/null || true
    fi

    if [ ! -z "$MOCK_SERVER_PID" ]; then
        echo "Stopping mock model server (PID: $MOCK_SERVER_PID)..."
        kill $MOCK_SERVER_PID 2>/dev/null || true
    fi

    # Stop docker services if we started them
    if [ "${#STARTED_DOCKER[@]}" -gt 0 ]; then
        echo "Stopping Docker services..."
        cd "$PROJECT_ROOT"
        "${compose[@]}" stop "${STARTED_DOCKER[@]}" 2>/dev/null || true
    fi
    
    echo -e "${GREEN}Cleanup complete.${NC}"
}

trap cleanup EXIT

# Check if Docker is running
if ! docker info > /dev/null 2>&1; then
    echo -e "${RED}Error: Docker is not running. Please start Docker first.${NC}"
    exit 1
fi

# Step 0: Kill any existing processes on required ports
echo -e "\n${YELLOW}Step 0: Checking for existing processes on required ports...${NC}"

# Function to kill process on a specific port
kill_port() {
    local port=$1
    local pid=$(lsof -ti:$port 2>/dev/null)
    if [ ! -z "$pid" ]; then
        echo "Killing existing process on port $port (PID: $pid)..."
        kill -9 $pid 2>/dev/null || true
        sleep 1
    fi
}

kill_port 8000  # Backend
kill_port 3000  # Frontend
kill_port 9999  # Mock server

echo -e "${GREEN}Port check complete.${NC}"

# Step 1: Start MySQL and Redis via docker-compose
echo -e "\n${YELLOW}Step 1: Starting MySQL and Redis...${NC}"
cd "$PROJECT_ROOT"

compose=(docker compose)
if ! docker compose version >/dev/null 2>&1; then
    compose=(docker-compose)
fi
for service in mysql redis; do
    if ! "${compose[@]}" ps --services --filter status=running | grep -qx "$service"; then
        STARTED_DOCKER+=("$service")
    fi
done
if [ "${#STARTED_DOCKER[@]}" -gt 0 ]; then
    "${compose[@]}" up -d "${STARTED_DOCKER[@]}"
fi
for service in mysql redis; do
    container=$("${compose[@]}" ps -q "$service")
    deadline=$((SECONDS + 90))
    until [ "$(docker inspect -f '{{.State.Health.Status}}' "$container")" = healthy ]; do
        if [ "$SECONDS" -ge "$deadline" ]; then
            echo "$service failed to become healthy within 90 seconds" >&2
            exit 1
        fi
        sleep 1
    done
done

# Step 2: Install shared module
echo -e "\n${YELLOW}Step 2: Installing shared module...${NC}"
cd "$PROJECT_ROOT/shared"

# Check if uv is installed
if ! command -v uv &> /dev/null; then
    echo "Installing uv..."
    curl -LsSf https://astral.sh/uv/install.sh | sh
    source $HOME/.cargo/env
fi

echo "Installing shared module..."
uv venv 2>/dev/null || true
source .venv/bin/activate 2>/dev/null || true
uv pip install -e .

# Step 3: Start Backend
echo -e "\n${YELLOW}Step 3: Starting Backend...${NC}"
cd "$PROJECT_ROOT/backend"

# Set environment variables for backend
export DATABASE_URL="mysql+pymysql://root:123456@127.0.0.1:3306/task_manager"
export REDIS_URL="redis://127.0.0.1:6379"
export ENVIRONMENT="development"
export DB_AUTO_MIGRATE="True"
export INIT_DATA_ENABLED="True"
export INIT_DATA_DIR="$PROJECT_ROOT/backend-rs/init_data"
export PYTHONPATH="$PROJECT_ROOT"
export SECRET_KEY="test-secret-key-for-e2e-testing"
export ALGORITHM="HS256"

# Sync dependencies
echo "Syncing backend dependencies..."
uv sync

# Install shared module in backend venv
echo "Installing shared module in backend venv..."
source .venv/bin/activate
uv pip install -e ../shared

# Start backend in background (output to log file)
echo "Starting backend server (logs: $BACKEND_LOG)..."
WEGENT_LOCAL_LEGACY=1 WEGENT_PYTHON_RELOAD=false "$PROJECT_ROOT/backend-rs/scripts/start-hybrid-backend.sh" --host 0.0.0.0 --port 8000 > "$BACKEND_LOG" 2>&1 &
BACKEND_PID=$!

# Step 4: Start Frontend
echo -e "\n${YELLOW}Step 4: Starting Frontend...${NC}"
cd "$PROJECT_ROOT/frontend"

# Set runtime environment variables for frontend (can be changed without rebuilding)
export RUNTIME_INTERNAL_API_URL="http://localhost:8000"
export RUNTIME_SOCKET_DIRECT_URL="http://localhost:8000"
export RUNTIME_DEVICE_IDE_PROXY_ORIGIN="${RUNTIME_DEVICE_IDE_PROXY_ORIGIN:-https://proxy.example.org}"

# Install dependencies if needed
if [ ! -d "$PROJECT_ROOT/node_modules" ] || [ ! -d "node_modules" ]; then
    echo "Installing frontend dependencies..."
    pnpm --dir "$PROJECT_ROOT" install --frozen-lockfile
fi

# Install Playwright browsers if needed
if [ ! -d "$HOME/.cache/ms-playwright" ]; then
    echo "Installing Playwright browsers..."
    pnpm exec playwright install chromium --with-deps
fi

# Start frontend in dev mode (faster for local development, output to log file)
echo "Starting frontend in dev mode (logs: $FRONTEND_LOG)..."
env -u TURBOPACK pnpm run dev --port 3000 > "$FRONTEND_LOG" 2>&1 &
FRONTEND_PID=$!

# Step 5: Start Mock Model Server
echo -e "\n${YELLOW}Step 5: Starting Mock Model Server...${NC}"
MOCK_SERVER_LOG="$LOG_DIR/mock-server.log"
echo "Starting mock model server (logs: $MOCK_SERVER_LOG)..."
pnpm exec tsx e2e/utils/mock-model-server.ts > "$MOCK_SERVER_LOG" 2>&1 &
MOCK_SERVER_PID=$!
export MOCK_MODEL_SERVER_URL="http://localhost:9999"

# Step 6: Wait for services to be ready
echo -e "\n${YELLOW}Step 6: Waiting for services to be ready...${NC}"

echo "Waiting for backend..."
for i in {1..600}; do
    if ! kill -0 "$BACKEND_PID" 2>/dev/null; then
        echo "Backend exited. See $BACKEND_LOG" >&2
        exit 1
    fi
    if curl -fsS "http://127.0.0.1:${WEGENT_PYTHON_UPSTREAM_PORT:-8004}/health" >/dev/null 2>&1 &&
        curl -fsS http://127.0.0.1:8000/api/health >/dev/null 2>&1; then
        echo -e "${GREEN}Backend is ready!${NC}"
        break
    fi
    if [ $i -eq 600 ]; then
        echo -e "${RED}Backend failed to start within 1200 seconds${NC}"
        exit 1
    fi
    echo "Waiting for backend... ($i/600)"
    sleep 2
done

echo "Waiting for frontend..."
for i in {1..30}; do
    if curl -s http://localhost:3000 > /dev/null 2>&1; then
        echo -e "${GREEN}Frontend is ready!${NC}"
        break
    fi
    if [ $i -eq 30 ]; then
        echo -e "${RED}Frontend failed to start within 60 seconds${NC}"
        exit 1
    fi
    echo "Waiting for frontend... ($i/30)"
    sleep 2
done

echo "Waiting for mock model server..."
for i in {1..15}; do
    if curl -s http://localhost:9999/health > /dev/null 2>&1; then
        echo -e "${GREEN}Mock model server is ready!${NC}"
        break
    fi
    if [ $i -eq 15 ]; then
        echo -e "${RED}Mock model server failed to start within 30 seconds${NC}"
        exit 1
    fi
    echo "Waiting for mock model server... ($i/15)"
    sleep 2
done

# Step 7: Run E2E tests
echo -e "\n${YELLOW}Step 7: Running E2E tests...${NC}"
cd "$PROJECT_ROOT/frontend"

export E2E_BASE_URL="http://localhost:3000"

# Parse command line arguments
E2E_MODE="${1:-run}"

set +e
case "$E2E_MODE" in
    "ui")
        echo "Running E2E tests in UI mode..."
        pnpm exec playwright test --ui
        ;;
    "debug")
        echo "Running E2E tests in debug mode..."
        pnpm exec playwright test --debug
        ;;
    "headed")
        echo "Running E2E tests with visible browser..."
        pnpm exec playwright test --headed
        ;;
    "report")
        echo "Opening E2E test report..."
        pnpm exec playwright show-report
        ;;
    *)
        echo "Running E2E tests (headless)..."
        pnpm exec playwright test
        ;;
esac

E2E_EXIT_CODE=$?
set -e

echo -e "\n${GREEN}========================================${NC}"
if [ $E2E_EXIT_CODE -eq 0 ]; then
    echo -e "${GREEN}  E2E Tests Completed Successfully!${NC}"
else
    echo -e "${RED}  E2E Tests Failed (exit code: $E2E_EXIT_CODE)${NC}"
fi
echo -e "${GREEN}========================================${NC}"

exit $E2E_EXIT_CODE
