# Backend runtime checks

`e2e/` contains cross-service scenarios and browser/desktop fixtures for
the Rust gateway. Knowledge-specific scenarios remain in `backend/tests/e2e/`.
`integration/` checks Rust SQL against a disposable MySQL instance.

Use the Python test environment from `backend/`. Include the repository root,
`backend/` and `backend-rs/tests/` on the Python import path for direct calls.

```sh
cd backend
export PYTHONPATH=..:.:../backend-rs/tests
uv run --no-sync pytest -c pytest.ini -n 0 ../backend-rs/tests/integration
```

Set `COLLABORATION_PERMISSION_MYSQL_TEST_URL` to a local test server with
permission to create and drop temporary databases. See the E2E workflow for
per-scenario services. The runtime under test runs `wegent-backend-rs db upgrade`
before the E2E servers start.
