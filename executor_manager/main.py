#!/usr/bin/env python

# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

# -*- coding: utf-8 -*-

"""
Main entry module, starts the task scheduling service and FastAPI server
Supports two startup modes:
1. Run directly: python main.py
2. Use uvicorn: uvicorn main:app --host 0.0.0.0 --port 8001
"""

import os
from contextlib import asynccontextmanager

import uvicorn

from executor_manager.common.redis_factory import RedisClientFactory
from executor_manager.routers.routers import (
    app,  # Import the FastAPI app defined in routes.py
)
from executor_manager.services.sandbox import get_sandbox_manager

# Import the shared logger
from shared.logger import configure_file_logging, setup_logger
from shared.telemetry.config import get_otel_config

# Setup logger
logger = setup_logger(__name__)


@asynccontextmanager
async def lifespan(app):
    """
    FastAPI application lifecycle manager.
    Starts the task queue consumers when the application starts, and performs cleanup operations when the application shuts down.
    """
    log_file = os.environ.get("WEGENT_LOG_FILE_PATH", "").strip()
    if log_file:
        configure_file_logging(log_file)

    # Initialize OpenTelemetry if enabled (configuration from shared/telemetry/config.py)
    otel_config = get_otel_config("wegent-executor-manager")
    if otel_config.enabled:
        try:
            from shared.telemetry.core import init_telemetry

            init_telemetry(
                service_name=otel_config.service_name,
                enabled=otel_config.enabled,
                otlp_endpoint=otel_config.otlp_endpoint,
                sampler_ratio=otel_config.sampler_ratio,
                service_version="0.1.0",
                metrics_enabled=otel_config.metrics_enabled,
                capture_request_headers=otel_config.capture_request_headers,
                capture_request_body=otel_config.capture_request_body,
                capture_response_headers=otel_config.capture_response_headers,
                capture_response_body=otel_config.capture_response_body,
                max_body_size=otel_config.max_body_size,
            )
            logger.info("OpenTelemetry initialized successfully")

            # Apply instrumentation
            from shared.telemetry.instrumentation import (
                setup_opentelemetry_instrumentation,
            )

            setup_opentelemetry_instrumentation(app, logger)
        except Exception as e:
            logger.warning(f"Failed to initialize OpenTelemetry: {e}")
    # Extract executor binary to Named Volume on startup
    logger.info("Extracting executor binary to Named Volume...")
    try:
        from executor_manager.executors.docker.binary_extractor import (
            extract_executor_binary,
        )

        if extract_executor_binary():
            logger.info("Executor binary extraction completed")
        else:
            logger.warning(
                "Executor binary extraction failed, custom base images may not work"
            )
    except Exception as e:
        logger.warning(
            f"Executor binary extraction error: {e}, custom base images may not work"
        )

    service_pool = os.getenv("SERVICE_POOL", "default")

    task_consumer = None
    offline_consumer = None

    redis_ready = await RedisClientFactory.initialize()
    if not redis_ready:
        logger.error(
            "Redis initialization did not complete; services will retry lazily"
        )

    # Start task queue consumers for async processing
    # Start both online (immediate) and offline (21:00-08:00) consumers
    logger.info(f"Starting task queue consumers for pool '{service_pool}'")
    try:
        from executor_manager.services.task_queue_consumer import TaskQueueConsumer

        # Online consumer - processes tasks immediately
        task_consumer = TaskQueueConsumer(service_pool, queue_type="online")
        task_consumer.start()
        logger.info(f"Online task queue consumer started for pool '{service_pool}'")

        # Offline consumer - only processes during 21:00-08:00
        offline_consumer = TaskQueueConsumer(service_pool, queue_type="offline")
        offline_consumer.start()
        logger.info(f"Offline task queue consumer started for pool '{service_pool}'")
    except Exception as e:
        logger.error(f"Failed to start task queue consumers: {e}")

    # Start SandboxManager scheduler for GC
    sandbox_manager = get_sandbox_manager()
    try:
        await sandbox_manager.start_gc_task()
        logger.info("SandboxManager scheduler started successfully")
    except Exception as e:
        logger.warning(f"Failed to start SandboxManager scheduler: {e}")

    yield  # During FastAPI application runtime

    # Cleanup operations when the application shuts down
    logger.info("Shutting down services...")

    # Stop task queue consumers if running
    if task_consumer:
        logger.info("Stopping online task queue consumer...")
        task_consumer.stop()
    if offline_consumer:
        logger.info("Stopping offline task queue consumer...")
        offline_consumer.stop()

    # Stop SandboxManager garbage collection
    if sandbox_manager:
        logger.info("Stopping SandboxManager...")
        await sandbox_manager.stop_gc_task()

    await RedisClientFactory.close()
    logger.info("Redis clients closed")

    # Shutdown OpenTelemetry
    if otel_config.enabled:
        from shared.telemetry.core import shutdown_telemetry

        shutdown_telemetry()
        logger.info("OpenTelemetry shutdown completed")


# Set the FastAPI application's lifecycle manager
app.router.lifespan_context = lifespan


def main():
    """
    Main function, starts the FastAPI server
    Used when running the script directly
    """
    try:
        # Start the FastAPI server
        logger.info("Starting FastAPI server...")
        uvicorn.run(app, host="0.0.0.0", port=8001)
    except Exception as e:
        logger.error(f"Service startup failed: {e}")
        return 1
    return 0


if __name__ == "__main__":
    exit(main())
