[![Latest Version](https://img.shields.io/crates/v/tf_rust_engineio)](https://crates.io/crates/tf_rust_engineio)
[![docs.rs](https://docs.rs/tf_rust_engineio/badge.svg)](https://docs.rs/tf_rust_engineio)

# Rust-engineio-client

An implementation of a engine.io client written in the rust programming language. This implementation currently supports revision 4 of the engine.io protocol. If you have any connection issues with this client, make sure the server uses at least revision 4 of the engine.io protocol.

The Executor uses `asynchronous::ClientBuilder` with Tokio.
The following connection methods are available:
* `build`: Build websocket if allowed, if not fall back to polling. Standard configuration.
* `build_polling`: enforces a `polling` transport.
* `build_websocket_with_upgrade`: Build socket with a polling transport then upgrade to websocket transport (if possible).
* `build_websocket`: Connect directly over WebSocket and return an error if the handshake fails.


## Current features

This implementation now supports all of the features of the engine.io protocol mentioned [here](https://github.com/socketio/engine.io-protocol).
This includes various transport options, the possibility of sending engine.io packets and registering the
common engine.io event callbacks:
* on_open
* on_close
* on_data
* on_error
* on_packet

The opening request accepts custom headers. TLS uses rustls.

See [UPSTREAM](UPSTREAM) for the source version and local patches.
