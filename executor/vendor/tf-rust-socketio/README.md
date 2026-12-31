# tf-rust-socketio

> **这是 [rust-socketio](https://github.com/1c3t3a/rust-socketio) 的分支，为 [A2C-SMCP](https://github.com/A2C-SMCP) 协议添加了额外功能。**

## 致谢

本项目基于 [Bastian Kersting](https://github.com/1c3t3a) 和 rust-socketio 社区的优秀工作。我们感谢他们对 Rust 生态系统的贡献。

Executor 只使用 Tokio 异步客户端。此处保留的功能和本地修改见 [UPSTREAM](UPSTREAM)。

## 相对上游的增强功能

此分支包含以下增强功能：

### 1. 服务端到客户端 ACK 支持 (emitWithAck)

官方 `rust_socketio` 不支持响应服务端的 `emitWithAck` 调用。此分支添加了：

- `Payload` 枚举现在包含可选的 `ack_id: Option<i32>` 字段
- 异步客户端提供 `ack()` 和 `ack_with_id()` 方法
- 新增 `Packet::ack_from_payload()` 方法用于构造 ACK 响应包

```rust
// 示例：响应服务端的 emitWithAck
socket.on("foo", |payload, socket| {
    async move {
        if let Payload::Text(values, ack_id) = payload {
            if let Some(id) = ack_id {
                socket.ack_with_id(id, json!({"status": "ok"})).await;
            }
        }
    }.boxed()
});
```

### 2. 重连 Header 更新

添加了在重连期间更新 HTTP headers 的功能（适用于 token 刷新场景）：

- `ReconnectSettings` 现在有 `opening_header()` 方法
- `ClientBuilder.opening_headers` 可见性改为 `pub(crate)`

```rust
// 示例：重连时更新认证 header
settings.opening_header("Authorization", "Bearer new_token");
```

### 3. 关闭原因增强

`Event::Close` 的 payload 现在包含断开连接原因：

- 新增 `CloseReason` 枚举，包含以下变体：
  - `IOServerDisconnect` - 服务端发起断开
  - `IOClientDisconnect` - 客户端发起断开
  - `TransportClose` - 传输层关闭

这与官方 Socket.IO 客户端的断开原因保持一致。

## 使用说明

一个用 Rust 编程语言编写的 socket.io 客户端实现。此实现目前支持 socket.io 协议的第 5 版，因此也支持 engine.io 协议的第 4 版。如果您在使用此客户端时遇到连接问题，请确保服务器至少使用 engine.io 协议的第 4 版。

使用此 crate 的主要入口点是 `asynchronous::ClientBuilder`，它提供了一种简单配置 socket 的方式。当在 builder 上调用 `connect` 方法时，它返回一个已连接的客户端，然后可以用于向特定事件发送消息。一个客户端只能连接到一个命名空间。如果您需要监听不同命名空间中的消息，您需要分配多个 socket。

## 文档

此 crate 的文档可以在 [docs.rs](https://docs.rs/tf_rust_socketio) 上找到。

## 当前功能

此实现现在支持 [这里](https://github.com/socketio/socket.io-protocol) 提到的 socket.io 协议的所有功能。
它通常尽可能使用 websockets。这意味着大多数情况下只有开始的请求使用 http，一旦服务器表示它能够升级到 websockets，就会执行升级。但如果升级不成功或服务器没有提及升级可能性，则使用 http 长轮询（如协议规范中指定的那样）。
以下是可能用例的概述：
- 连接到服务器
- 为以下事件类型注册回调：
    - open
    - close
    - error
    - message
    - 自定义事件如 "foo"、"on_payment" 等
- 向服务器发送 JSON 数据（通过提供安全处理的 `serde_json`）
- 向服务器发送 JSON 数据并接收 `ack`
- 发送和处理二进制数据
- **响应服务端的 `emitWithAck` 调用并发送客户端 ack 消息**

### 服务端到客户端 ACK 支持

此 crate 现在支持响应服务端的 `emitWithAck` 调用。当服务端发送带有确认请求的事件时，客户端可以使用 `ack` 方法进行响应：

```rust
use futures_util::FutureExt;
use tf_rust_socketio::{asynchronous::{Client, ClientBuilder}, Payload};
use serde_json::json;

let callback = |payload: Payload, socket: Client| {
    async move {
        match payload {
            Payload::Text(values, ack_id) => {
                println!("{:#?}", values);
                // 使用特定的 ack_id 响应以支持并发 ACK
                if let Some(id) = ack_id {
                    let _ = socket.ack_with_id(id, json!({"status": "received"})).await;
                }
            },
            Payload::Binary(bytes, ack_id) => {
                println!("Received bytes: {:#?}", bytes);
                if let Some(id) = ack_id {
                    let _ = socket.ack_with_id(id, vec![4, 5, 6]).await;
                }
            },
            Payload::String(str, ack_id) => {
                println!("{}", str);
                if let Some(id) = ack_id {
                    let _ = socket.ack_with_id(id, "response").await;
                }
            },
        }
    }.boxed()
};

let socket = ClientBuilder::new("http://localhost:4200")
    .namespace("/")
    .on("serverEvent", callback)
    .connect()
    .await
    .expect("Connection failed");
```

并发处理多条消息时，每个 `Payload` 携带自己的确认 ID，请用该消息的 ID 调用 `ack_with_id`。

## 仓库内容

此仓库包含 socket.io 协议以及底层 engine.io 协议的 Rust 实现。

engine.io 协议的详细信息可以在这里找到：

* <https://github.com/socketio/engine.io-protocol>

socket.io 协议的规范在这里：

* <https://github.com/socketio/socket.io-protocol>

## 许可证

MIT
