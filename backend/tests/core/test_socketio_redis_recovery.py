# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Exercise stalled Redis subscriptions with the real client and Socket.IO ACKs."""

import asyncio
import json
import logging
import socket
import sys
import time
from collections.abc import AsyncIterator
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
import pytest_asyncio
import socketio

from app.core import socketio as socketio_core
from app.core.socketio_redis import ObservedRedisManager


@pytest.mark.asyncio
async def test_task_close_timeout_drops_only_its_callback(monkeypatch):
    manager = ObservedRedisManager("redis://127.0.0.1:6379", redis_options={})
    monkeypatch.setattr(manager, "_publish", AsyncMock(return_value=1))
    other_callback = manager._generate_ack_id("target", Mock())

    with pytest.raises(TimeoutError):
        await manager.call_task_close("target", {"task_id": "7"}, 0.01)

    assert set(manager.callbacks["target"]) == {0, other_callback}


class RedisSubscriptionServer:
    """Model a Redis connection that stops in the middle of a Pub/Sub response."""

    def __init__(self, partial_response: bool) -> None:
        self.partial_response = partial_response
        self.subscriptions = 0
        self.ready_callback: dict | None = None
        self.handlers: set[asyncio.Task] = set()
        self.subscribers: set[asyncio.StreamWriter] = set()
        self.heartbeats: dict[asyncio.StreamWriter, asyncio.Task[None]] = {}
        self.events: list[dict[str, object]] = []
        self.connection_ids: dict[asyncio.StreamWriter, int] = {}
        self.connections_closed = asyncio.Event()
        self.connections_closed.set()

    def record_event(
        self,
        event: str,
        writer: asyncio.StreamWriter | None = None,
        **details: object,
    ) -> None:
        if writer is not None:
            details["connection"] = self.connection_ids.setdefault(
                writer, len(self.connection_ids) + 1
            )
        self.events.append({"at": time.monotonic(), "event": event, **details})

    @staticmethod
    async def read_command(reader: asyncio.StreamReader) -> list[bytes]:
        header = await reader.readline()
        if not header:
            return []
        args = []
        for _ in range(int(header[1:])):
            length = int((await reader.readline())[1:])
            args.append((await reader.readexactly(length + 2))[:-2])
        return args

    @staticmethod
    def message(channel: bytes, data: bytes) -> bytes:
        return (
            b"*3\r\n$7\r\nmessage\r\n"
            + f"${len(channel)}\r\n".encode()
            + channel
            + b"\r\n"
            + f"${len(data)}\r\n".encode()
            + data
            + b"\r\n"
        )

    async def subscribe(self, writer: asyncio.StreamWriter) -> None:
        self.subscriptions += 1
        self.subscribers.add(writer)
        self.record_event("subscribe", writer, count=self.subscriptions)
        writer.write(b"*3\r\n$9\r\nsubscribe\r\n$8\r\nsocketio\r\n:1\r\n")
        if self.subscriptions == 1 and self.partial_response:
            writer.write(
                b"*3\r\n$7\r\nmessage\r\n$8\r\nsocketio\r\n$86732\r\n"
                b'{"method":"emit","event":"chat:block_updated"}'
            )
        elif self.subscriptions > 1:
            if self.ready_callback is not None:
                writer.write(
                    self.message(b"socketio", json.dumps(self.ready_callback).encode())
                )
                self.record_event("ready_sent", writer)
            if writer not in self.heartbeats:
                self.heartbeats[writer] = asyncio.create_task(self.keep_alive(writer))
        await writer.drain()

    async def keep_alive(self, writer: asyncio.StreamWriter) -> None:
        """Keep recovered connections healthy without generating Socket.IO events."""
        try:
            while True:
                await asyncio.sleep(0.05)
                writer.write(b"*2\r\n$4\r\npong\r\n$0\r\n\r\n")
                await writer.drain()
        except Exception as error:
            self.record_event(
                "heartbeat_error",
                writer,
                error_type=type(error).__name__,
                error=str(error),
            )
            raise

    async def publish_callback(self, channel: bytes, payload: bytes) -> None:
        emit = json.loads(payload)
        self.record_event("publish", method=emit.get("method"))
        if emit.get("method") == "callback":
            for subscriber in tuple(self.subscribers):
                subscriber.write(self.message(channel, payload))
                await subscriber.drain()
                self.record_event("callback_fanout", subscriber)
            return
        sid, namespace, callback_id = emit["callback"]
        callback = json.dumps(
            {
                "method": "callback",
                "host_id": emit["host_id"],
                "sid": sid,
                "namespace": namespace,
                "id": callback_id,
                "args": [{"active": 0, "limit": 10, "queued": 0}],
            }
        ).encode()
        for subscriber in tuple(self.subscribers):
            try:
                subscriber.write(self.message(channel, callback))
                await subscriber.drain()
                self.record_event("callback_fanout", subscriber)
            except ConnectionError:
                self.record_event("callback_fanout_disconnected", subscriber)
                self.subscribers.discard(subscriber)

    async def handle(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        task = asyncio.current_task()
        assert task is not None
        self.handlers.add(task)
        self.connections_closed.clear()
        try:
            while args := await self.read_command(reader):
                if args[0].upper() == b"SUBSCRIBE":
                    await self.subscribe(writer)
                elif args[0].upper() == b"PUBLISH":
                    await self.publish_callback(args[1], args[2])
                    writer.write(b":1\r\n")
                elif args[0].upper() == b"PING":
                    if writer in self.subscribers:
                        payload = args[1] if len(args) > 1 else b""
                        writer.write(
                            b"*2\r\n$4\r\npong\r\n"
                            + f"${len(payload)}\r\n".encode()
                            + payload
                            + b"\r\n"
                        )
                    else:
                        writer.write(b"+PONG\r\n")
                else:
                    writer.write(b"+OK\r\n")
                await writer.drain()
        except ConnectionError:
            # A disconnected client must not abort another subscriber's callback.
            pass
        finally:
            self.record_event("close", writer)
            self.subscribers.discard(writer)
            heartbeat = self.heartbeats.pop(writer, None)
            if heartbeat is not None:
                heartbeat.cancel()
                await asyncio.gather(heartbeat, return_exceptions=True)
            try:
                writer.close()
                await writer.wait_closed()
            except ConnectionError:
                # The client can reset or break a stalled connection while reconnecting.
                pass
            finally:
                self.handlers.discard(task)
                if not self.handlers:
                    self.connections_closed.set()

    async def close(self) -> None:
        tasks = tuple(self.handlers)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_subscription_cleanup_handles_reset_during_command_read() -> None:
    stub = RedisSubscriptionServer(partial_response=False)
    reader = AsyncMock(spec=asyncio.StreamReader)
    reader.readline.side_effect = ConnectionResetError("peer reset")
    writer = Mock(spec=asyncio.StreamWriter)
    writer.wait_closed = AsyncMock()

    await stub.handle(reader, writer)

    writer.close.assert_called_once_with()
    writer.wait_closed.assert_awaited_once_with()
    assert not stub.handlers
    assert stub.connections_closed.is_set()


@pytest.mark.asyncio
async def test_callback_fanout_survives_a_disconnected_subscriber() -> None:
    stub = RedisSubscriptionServer(partial_response=False)
    disconnected = Mock(spec=asyncio.StreamWriter)
    disconnected.write.side_effect = ConnectionResetError("peer reset")
    healthy = Mock(spec=asyncio.StreamWriter)
    healthy.drain = AsyncMock()
    stub.subscribers.update([disconnected, healthy])
    payload = json.dumps(
        {"callback": ["device", "/local-executor", 1], "host_id": "owner"}
    ).encode()

    await stub.publish_callback(b"socketio", payload)

    healthy.write.assert_called_once()
    healthy.drain.assert_awaited_once()
    assert disconnected not in stub.subscribers
    assert healthy in stub.subscribers


@pytest.mark.asyncio
@pytest.mark.parametrize("close_error", [None, ConnectionResetError, BrokenPipeError])
async def test_subscription_cleanup_handles_peer_disconnect(
    close_error: type[ConnectionError] | None,
) -> None:
    stub = RedisSubscriptionServer(partial_response=False)
    reader = asyncio.StreamReader()
    reader.feed_eof()
    writer = Mock(spec=asyncio.StreamWriter)
    writer.wait_closed = AsyncMock(side_effect=close_error)
    heartbeat = asyncio.create_task(asyncio.Event().wait())
    stub.subscribers.add(writer)
    stub.heartbeats[writer] = heartbeat

    await stub.handle(reader, writer)

    writer.close.assert_called_once_with()
    writer.wait_closed.assert_awaited_once_with()
    assert heartbeat.cancelled()
    assert not stub.subscribers
    assert not stub.heartbeats
    assert not stub.handlers
    assert stub.connections_closed.is_set()


@pytest.mark.asyncio
@pytest.mark.parametrize("close_error_type", [RuntimeError, asyncio.CancelledError])
async def test_subscription_cleanup_preserves_unexpected_close_errors(
    close_error_type: type[BaseException],
) -> None:
    stub = RedisSubscriptionServer(partial_response=False)
    reader = asyncio.StreamReader()
    reader.feed_eof()
    writer = Mock(spec=asyncio.StreamWriter)
    close_error = close_error_type("unexpected close failure")
    writer.wait_closed = AsyncMock(side_effect=close_error)
    heartbeat = asyncio.create_task(asyncio.Event().wait())
    stub.subscribers.add(writer)
    stub.heartbeats[writer] = heartbeat

    with pytest.raises(close_error_type) as raised:
        await stub.handle(reader, writer)
    assert raised.value is close_error

    writer.close.assert_called_once_with()
    writer.wait_closed.assert_awaited_once_with()
    assert heartbeat.cancelled()
    assert not stub.subscribers
    assert not stub.heartbeats
    assert not stub.handlers
    assert stub.connections_closed.is_set()


@pytest_asyncio.fixture(params=[True, False], ids=["partial-response", "idle"])
async def redis_subscription(
    request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch
) -> AsyncIterator[RedisSubscriptionServer]:
    stub = RedisSubscriptionServer(partial_response=request.param)
    listener = await asyncio.start_server(stub.handle, "127.0.0.1", 0)
    port = listener.sockets[0].getsockname()[1]
    monkeypatch.setattr(
        socketio_core,
        "settings",
        SimpleNamespace(
            REDIS_URL=f"redis://127.0.0.1:{port}/0",
            SOCKETIO_REDIS_CLIENT_NAME=None,
            SOCKETIO_REDIS_SOCKET_TIMEOUT=0.2,
            SOCKETIO_REDIS_CONNECT_TIMEOUT=1.0,
            SOCKETIO_REDIS_HEALTH_CHECK_INTERVAL=0.1,
        ),
    )
    try:
        yield stub
    finally:
        listener.close()
        await listener.wait_closed()
        await stub.close()


@pytest.mark.asyncio
async def test_stalled_subscription_resubscribes_and_receives_rpc_ack(
    redis_subscription: RedisSubscriptionServer,
    caplog: pytest.LogCaptureFixture,
) -> None:
    def observe_redis_error(record: logging.LogRecord) -> bool:
        if hasattr(record, "redis_exception"):
            error_type = sys.exc_info()[0]
            record.redis_exception_type = error_type.__name__ if error_type else None
            redis_subscription.record_event(
                "redis_error",
                error_type=record.redis_exception_type,
                error=record.redis_exception,
            )
        return True

    caplog.handler.addFilter(observe_redis_error)
    server = socketio_core.create_socketio_server()
    manager = server.manager
    ready = asyncio.Event()
    callback_id = manager._generate_ack_id("subscription-probe", ready.set)
    redis_subscription.ready_callback = {
        "method": "callback",
        "host_id": manager.host_id,
        "sid": "subscription-probe",
        "id": callback_id,
        "args": [],
    }
    manager.initialize()
    try:
        try:
            await asyncio.wait_for(ready.wait(), timeout=4)
        except TimeoutError:
            pytest.fail("Socket.IO Redis listener did not recover from a stalled read")
        redis_subscription.record_event("ready_received")

        # Recovery must survive a scheduling delay longer than the read timeout.
        recovered_subscriptions = redis_subscription.subscriptions
        await asyncio.sleep(socketio_core.settings.SOCKETIO_REDIS_SOCKET_TIMEOUT * 1.75)
        assert redis_subscription.subscriptions == recovered_subscriptions
        redis_subscription.record_event("call_start")
        try:
            result = await server.call(
                "runtime:rpc",
                {"method": "runtime.capacity.get", "payload": {}},
                to="remote-device-sid",
                namespace="/local-executor",
                timeout=4,
            )
        except Exception as error:
            redis_subscription.record_event(
                "call_error", error_type=type(error).__name__
            )
            print(
                json.dumps(
                    {
                        "events": redis_subscription.events,
                        "redis_errors": [
                            {
                                "error_type": getattr(
                                    record, "redis_exception_type", None
                                ),
                                "error": record.redis_exception,
                            }
                            for record in caplog.records
                            if hasattr(record, "redis_exception")
                        ],
                    },
                    default=str,
                )
            )
            raise

        assert result == {"active": 0, "limit": 10, "queued": 0}
        assert redis_subscription.subscriptions >= 2
        transport_socket = manager.pubsub.connection._writer.get_extra_info("socket")
        assert transport_socket.getsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE) != 0
        assert not manager.thread.done()
    finally:
        caplog.handler.removeFilter(observe_redis_error)
        manager.thread.cancel()
        await manager.thread
        if manager.pubsub is not None:
            await manager.pubsub.aclose()
        if manager.redis is not None:
            await manager.redis.aclose()
        await asyncio.wait_for(redis_subscription.connections_closed.wait(), timeout=2)


@pytest.mark.asyncio
async def test_ack_probe_keeps_an_idle_subscription_below_its_read_deadline() -> None:
    stub = RedisSubscriptionServer(partial_response=False)
    subscribed = asyncio.Event()
    resubscribed = asyncio.Event()
    original_subscribe = stub.subscribe

    async def subscribe(writer: asyncio.StreamWriter) -> None:
        await original_subscribe(writer)
        subscribed.set()
        if stub.subscriptions > 1:
            resubscribed.set()

    stub.subscribe = subscribe
    listener = await asyncio.start_server(stub.handle, "127.0.0.1", 0)
    port = listener.sockets[0].getsockname()[1]
    manager = ObservedRedisManager(
        f"redis://127.0.0.1:{port}/0",
        redis_options={"socket_timeout": 0.2},
    )
    server = socketio.AsyncServer(client_manager=manager)
    manager.initialize()
    probe = None
    try:
        await asyncio.wait_for(subscribed.wait(), timeout=2)
        await manager.check_ack()
        probe = asyncio.create_task(manager.run_ack_probe(interval_seconds=1))
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(resubscribed.wait(), timeout=0.7)
        result = await server.call(
            "runtime:rpc",
            {},
            to="remote-device-sid",
            namespace="/local-executor",
            timeout=2,
        )
        assert result == {"active": 0, "limit": 10, "queued": 0}
        assert manager.ack_ready
    finally:
        if probe is not None:
            probe.cancel()
            await asyncio.gather(probe, return_exceptions=True)
        manager.thread.cancel()
        await asyncio.gather(manager.thread, return_exceptions=True)
        if manager.pubsub is not None:
            await manager.pubsub.aclose()
        if manager.redis is not None:
            await manager.redis.aclose()
        listener.close()
        await listener.wait_closed()
        await stub.close()
