# Twiggy Genie

Twiggy Genie is a personalized food-ordering assistant built with TypeScript, Node.js, Express, PostgreSQL, Prisma, a React/Vite web app, and a stateless Streamable HTTP MCP endpoint.

## Requirements

- Node.js 20+
- PostgreSQL (Neon or Supabase are supported)
- An OpenAI-compatible chat-completions API for streaming chat and live M6 evaluations

## Configure and run

Install dependencies and configure these environment variables in `.env`:

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `DATABASE_URL` | Yes | — | PostgreSQL connection string used by Prisma |
| `JWT_SECRET` | Production | Development-only value | Secret used to sign auth tokens; set a unique strong value |
| `PORT` | No | `3000` | Express API port |
| `LLM_API_KEY` | For chat/evals | — | Server-side provider key; never put it in `web/` |
| `LLM_BASE_URL` | No | `https://api.openai.com/v1` | OpenAI-compatible API base URL |
| `LLM_MODEL` | No | `gpt-4o-mini` | Model name used by chat and eval |
| `VITE_API_TARGET` | No | `http://localhost:3000` | API origin proxied by the Vite development server |
| `EVAL_BASE_URL` | No | `http://localhost:3000` | Running API origin used by `npm run eval:m6` |

Initialize the database and seed the catalog:

```powershell
npm install
npm run prisma:generate
npm run prisma:migrate
npm run prisma:seed
```

Run the API and web app in separate terminals:

```powershell
npm run dev
npm run web:dev
```

Open the Vite URL printed in the terminal (normally `http://localhost:5173`). The browser can sign up or log in using the standard `POST /api/auth/signup` and `POST /api/auth/login` routes. In addition to the secure HttpOnly cookie, the app keeps the returned Bearer token in memory only for this tab. The API sets `Secure` cookies; use HTTPS when relying on cookie authentication outside local development.

The production frontend bundle is built with `npm run web:build`. The API and frontend are deployed as separate web services or served behind a reverse proxy that routes `/api/*` and `/mcp` to Node and the app root to the Vite output.

## REST and MCP

- `POST /api/eval/token` creates a fresh isolated user for each call. Example:

  ```powershell
  Invoke-RestMethod -Method Post http://localhost:3000/api/eval/token `
    -ContentType 'application/json' `
    -Body '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":1000}'
  ```

- `GET /api/cart` returns the live cart; `DELETE /api/cart/items/:dishId` removes an item through the locked cart transaction.
- `POST /api/chat` streams SSE and accepts `{ "message": "...", "thread_id": "optional-existing-thread" }`. Authentication comes from a verified Bearer token or the secure HttpOnly cookie; caller-supplied user IDs are rejected.
- `POST /api/confirmations/:id/confirm-high-value` is the separate, authenticated out-of-band consent action.
- `/mcp` is stateless and Bearer-only. It exposes `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, and `cancel_order`.

Headless MCP clients do not have a separate UI channel to confirm orders above ₹2,000. They cannot self-confirm those orders and will fail closed until an authenticated out-of-band client confirms the pending confirmation.

## Validation

```powershell
npm run build
npm run web:check
npm run web:build
npm test
```

`npm test` contains deterministic Vitest/database/API/MCP checks. Live LLM evaluations are deliberately outside Vitest.

## Standalone M6 evaluation

Start the API, seed the database, and configure `LLM_API_KEY`. Then run:

```powershell
$env:EVAL_BASE_URL = 'http://localhost:3000'
npm run eval:m6
```

The runner sends the 40 cases in `data/intents.json` through fresh `/api/eval/token` users and the streamed `/api/chat` endpoint. It writes `eval-results.json` and `eval-results.md`, then replaces the marked M6 results table below. Cost is calculated only from API-reported input, cached-input, and output token counts using the single `MODEL_PRICING_PER_1M_TOKENS` table in `scripts/eval-m6.ts`; the Gemini entries use public Standard-tier rates. If token usage is unavailable or the model is not priced there, the runner reports cost as unavailable rather than estimating it from text length.

<!-- M6_EVAL_RESULTS_START -->
| Metric | Result |
| --- | --- |
| Task success rate | 40.0% |
| Constraint violations | 26 blocked (PASS); 0 leaked (FAIL) |
| Average tool calls per intent | 1.30 |
| Latency (avg / p95) | 6240 ms / 14564 ms |
| Estimated cost (USD) | Unavailable (missing exact usage or model pricing) |
<!-- M6_EVAL_RESULTS_END -->

See [ARCHITECTURE.md](./ARCHITECTURE.md) for locking, confirmation, chat lease, and security details.
