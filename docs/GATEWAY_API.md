# Gateway API — Integration Guide

Everything a service needs to call the 9Router gateway at `https://gateway.korsi.ai`.
Scope: the one model currently approved for use, `ag/gemini-3.8-flash`.

> Facts below are marked **Verified** (tested against the live gateway) or **Reported**
> (read from the gateway's model catalog, not measured). Do not treat Reported as a guarantee.

---

## 1. Quick start

| | |
|---|---|
| Base URL | `https://gateway.korsi.ai/v1` |
| Auth | `Authorization: Bearer <API_KEY>` |
| Format | OpenAI-compatible Chat Completions |
| Model | `ag/gemini-3.8-flash` |

```bash
curl https://gateway.korsi.ai/v1/chat/completions \
  -H "Authorization: Bearer $GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "ag/gemini-3.8-flash",
    "messages": [{"role": "user", "content": "Reply with exactly: pong"}],
    "max_tokens": 200
  }'
```

**Verified:** returns `200` and `pong` in about 3–4 seconds.

The API key is issued from the gateway dashboard. Keep it in an environment variable or secret
manager. Never commit it, log it, or put it in client-side code or URLs.

---

## 2. Endpoints

| Method | Path | Use |
|---|---|---|
| `GET` | `/v1/models` | List models and their reported limits |
| `POST` | `/v1/chat/completions` | Chat (OpenAI format) — **verified** |
| `POST` | `/v1/messages` | Anthropic-style format — exists, **not tested** |
| `POST` | `/v1/responses` | Responses-style format — exists, **not tested** |
| `POST` | `/v1/embeddings` | Text embeddings, model `paraphrase-multilingual-MiniLM-L12-v2` — **verified**, see §12 |
| `POST` | `/v1/images`, `/v1/audio`, `/v1/videos`, `/v1/search` | Exist on the server, **not tested**, not approved |

---

## 3. Request

Standard OpenAI Chat Completions body. Fields you will use:

| Field | Notes |
|---|---|
| `model` | `ag/gemini-3.8-flash` |
| `messages` | `system`, `user`, `assistant` roles |
| `max_tokens` | Cap on **output** tokens. Always set it. See §5 |
| `stream` | `true` for server-sent events. **Use it for anything long** (§6) |
| `stream_options` | `{"include_usage": true}` to get token counts in a stream |
| `tools` / `tool_choice` | Function calling. Reported as supported |
| image content parts | Reported as supported (vision) |

Thinking-effort variants exist as separate model ids: `ag/gemini-3.8-flash-low`,
`-medium`, `-high`. The plain id runs at `medium` (**Verified** in server logs). Higher effort
uses more reasoning tokens, which count against output and cost quota.

### Python

```python
import os
from openai import OpenAI

client = OpenAI(base_url="https://gateway.korsi.ai/v1", api_key=os.environ["GATEWAY_API_KEY"])

r = client.chat.completions.create(
    model="ag/gemini-3.8-flash",
    messages=[{"role": "user", "content": "Hello"}],
    max_tokens=1000,
)
print(r.choices[0].message.content, r.usage)
```

### Node

```js
import OpenAI from "openai";
const client = new OpenAI({
  baseURL: "https://gateway.korsi.ai/v1",
  apiKey: process.env.GATEWAY_API_KEY,
});
const r = await client.chat.completions.create({
  model: "ag/gemini-3.8-flash",
  messages: [{ role: "user", content: "Hello" }],
  max_tokens: 1000,
});
console.log(r.choices[0].message.content);
```

### Streaming

```python
stream = client.chat.completions.create(
    model="ag/gemini-3.8-flash",
    messages=[{"role": "user", "content": "Write a long report."}],
    max_tokens=8000,
    stream=True,
    stream_options={"include_usage": True},
)
for chunk in stream:
    if chunk.choices and chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="")
```

---

## 4. Response

```json
{
  "id": "chatcmpl-...",
  "object": "chat.completion",
  "model": "gemini-3.8-flash-n",
  "choices": [{"index": 0, "message": {"role": "assistant", "content": "pong"}, "finish_reason": "stop"}],
  "usage": {"prompt_tokens": 2006, "completion_tokens": 1, "total_tokens": 2007}
}
```

`finish_reason`: `stop` (finished normally), `length` (hit `max_tokens`, output is cut off),
`tool_calls`. The `model` field in the reply may differ from the id you sent. Do not match on it.

---

## 5. Token limits

| Limit | Value | Status |
|---|---|---|
| Context window (input + output together) | **1,048,576** tokens | **Verified.** The upstream rejected a 1,377,797-token request quoting exactly this number |
| Large input accepted | **1,021,511** prompt tokens returned `200` in 162 s | **Verified** (streaming call) |
| Max output per request | **65,536** tokens | **Reported** by `/v1/models`. The ceiling itself is **not measured** (see below) |
| `max_tokens` above 65,536 | `70000` was accepted with `200`, not rejected | **Verified**. The gateway does not validate it, so do not rely on an error to catch it |
| Request body size | **50 MB** (nginx) | Configured |

**Output length is decided by the model.** Asked for up to 32,768 and 70,000 tokens with
"keep writing, never stop" prompts, the model stopped by itself after **3,119** and
**5,299** tokens (`finish_reason: stop`). `max_tokens` is only a ceiling, not a target. A
reply long enough to hit the real maximum was never produced in testing.

Practical rules:

- **Hidden prompt overhead.** A one-word prompt was billed at about **2,000 prompt tokens**
  (**Verified**, 2,006 and 2,015 in two tests). Budget for it.
- **Input + `max_tokens` must fit inside the 1,048,576 window.** Reserve room for the reply.
- **Words are not tokens.** Random identifiers measured about **7 tokens per word**;
  normal English is closer to 1.3. Count tokens with `usage.prompt_tokens`, not word counts.
- **Reasoning tokens count as output.** With the default `medium` effort, a short answer can
  still spend 100+ tokens thinking (**Verified**: 100 reasoning tokens for a 1-token reply).
  Set `max_tokens` well above the visible answer you expect, or the reply may be empty or cut.
- **Output speed** is roughly 70 tokens per second (**Verified**: 3,934 tokens in 55 s).
  A 65k-token reply would take on the order of 15 minutes, so plan for streaming and long timeouts.

---

## 6. Long requests: always stream

**Verified failure mode.** A non-streaming request that took about 100 seconds was dropped
before the reply arrived. nginx logged `499` (client closed) with zero bytes sent, while the
gateway had finished the work. With a non-streaming call, no bytes flow until the whole reply
is ready, so any idle timeout on the path kills the connection.

Rules for services:

1. Use `"stream": true` for any request that could run longer than about 60 seconds.
2. Set the client's **read/idle timeout** above the longest gap you expect between chunks
   (300 s is a safe default), not a short total timeout.
3. Treat a dropped connection as a failure to retry, not as "no answer".
4. **Huge inputs are slow before the first token.** A ~1.02M-token prompt took **162 s** to
   answer a one-word reply (**Verified**, streaming). While the 2 queue slots are held for that
   long, other services wait. Send inputs this size rarely, and never in parallel.

---

## 7. Concurrency and the request queue

The gateway protects the single upstream Antigravity account with a queue (**Verified** in
`open-sse/services/requestGate.js` and logs):

| Setting | Value |
|---|---|
| Requests running at once | **2** (all clients combined, not per service) |
| Minimum spacing between request starts | 1 second |
| Max requests waiting | 50 |
| Max wait in queue | 180 seconds |

What this means for you:

- **All services share the same 2 slots.** A burst from one service delays every other service.
- A request that waits 180 s gets **HTTP 429** `rate_limit_exceeded` ("Request queue is busy")
  with a `Retry-After` header. When the queue is full you get the same 429.
- **Cap your own concurrency** to 1–2 in-flight requests per service, and queue the rest yourself.
- A slot is freed when a response finishes or the client disconnects. This was fixed in commit
  `f4f79a3`; before it, abandoned requests could hold slots for up to 15 minutes.
- If the upstream call is already running when a client disconnects, it still runs to the end.

### Per-consumer limits (keys made by the provisioning API)

A key that belongs to a provisioning **consumer** (§13) gets two extra limits on top of the shared
queue, so one Korsi instance cannot take every slot:

| Limit | Default | Meaning |
|---|---|---|
| `maxConcurrentRequests` | `max(1, global slots − 1)`, so **1** with today's 2 slots | Requests of this consumer running at once, across all its keys |
| `maxQueuedRequests` | `max(1, floor(max waiting / 5))`, so **10** with today's 50 | Requests of this consumer waiting in the queue |

- Set them per consumer with `limits` in `PUT /consumers/{externalId}` (§13). `null` means "use the
  default"; the default follows the queue settings, so it changes if the queue is reconfigured.
- **No head-of-line blocking.** When a slot frees, the gateway admits the **oldest waiting request
  whose consumer is under its cap**. A consumer at its cap waits, and requests from other
  consumers (and from keys without a consumer) go ahead of it.
- Over `maxQueuedRequests` → **HTTP 429** `rate_limit_exceeded` with `Retry-After`, at once,
  without waiting. The shared limits (50 waiting, 180 s) still apply and give the same 429.
- Keys without a consumer (dashboard keys, the CLI) are not limited per consumer: same behaviour as before.
- These limits apply only where the queue applies: chat, `/v1/responses`, `/v1/messages`
  and the Gemini `/v1beta` route when they go to a queued provider (Antigravity by default).
  **Embeddings are not limited per consumer**: `/v1/embeddings` has no gateway queue at all
  (the "own queue" in §12 is the embedding server's), and calls are short CPU work on the server.
- A slot is released exactly once on every way out: finished reply, finished stream, client
  disconnect (also mid-stream), upstream error, an exception, and the 15-minute safety limit.

---

## 8. Errors

| HTTP | Meaning | What to do |
|---|---|---|
| `400` | Bad request, e.g. input over 1,048,576 tokens (message quotes the count) | Shorten the input. Do not retry unchanged |
| `401` | Missing or wrong API key | Check the key. Do not retry |
| `429` | Queue busy or provider rate limit | Wait for `Retry-After`, then retry with backoff |
| `503` | Upstream provider error passed through, e.g. a `404 NOT_FOUND` for a model your account cannot use | Retry once; if it persists, switch model or alert the owner |
| `499` (nginx log) | Client closed the connection | Raise your idle timeout; use streaming |
| network error / timeout | Dropped connection | Retry with backoff, preferably streaming |

Failed models are put on a short cooldown (the `reset after ~2m` seen in errors), so
retrying the same failing model immediately will not help.

**Retry policy to implement:** retry `429`, `503`, and network errors up to 3 times with
exponential backoff (2 s, 4 s, 8 s) plus jitter, honoring `Retry-After`. Never retry `400`/`401`.

---

## 9. Reliability notes

- **Only `ag/gemini-3.8-flash` is approved.** Of four models tried, three (`gemini-4-carbon-low`,
  `gemini-3.1-pro-low`, `claude-sonnet-5-5`) returned an upstream 404 on the account in use,
  while `gemini-3.8-flash` worked. The model list shows models the account may not be able to
  call. Do not assume a listed model works.
- **Provider session.** The gateway depends on a Google Antigravity login. If it expires, calls
  fail until the owner re-authenticates in the dashboard. The gateway refreshes tokens
  automatically in the background.
- **Quota is shared and limited by the upstream account**, not by this gateway. Heavy use can
  trigger provider 429s or cooldowns at any time.
- **No SLA.** Single server, single upstream account, no failover.

---

## 10. Security

- Use a **separate API key per service** so one can be revoked without affecting the others.
- Send the key only over HTTPS, only in the `Authorization` header.
- Never log request headers. Never put the key in a URL.
- Rotate any key that has been pasted into chat, tickets or logs.
- The gateway holds the upstream Google credentials. Services never see or need them.
- Do not send secrets or personal data in prompts unless the data is allowed to go to the
  upstream provider.

---

## 11. Pre-launch checklist for a new service

- [ ] Own API key created, stored in a secret manager
- [ ] Model set to `ag/gemini-3.8-flash`
- [ ] `max_tokens` set on every call, with room for reasoning tokens
- [ ] `stream: true` for long outputs, idle timeout of at least 300 s
- [ ] At most 1–2 requests in flight, extra requests queued client-side
- [ ] Retries on 429/503/network errors with backoff and jitter
- [ ] Input size checked against the 1,048,576-token window (plus ~2,000 overhead)
- [ ] Alerting on repeated 429/503 responses
- [ ] Smoke test: the `pong` call in §1 returns 200

---

## 12. Embeddings

A multilingual embedding model is served by default on the same gateway, with the same API key.

| | |
|---|---|
| Endpoint | `POST https://gateway.korsi.ai/v1/embeddings` |
| Model | `paraphrase-multilingual-MiniLM-L12-v2` (use this exact name) |
| Output | **384**-dimension vectors (**Verified**) |
| Languages | Multilingual, including Persian and English. **Verified:** "hello world" and its Persian translation scored 0.965 cosine similarity; unrelated sentences scored near 0 |
| Auth | Same `Authorization: Bearer <API_KEY>`. No key returns `401` (**Verified**) |

```bash
curl https://gateway.korsi.ai/v1/embeddings \
  -H "Authorization: Bearer $GATEWAY_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "paraphrase-multilingual-MiniLM-L12-v2", "input": ["سلام دنیا", "hello world"]}'
```

`input` can be a string or a list of strings. The reply is the standard OpenAI shape:
`data[i].embedding` is the vector, and `usage.prompt_tokens` counts input tokens.

```python
r = client.embeddings.create(model="paraphrase-multilingual-MiniLM-L12-v2",
                             input=["سلام دنیا", "hello world"])
vectors = [d.embedding for d in r.data]   # list of 384-float lists
```

Notes for services:

- **Use cosine similarity** to compare vectors, and store the dimension (384) in your index.
  Never mix vectors from different models in one index.
- **Keep texts short.** This model was trained on sentence-length text (about 128 tokens).
  Longer input is accepted but the quality of the vector drops, so split long documents into chunks.
- **Cold start.** The model runs on the server's CPU. The first call after a restart took
  **~15 s**; later calls took about 2 s (**Verified**). Retry on a timeout.
- **Own queue.** Embedding calls do not use the 2-slot chat queue or the per-consumer limits from §7, but they share
  the server's CPU, so send large batches in moderate pieces (tens of texts, not thousands).
- **Not tested:** the maximum batch size, the maximum text length, and throughput under load.
- The embedding server is not reachable from outside. All access goes through the gateway.

---

## 13. Provisioning API (control plane only)

For the Korsi control plane, not for services. It creates a **consumer** per Korsi instance and
issues, lists and revokes that consumer's API keys, so no one needs the dashboard.

**It is off by default.** While `PROVISIONING_TOKEN_SHA256` is empty on the server, every
`/api/provisioning/*` path answers `404`.

**Turn it on** (on your own machine, never on the server):

```bash
TOKEN=$(openssl rand -hex 32)                      # keep: this is the control plane's secret
printf %s "$TOKEN" | shasum -a 256 | cut -d' ' -f1  # put THIS hash in the server's .env
```

Set `PROVISIONING_TOKEN_SHA256=<hash>` in the server's `.env`, restart the app, then check
`GET /api/provisioning/v1/whoami` returns `200`.

**Auth:** only `Authorization: Bearer <TOKEN>`. A dashboard cookie, the CLI token, `x-api-key`,
`?key=` and "local request" are all refused. A wrong token gets `401`; repeated wrong tokens
from one address get `429` (a correct token is never throttled).

```bash
B=https://gateway.korsi.ai/api/provisioning/v1; H="Authorization: Bearer $TOKEN"
curl -H "$H" $B/whoami
curl -X PUT  -H "$H" -H 'content-type: application/json' $B/consumers/inst-1 \
  -d '{"displayName":"Korsi demo","allowModels":["ag/gemini-3.8-flash"],"reason":"deploy"}'
curl -X POST -H "$H" -H 'content-type: application/json' $B/consumers/inst-1/keys \
  -d '{"label":"korsi-op:3f2a","reason":"deploy"}'          # the full key is in THIS reply only
curl -H "$H" $B/consumers/inst-1/keys                        # never shows a full key
curl -X POST -H "$H" -H 'content-type: application/json' $B/consumers/inst-1/keys/<keyId>/revoke -d '{"reason":"rotated"}'
curl -X DELETE -H "$H" "$B/consumers/inst-1?reason=instance%20removed"   # revokes every key
```

| Call | Result |
|---|---|
| `PUT /consumers/{externalId}` | `201` created, `200` updated or unchanged. Idempotent. `409 consumer_disabled` if it was deleted |
| `POST /consumers/{externalId}/keys` | `201` with the key. **Not** idempotent. `404` unknown consumer, `409` disabled, `422` over 100 active keys |
| `GET /consumers/{externalId}/keys` | `200 {keys:[{id,label,keyPrefix,isActive,createdAt,revokedAt}]}` |
| `POST …/keys/{keyId}/revoke` | `200`, idempotent (keeps the first `revokedAt`). `404` if the key is not this consumer's |
| `DELETE /consumers/{externalId}` | `200 {externalId,disabledAt,revokedKeys}`, idempotent. `404` if it never existed |
| `GET /consumers/{externalId}/usage?from=&to=` | `200` usage report (below). `404` unknown consumer. A disabled consumer still reports |
| `GET /whoami` | `200 {service,contract,version,keySecretConfigured}` |

Errors are `{"error":"…","code":"…"}` with `unauthorized` 401, `not_found` 404,
`consumer_disabled` 409, `invalid_request` 422, `rate_limited` 429, `internal_error` 500.

Rules worth knowing:

- **`externalId`**: 1–128 characters, letters, digits and `. _ : -`, starting with a letter or digit.
- **Unknown fields are rejected (`422`)**, so a typo like `allowModel` cannot silently leave a key unrestricted.
- **`allowModels`**: leaving it out of a later `PUT` keeps the stored list. `[]` means "no restriction".
  Changing it updates the model access of every live key of that consumer in the same step.
- **A revoked key stays revoked.** The dashboard cannot re-activate it, and deleting it there only revokes it.
- **Recovering after a crash:** if the control plane minted a key but died before saving it, list the
  keys, revoke any whose `label` carries that operation's id and that the control plane did not record,
  then mint a new one. `label` is stored and returned exactly as sent.
- Every change is written to an audit table in the same transaction. It never holds a token or a key.
- Keys made this way appear in the dashboard as `korsi:<externalId>:<label>`.
- **`limits`** (optional, in `PUT`): `{"maxConcurrentRequests": 1, "maxQueuedRequests": 10}`, each an
  integer 1–1000 or `null` (= the gateway default, see §7). Leaving `limits`, or one of its fields,
  out of a later `PUT` keeps the stored value. Every consumer response carries `limits`
  (`null` = default). Unknown fields inside `limits` are rejected.
- **Key format:** `sk-<machineId 16 hex>-<keyId>-<check 8 hex>`. New keys have a 32-hex `keyId`
  (128 bits from `crypto.randomBytes`); keys made before this change have a 6-character `keyId` and
  keep working. A key is valid because it is stored and active, not because of its shape, so treat
  the key as an opaque string.
- **`keySecretConfigured`** in `whoami` is `false` when the server runs without its own
  `API_KEY_SECRET` (it then uses a public built-in value for the key check digits). Keys still work;
  set the variable on the server. The value itself is never returned.

**Usage report:** `GET /consumers/{externalId}/usage?from=YYYY-MM-DD&to=YYYY-MM-DD`

```json
{ "externalId": "inst-1", "from": "2026-11-01", "to": "2026-11-29", "timezone": "UTC", "disabledAt": null,
  "totals":  { "requests": 12, "promptTokens": 9000, "completionTokens": 800, "cachedTokens": 0, "cost": 0 },
  "byModel": [ { "model": "gemini-3.8-flash", "provider": "antigravity", "requests": 12, "promptTokens": 9000, "completionTokens": 800, "cachedTokens": 0, "cost": 0 } ] }
```

- Days are UTC calendar days, both ends inclusive. No dates → the last 30 days up to today.
  `from` alone → `from` to today. `to` without `from`, a date that is not a real day, `to`
  before `from`, or more than 366 days → `422 invalid_request`.
- It adds up the usage of **every key the consumer ever had**, revoked keys included.
- What counts: each finished chat, streaming chat, `/v1/responses`, `/v1/messages` and embeddings
  call that reported token usage (one row in the usage log per call). Calls refused before reaching
  the provider (401, 403, 429 from the queue) and calls that failed upstream are not counted.
  A stream the client dropped before its last event is usually not counted, since the provider
  sends usage with the last event.
- `cost` is the gateway's own estimate from its pricing table; `0` when the model has no price set.

---

## 14. Not yet verified

- Maximum output actually achievable (reported 65,536). No test produced a reply that long.
- Tool calling, vision input and the `/v1/messages` and `/v1/responses` formats.
- Behavior of the `-low` / `-high` effort variants of `gemini-3.8-flash`.
