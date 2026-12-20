# Wegent backend-rs contributor guide

Read the repository [contributor guide](../AGENTS.md) first. This directory is
the primary implementation for new Backend APIs and the Rust side of the
remaining incremental API migration.

## API ownership

- Implement new Backend APIs here. Register the handler with `Application`
  and add focused tests together. Do not add a duplicate Python handler.
- For an existing API, check the method and path in the composed application's
  registrations. Shared modules such as authentication and MySQL do not establish
  API ownership. Keep unregistered APIs in `backend/`.
- The hybrid gateway forwards unmatched requests to Python. A registered handler's
  response, including a 404, is final. Replay disables Python fallback.
- Moving a Python-owned API to Rust or adding/upgrading Rust dependencies
  requires explicit scope. Change both runtimes only when requested.

## Migration compatibility

For a Rust-owned API, preserve the observable Python contract unless the task
explicitly changes it: method and path matching, authentication, request and
response JSON shape, status codes, error bodies, headers, uploads, streaming,
and upgrade behavior. Use the existing Python endpoint and its tests as the
compatibility reference. Keep gateway fallback behavior intact for all
unmatched routes.

## Rust conventions and verification

- Keep public handlers small and delegate reusable logic to focused modules.
- Do not use `unsafe`; the crate forbids it.
- Prefer the existing `brz-*` abstractions and pinned dependency versions over
  introducing another web, logging, metrics, or database framework.
- Add focused tests for changed request handling and compatibility behavior.

For Rust code changes, run the relevant commands from this directory:

```bash
cargo fmt --check
cargo test
```

Choose when to run focused tests or the full project suite based on the scope
and risk of the changes.
