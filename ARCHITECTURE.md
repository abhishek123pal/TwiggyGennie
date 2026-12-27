# Architecture and security model

## Runtime shape

Twiggy Genie is a TypeScript/Node.js application backed by PostgreSQL through Prisma. Express serves REST routes and a stateless Streamable HTTP MCP endpoint. A separate Vite/React app in `web/` uses the REST API. Catalog, cart, and order operations live in shared services; the MCP registry and chat agent call those same service handlers.

```text
React web app ── Bearer in memory / HttpOnly cookie ──┐
                                                     ├── Express REST ── PostgreSQL
MCP client ── Bearer only ── stateless /mcp ─────────┤
                                                     └── /api/chat ── OpenAI-compatible API
```

`POST /api/eval/token` creates a new, isolated user for every request. It does not reuse users or carts. `prisma/seed.ts` upserts the original restaurant and dish identifiers and checks that every dish references a restaurant.

## Order confirmation gate

```text
Cart (non-empty)
    │ preview_order
    ▼
PENDING confirmation ── cart mutation ──► INVALIDATED
    │ expiry ────────────────────────────► EXPIRED
    │ ordinary user confirmation + place_order
    ▼
CONSUMED confirmation + Order + emptied cart

PENDING high-value confirmation (> ₹2,000)
    │ authenticated out-of-band confirm-high-value
    ▼
highValueConfirmed = true ── explicit place_order ──► CONSUMED
```

Confirmations are soft-state records; they are not hard-deleted. A chat tool call cannot set high-value consent. The web button calls the separate authenticated confirmation route. The chat agent also requires a clear affirmative user message before it invokes `place_order`; a request to find or preview food is not treated as consent to submit the order.

Headless MCP clients without an out-of-band UI confirmation channel cannot self-confirm high-value orders. Such orders fail closed with `HIGH_VALUE_CONFIRMATION_REQUIRED` until a separate authenticated client calls `POST /api/confirmations/:id/confirm-high-value`.

## Database concurrency

Order placement follows one global lock order inside a Prisma transaction:

1. Ensure the user's `Cart` row exists with `ON CONFLICT DO NOTHING`, then lock it `FOR UPDATE`.
2. Lock the relevant `OrderConfirmation` `FOR UPDATE`.
3. Lock the `Restaurant` `FOR SHARE`.

Cart mutation locks the cart before pending confirmations and takes the restaurant share lock last. Keeping the same order prevents lock inversion. Place-order transactions retry at most twice after PostgreSQL deadlock (`40P01`) or serialization (`40001` / Prisma `P2034`) failures, with a short bounded backoff; application and validation failures are not retried.

`place_order` checks for the existing `(confirmation_id, user_id)` order before checking confirmation TTL, making a committed request safely replayable. Every other confirmation failure has the same `CONFIRMATION_NOT_FOUND` response. Snapshot JSON is validated with `OrderItemSnapshotSchema` on both write and read.

Cancellation locks the order row and obtains PostgreSQL `NOW()` in that same statement. It projects the status from elapsed database time while holding the lock and only cancels projected `PLACED`, `ACCEPTED`, or `PREPARING` orders. The persisted `CANCELLED` status remains terminal.

## Chat persistence and streaming

Each chat thread and turn is stored in `ChatThread` and `ChatMessage`; there is no process-local conversation map. Before streaming, one atomic SQL update acquires the `STREAMING` lease if the row is `IDLE` or its start time is more than two minutes old. A concurrent live turn receives `409 TURN_IN_PROGRESS`. Lease release is conditional on the timestamp acquired by that request so a reclaimed lease cannot be cleared by an older stream.

The agent loads at most the latest 20 persisted messages and injects a fresh database cart summary on every model iteration. It can execute at most six tool-call rounds. The eight tools share Zod schemas and service handlers with `/mcp`. Tool traces are persisted with assistant turns. Catalog descriptions sent back to the model are enclosed in `<data>` tags, and the system instruction treats those tags as untrusted data.

Chat uses a server-side OpenAI-compatible streaming API configuration (`LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY`). The browser never receives the provider key. SSE exposes `text`, `tool_call`, `usage`, and high-value `confirmation` events. Disconnects abort the upstream request; the lease is released in `finally`.

## Authentication and data handling

- REST endpoints, including `/api/chat`, accept a verified Bearer token or the `authToken` cookie. Standard signup/login cookies are `HttpOnly; SameSite=Lax; Secure`.
- `/mcp` accepts only `Authorization: Bearer <token>` and verifies it on every request. Each Streamable HTTP transport is fresh and has no shared MCP session ID.
- The web client holds its Bearer token only in React memory for the active tab; it does not persist tokens in `localStorage`.
- User IDs are derived from verified auth context, not request bodies or MCP tool arguments.
- Restaurant/dish alternatives use a strict allowlist; display labels are sanitized, raw descriptions are wrapped as untrusted data, and order snapshots contain only validated fields.
- The LLM only receives the minimum profile/cart facts needed for the live turn plus the user's own bounded conversation history. Configure the provider endpoint according to your organization's data-handling requirements.

## ETA and status

ETA responses always identify `eta_source`: `prep_plus_haversine`, `restaurant_estimate`, or `fallback_default`. Order tracking projects lifecycle status using PostgreSQL `NOW()` elapsed time rather than relying on a stale status field.

