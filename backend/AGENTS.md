# Python Backend

Keep Python business routes limited to knowledge base APIs. Preserve the
existing `/` and `/health` probes.

Legacy serves unmigrated endpoints from a read-only build. To change one,
migrate the complete endpoint to [Rust](../backend-rs/AGENTS.md), including
authorization, validation, side effects and error handling.
