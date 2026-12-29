# Python Backend

Keep Python business routes limited to knowledge base APIs. Preserve the
existing `/` and `/health` probes.

- Never add, restore, or modify a non-knowledge-base API in Python. Treat
  existing Python implementations and the Legacy build as read-only references,
  even if a route is still registered.
- Before changing a non-knowledge-base API, including fixing a bug, first
  migrate the entire endpoint to [Rust](../backend-rs/AGENTS.md) if needed.
  Preserve authorization, validation, side effects, and error handling.
- Make the requested change only in Rust. Verify both existing behavior and
  the change with Python fallback disabled.
