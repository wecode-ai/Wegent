---
sidebar_position: 91
---

# Knowledge reranking

Knowledge reranking is disabled by default. A system administrator enables the master switch in System Administration -> System Config, chooses the default model, and explicitly approves each self-hosted public rerank model allowed to process site-wide questions and candidate snippets. An approval binds the model resource identity, `base_url`, `model_id`, model version snapshot, and resource update time; changing any of them invalidates the old approval until it is approved again. When disabled, the Backend performs neither candidate queries nor model calls.

## Configuration and target scope

Deployments explicitly declare controlled exact origins in `KNOWLEDGE_RERANK_ALLOWED_TARGETS` (`scheme://host[:port]`, comma-separated or a JSON string list); unset or empty trusts no target. The origin resolved from a model `base_url` must exactly match an allowed entry in scheme, normalized hostname, and port. Removing an allowed origin immediately makes the previously approved model unusable and falls back to ordinary retrieval; adding an origin never approves a model automatically. The application enforces exact origins, one `/rerank` protocol, no redirects, no user-defined URLs or headers, and credential protection; DNS resolution, network policy, and egress isolation remain deployment responsibilities.

Agents (Teams) can inherit the system setting, disable reranking, or override it with another approved and available trusted model. Disabled, hidden, or stale references are preserved but never called, and the Backend never switches models silently. The agent editor reads safe references from `GET /api/knowledge-bases/rerank-options` and submits the policy with the Team create/update request. Admin endpoints are `GET/PUT /api/admin/system-config/knowledge-rerank` with version checks against concurrent overwrites. In the hybrid gateway these admin and options routes are handled by Rust (`backend-rs/admin-api/src/knowledge_rerank.rs`); Python/Legacy runs keep the Python endpoints. Team CRD `knowledgeRerank` stays aligned between Python and Rust for creation, update, read projection, normalization, and validation. Retrieval orchestration and rerank calls remain in Python.

## Egress, authorization, and failures

- Only explicitly approved self-hosted public rerank models are called through one generic protocol: `POST {base_url}/rerank` with `model`, `query`, `documents`, and `return_documents: false`. Credentials are decrypted from the model record only for the request and are never stored in approvals or logs.
- Coverage includes chat retrieval, native knowledge search (`POST /api/knowledge/search`), and knowledge-base MCP tools with verifiable identity. The debug route `/api/rag/retrieve` keeps raw recall. Direct injection, protected content, external sources, and mixed requests keep their existing paths and are not reranked.
- Chat validates the actual questioner, task membership, Team association, and current Team usability; MCP task tokens also validate the trigger user message for the execution subtask. Delegated reads do not widen egress authority.
- Fresh transactions recheck the account, task/Team, per-KB read access and document scope, the actual embedding/retrieval resources loaded by the runtime, and rerank model approval before candidates, before sending, before returning results, and immediately before storing history. Revoked read access or document scope terminates with the original read denial: no ordinary query runs and the prepared spec is not reused. Only when rerank model eligibility alone is lost while read access remains valid does the Backend revalidate, refresh the spec authorization, and fall back to ordinary retrieval. Ordinary fallback and older-Runtime fallback share one absolute deadline, preserve and forward the remaining `query_deadline`, and send no Runtime request after expiry.
- Only a basic in-process concurrency limit is kept. When full, requests do not queue and instead keep the same-batch fair candidates. Model timeouts, errors, or invalid responses are not retried and also keep the same-batch fair candidates and original scores. Logs contain only aggregate counts, latency, and status.

## Runtime candidates and ordering

The Backend requests candidates from `POST /internal/rag/candidates` using protocol `candidate-v1`. 404/405 or extra-field 422 from an older Runtime is treated as unsupported, and the Backend falls back once to ordinary `/internal/rag/query` within the remaining total deadline. Authorization errors, provenance violations, and business errors are not disguised as compatibility fallbacks.

Requests carry per-library candidate windows inside each permission group. The Runtime preserves each library's retrieval parameters, thresholds, and document scope, widening only `top_k`. Groups share one global candidate budget: at most 200 candidates and 8 MiB of response data; the model send window is bounded by model capacity, 100 documents, and `max(4K, N)`. Candidates are merged by simple round-robin across libraries, with unused slots from short libraries refilled round-robin from deduplicated overflow; deduplication preserves different chunks of the same text, and document-deduplication mode prioritizes the first block of each document. The Backend validates protocol version, library set, counts, provenance, windows, actual UTF-8 encoded byte budget, and response size. Request encoding trims by encoded bytes; connection pools stay isolated from Runtime.

There is at most one rerank model call across permission groups, and the final Top K is selected from its order. Results only carry `rerank_rank` for the current order, without modifying original recall scores, chunks, documents, or citation matching. The chat tool preserves `rerank_rank` when valid instead of re-sorting by original scores. This information is used only for the current retrieval result.

Persistence reuses upstream `subtask_contexts`, per-library latest-result overwrite, and original per-call source numbering: later retrieval of the same library overwrites its latest context, and source tables are built from the current records. This change adds no cross-call global numbering, citation registry, `citation_state`, answer/batch persistence markers, strict history ordering, extra transactions or locks, and no schema changes. Existing history on the old path still replays per library, including its cross-call numbering limitation. History-related code stays identical to the upstream baseline, and history body storage does not grow.

## Verification

Common commands:

```bash
(cd backend && uv run pytest -q tests/services/rag/test_knowledge_rerank_*.py)
(cd knowledge_runtime && uv run pytest -q tests/test_query_executor.py)
pnpm --dir frontend exec jest src/__tests__/features/admin/KnowledgeRerankSection.test.tsx src/__tests__/features/settings/components/KnowledgeRerankSection.test.tsx src/__tests__/features/settings/components/SimpleTeamEditDialog.test.tsx --runInBand
```

Rust route, shared-vector, and Team validation tests live in `backend-rs/admin-api/src/knowledge_rerank_tests.rs`, `backend-rs/admin-api/src/lib.rs`, and `backend-rs/teams/src/teams/team_detail/update/validation.rs` and run in existing CI jobs. Real model timeout, unavailability, full concurrency, revocation, older Runtime, and multi-library consumer behavior are covered by offline Backend tests and simulated models; large-scale evaluation, extreme load, and real self-hosted model quality require an authorized target environment with an isolated test model.
