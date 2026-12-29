# Wegent backend-rs contributor guide

Read the [repository guide](../AGENTS.md) first.

## API ownership

- Implement all new non-knowledge-base APIs here. Register handlers with
  `Application` and check the method and path in the assembled router.
- Legacy is read-only. Any change to a Legacy API, including a bug fix,
  requires migrating the entire endpoint to Rust in the same change.
  Test the requested change and existing behavior with Python fallback disabled.
- Upgrade Rust dependencies only within explicit task scope.

## Finding Legacy source

The [public Legacy image](../.github/scripts/legacy-image.txt) `2026122201`
was built from [Wegent `42b35f8fa4`](https://github.com/wecode-ai/Wegent/tree/42b35f8fa4d5aebda458d4c226db241cc891cea6/backend/app).
From the repository root, search a route fragment and inspect its handler:

```bash
rev=42b35f8fa4d5aebda458d4c226db241cc891cea6
git grep -n 'runtime-settings' "$rev" -- backend/app
git show "$rev:backend/app/api/endpoints/devices.py"
```

For a different image, use its `org.opencontainers.image.revision` label.

## Migration compatibility

Use the API contract, callers and observed Legacy behavior as references.
Preserve method and path, permissions, validation, side effects, response
formats, errors and streaming unless the task explicitly changes them.
Keep fallback intact for unmatched routes.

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
