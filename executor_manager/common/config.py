# SPDX-FileCopyrightText: 2025 WeCode, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Configuration management for executor_manager services.

This module centralizes all configuration values that were previously
scattered across multiple service files, making it easier to manage
and modify settings.
"""

import os

# Route prefix constant - use this everywhere to avoid typos
ROUTE_PREFIX = "/executor-manager"

from dataclasses import dataclass, field
from typing import Optional


def _get_sandbox_manager_scope() -> str:
    """Return a stable identifier for the executor-manager deployment.

    Multiple executor-manager deployments can share Redis, so the sandbox
    repository must not use a process- or pod-specific identifier. Prefer an
    explicit scope and otherwise derive one from the stable callback URL that
    is already configured per deployment.
    """
    explicit_scope = os.getenv("SANDBOX_MANAGER_SCOPE", "").strip()
    if explicit_scope:
        return explicit_scope

    for env_name in (
        "EXECUTOR_MANAGER_HEARTBEAT_BASE_URL",
        "EXECUTOR_MANAGER_URL",
        "EXECUTOR_MANAGER_CALLBACK_URL",
    ):
        callback_url = os.getenv(env_name, "").strip()
        if callback_url:
            return callback_url

    return os.getenv("SERVICE_POOL", "default").strip() or "default"


def _get_redis_protocol() -> int:
    """Read and validate Redis wire protocol version."""
    value = os.getenv("REDIS_PROTOCOL", "2")
    try:
        protocol = int(value)
    except ValueError as exc:
        raise ValueError("REDIS_PROTOCOL must be 2 or 3") from exc

    if protocol not in (2, 3):
        raise ValueError("REDIS_PROTOCOL must be 2 or 3")

    return protocol


def _get_positive_int_env(name: str, default: int) -> int:
    """Read a positive integer environment variable."""
    value = int(os.getenv(name, str(default)))
    if value < 1:
        raise ValueError(f"{name} must be greater than 0")
    return value


def _get_positive_float_env(name: str, default: float) -> float:
    """Read a positive floating-point environment variable."""
    value = float(os.getenv(name, str(default)))
    if value <= 0:
        raise ValueError(f"{name} must be greater than 0")
    return value


@dataclass(frozen=True)
class RedisConfig:
    """Redis connection configuration."""

    url: str = field(
        default_factory=lambda: os.getenv("REDIS_URL", "redis://localhost:6379/0")
    )
    # socket_timeout must be larger than BRPOP timeout to avoid timeout conflicts
    # BRPOP blocks for up to TASK_QUEUE_DEQUEUE_TIMEOUT (default 5s), so socket_timeout
    # should be significantly larger to account for the blocking operation plus buffer
    socket_timeout: float = field(
        default_factory=lambda: _get_positive_float_env("REDIS_SOCKET_TIMEOUT", 30.0)
    )
    async_socket_timeout: float = field(
        default_factory=lambda: _get_positive_float_env(
            "REDIS_ASYNC_SOCKET_TIMEOUT", 5.0
        )
    )
    connect_timeout: float = field(
        default_factory=lambda: _get_positive_float_env("REDIS_CONNECT_TIMEOUT", 3.0)
    )
    sync_max_connections: int = field(
        default_factory=lambda: _get_positive_int_env("REDIS_SYNC_MAX_CONNECTIONS", 100)
    )
    async_max_connections: int = field(
        default_factory=lambda: _get_positive_int_env(
            "REDIS_ASYNC_MAX_CONNECTIONS", 200
        )
    )
    pool_wait_timeout: float = field(
        default_factory=lambda: _get_positive_float_env("REDIS_POOL_WAIT_TIMEOUT", 2.0)
    )
    encoding: str = "utf-8"
    decode_responses: bool = True
    # RESP2 avoids the HELLO handshake and remains compatible with older
    # Redis-compatible servers.
    protocol: int = field(default_factory=_get_redis_protocol)
    # Retry configuration for connection failures
    max_retries: int = field(
        default_factory=lambda: int(os.getenv("REDIS_MAX_RETRIES", "3"))
    )
    retry_delay: float = field(
        default_factory=lambda: float(os.getenv("REDIS_RETRY_DELAY", "2.0"))
    )


@dataclass(frozen=True)
class TimeoutConfig:
    """Timeout configuration for various operations."""

    # Sandbox timeouts
    sandbox_default: int = 1800  # 30 minutes
    execution_default: int = 600  # 10 minutes
    container_ready: int = field(
        default_factory=lambda: int(os.getenv("CONTAINER_READY_TIMEOUT", "20"))
    )

    # Heartbeat timeouts
    heartbeat_key_ttl: int = 30
    heartbeat_timeout: int = field(
        default_factory=lambda: int(os.getenv("HEARTBEAT_TIMEOUT", "60"))
    )
    heartbeat_check_interval: int = field(
        default_factory=lambda: int(os.getenv("HEARTBEAT_CHECK_INTERVAL", "30"))
    )

    # HTTP timeouts
    http_health_check: float = 2.0
    http_execution_request: float = 30.0
    http_container_wait: float = 5.0

    # Redis TTL
    redis_ttl: int = 86400  # 24 hours
    # Session hash TTL must be longer than redis_ttl to ensure GC can load sandbox data
    # Formula: redis_ttl + GC_INTERVAL + buffer (default: 86400 + 3600 + 3600 = 93600)
    session_hash_ttl: int = 93600
    workspace_archive_retention_seconds: int = field(
        default_factory=lambda: int(os.getenv("WORKSPACE_ARCHIVE_RETENTION_DAYS", "30"))
        * 86400
    )


@dataclass(frozen=True)
class RetryConfig:
    """Retry configuration for callback operations."""

    callback_max_retries: int = field(
        default_factory=lambda: int(os.getenv("SANDBOX_CALLBACK_MAX_RETRIES", "3"))
    )
    callback_retry_delay: float = field(
        default_factory=lambda: float(os.getenv("SANDBOX_CALLBACK_RETRY_DELAY", "2"))
    )
    callback_timeout: float = field(
        default_factory=lambda: float(os.getenv("SANDBOX_CALLBACK_TIMEOUT", "10.0"))
    )


@dataclass(frozen=True)
class ExecutorConfig:
    """Executor-related configuration."""

    executor_binding_ttl: int = field(
        default_factory=lambda: int(os.getenv("SANDBOX_EXECUTOR_BINDING_TTL", "86400"))
    )
    executor_image: str = field(default_factory=lambda: os.getenv("EXECUTOR_IMAGE", ""))
    callback_url: str = field(
        default_factory=lambda: os.getenv(
            "EXECUTOR_MANAGER_CALLBACK_URL",
            "http://localhost:8001/executor-manager/callback",
        )
    )
    # Host address for reaching executor containers
    # In Docker deployment, this should be the host machine's IP or "host.docker.internal"
    docker_host: str = field(
        default_factory=lambda: os.getenv("DOCKER_HOST_ADDR", "localhost")
    )

    def __post_init__(self) -> None:
        if self.executor_binding_ttl <= 0:
            raise ValueError("SANDBOX_EXECUTOR_BINDING_TTL must be positive")


@dataclass(frozen=True)
class SandboxConfig:
    """Sandbox ownership configuration."""

    manager_scope: str = field(default_factory=_get_sandbox_manager_scope)


@dataclass
class AppConfig:
    """Application-wide configuration container."""

    redis: RedisConfig = field(default_factory=RedisConfig)
    timeout: TimeoutConfig = field(default_factory=TimeoutConfig)
    retry: RetryConfig = field(default_factory=RetryConfig)
    executor: ExecutorConfig = field(default_factory=ExecutorConfig)
    sandbox: SandboxConfig = field(default_factory=SandboxConfig)


# Global configuration instance
_config: Optional[AppConfig] = None


def get_config() -> AppConfig:
    """Get the global application configuration.

    Returns:
        AppConfig instance with all configuration values
    """
    global _config
    if _config is None:
        _config = AppConfig()
    return _config


def reset_config() -> None:
    """Reset the global configuration.

    This is primarily useful for testing purposes.
    """
    global _config
    _config = None
