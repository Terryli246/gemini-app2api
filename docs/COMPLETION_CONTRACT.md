# Completion and client-action contract

**Scope:** Ordinary generation paths (`POST /v1/chat/completions`, `POST /v1/responses`). Native search (`native_search: true`), admin management endpoints, and OAuth login paths have separately documented contracts in [API_SUPPORT.md](API_SUPPORT.md) and [ACCOUNT_LIFECYCLE.md](ACCOUNT_LIFECYCLE.md).

**Reading priority:** §0 defines the gateway's core client-usability policy and governs how interrupted partial output and zero-output terminal failures are delivered to OpenAI-compatible clients.

---

## 摘要（中文）

這份文件定義三件事：

1. **可觀測的「生成回合完成」標準** —— 不是「答案事實上一定正確」，而是閘道有明確證據確認上游生成正常終止、輸出通過工具與協定驗證，且交付過程沒有遺漏或覆寫衝突。
2. **失敗分類的兩個獨立維度** —— **責任歸屬（Responsibility）** 與 **客戶端下一步動作（Caller's next action）**。
3. **區分「上游生成恢復」與「下游相容交付」** —— 當上游在已產生可用內容後中斷時，保留已收到的回覆並平穩結束本輪交付，避免客戶端陷入自動重送整份歷史的死循環。

---

## 0. 核心相容原則：令客戶端可用，避免無限重送迴圈

### 背景與設計取捨

- 在實務 Agent 工具鏈（如 PI-Desktop、Codex CLI、Cursor、Cline）中，若將「上游中斷但已傳送大段可用回覆」一律以錯誤事件或裸斷線收尾，常見客戶端會丟棄已顯示的內容並自動重送整份長歷史，導致重複消耗額度與反覆失敗。
- 當 SSE 遇到可保留輸出的非硬中斷（例如已交付一個工具呼叫後，下一個工具呼叫因 `INVALID_TOOL_JSON` 被拒），而已交付至少 `2,048` UTF-8 bytes 的已驗證文字或一個已驗證工具呼叫，閘道可以用 qualified completion 保留已交付的內容：
  - **Chat SSE** 以 `finish_reason: "stop"`（或 `"tool_calls"`）搭配 `incomplete: true`、`incomplete_details` 及 `[DONE]` 結束本輪交付。
  - **Responses SSE** 先送出已交付項目的 `done` 事件，再送出 qualified `response.completed`，事件與 `response` 均帶 `incomplete: true`，且 `response` 帶 `incomplete_details` 及 `error: null`。
- **Qualified completion 只結束下游交付。** `incomplete` 標示上游生成未完整完成。閒置逾時及硬期限優先走 §5 的失敗規則，即使已交付的內容達到上述門檻。SSE headers 已送出時，兩條 API 分別送出 Chat `error`／Responses `response.failed`。若已驗證文字仍在緩衝區，且 SSE headers 未送出，輸出閒置逾時回 HTTP `504 NATIVE_TURN_TIMEOUT`。詳見 §5 的逐項依據。

### 必須維持的不變條件

1. **保留可用內容、停止自動重送：** 讓使用者留在原對話繼續下一輪操作，無須另開新 session。
2. **禁止退回無限重試陷阱：** 硬失敗會送出明確的錯誤事件。只要已交付文字或工具呼叫，閘道便停止重試該回合。
3. **嚴格區分文字保留與工具執行：** 可修訂的同 ID 工具草稿必須等到目前快照收到 model completion 並通過驗證才可交付。閒置逾時及硬期限一律扣起未確認草稿。已交付的工具呼叫只派發一次，逾時時禁止重播。詳見 §5 的工具處理及依據。
4. **日後任何替代方案的驗收門檻：** 必須以隔離測試與真實客戶端同時證明「已收到回覆保留、本輪結束不重送、原對話可繼續、未確認工具不誤執行」。

---

## 1. What "complete" means

A **generation turn** is unconditionally complete when the gateway has observed all three of the following (separate from the deliberate partial-output delivery policy in §0):

1. **Upstream termination evidence** — the upstream signalled an ordinary end of turn, and nothing observed on the transport or framing layer contradicts it.
2. **Output protocol validation passed** — the released text and any tool calls satisfy the declared contract (`validateToolCompletion`), with no truncated or malformed call released.
3. **No delivery conflict** — no rewrite of already-published text, no dropped bytes, and no unexplained sequence gap.

This is intentionally narrower than "the answer is factually correct" or "the user's business task is finished". In particular, the gateway never executes caller tools and does not verify what happens inside the caller's local environment after a `tool_calls` handoff.

## 2. Contract violations (separate from incompleteness)

Regardless of whether upstream generation succeeded or failed, the gateway must never:

1. instruct an automated caller to blindly retry the identical failed request as a recovery answer;
2. demand that the caller open a new conversation or session to clear a local lock;
3. fabricate `context_length_exceeded` or any token ceiling the gateway does not enforce;
4. shorten or summarize conversation history silently;
5. conceal interruption or claim verified upstream completion without evidence (the documented `incomplete: true` partial-delivery termination in §0 explicitly preserves interruption metadata);
6. report `finish_reason: "length"` for a transport EOF or reset;
7. release an incomplete or schema-invalid tool call for execution.

## 3. Two dimensions, not one

| Axis | Values |
|---|---|
| **Responsibility** | `gateway` · `caller-fixable request` · `operator` (account pool, credentials) · `terminal` |
| **Caller's next action** | **A** continue · **B** modify the request · **C** fix a specific precondition · **D** stop this turn |

Responsibility answers *who can fix the underlying cause*. Caller action answers *what this request's caller should do right now*. For an operator-owned failure (such as pool quota exhaustion or expired OAuth consent), the ordinary API caller's action is **D** — remediation belongs to the gateway operator, not the client loop.

## 4. The four caller-action classes

| Class | Action | Legitimate only when |
|---|---|---|
| **A · Continue** | Keep an accepted prefix and continue generation from it | A trustworthy retained prefix exists; the new task is explicitly scoped to the unfinished remainder; completed tool calls and side effects are not re-run; attempts, time, and progress are bounded; the failure condition has changed |
| **B · Modify input** | Change a named input dimension to fit an enforced limit | The limit is real and enforced by the gateway |
| **C · Fix a precondition** | Correct a caller credential, request format, model name, or missing tool result | The caller actually controls that field (operator-owned upstream credentials are **not** C for an API caller) |
| **D · Stop this turn** | End the current turn loop, keep or mark partial output per validity rules, and do not execute unconfirmed tools | Refusal, cancellation, operator-owned failure, or bounded internal recovery exhausted |

**D is a clean disposition, not a disguised retry.**

### Where A would degenerate into a prohibited retry

A continuation design is invalid whenever:

- no validated output exists and `"continue"` is merely appended;
- an unvalidated or conflicted prefix is replayed as ground truth;
- the identical payload is resent with no change in recovery state; or
- continuation attempts are unbounded.

## 5. What the caller receives

For ordinary `stream: true` requests, usable output or normal completion starts SSE. Chat may send HTTP `200` headers earlier with a comment-only keepalive, so check the actual header state. The table applies after any configured internal recovery. Use the first matching row. If a failure code is outside the generation contract (for example authentication, quota or admission), consult [API_SUPPORT.md](API_SUPPORT.md#streaming-and-correctness) and §6.

- A **qualified completion** requires a non-hard interruption eligible for partial delivery and already-delivered, verified output (`>= 2,048` UTF-8 bytes of text or at least one validated tool call). A recoverable tool-protocol error such as `INVALID_TOOL_JSON` is one example. Idle timeout, hard deadline, native reset or early close, invalid native response and a conflict over already-published content take the hard SSE failure branch. An upstream-unavailable error while a prefix is still held can also take that branch. See [`isHardStreamInterruption`](../src/gateway/output-recovery.mjs) and [`interrupt`](../src/gateway/response-delivery.mjs).
- **Timeout failure** on SSE is a Chat JSON data frame with `error.code: "NATIVE_TURN_TIMEOUT"` and `error.status: 504`, or a Responses `response.failed` with `response.status: "failed"`, `response.error.code: "NATIVE_TURN_TIMEOUT"` and `response.error.status: 504`. The stream ends without Chat `[DONE]` or Responses `response.completed`.
- **Terminal zero output** means zero deliverable text and zero eligible calls after a provider attempt and configured recovery, including turns that produced only a withheld tool draft. Its error fields are `code: "GENERATION_FAILED"`, `type: "server_error"`, `param: null` in JSON, `terminal: true`, `retryable: false`, `client_action: "stop_turn"`, and `upstream_code` / `upstream_status`. On timeout the upstream pair is `NATIVE_TURN_TIMEOUT` / `504`.
- **Incomplete JSON** means HTTP `200`, `X-Gemini-Incomplete: true`, `status: "incomplete"`, `incomplete_details: { reason: "upstream_interrupted", code: ... }` and `error` with the original failure code. Chat also sets `choices[0].finish_reason: null`.

The evidence column uses `review3/wire-matrix.json` keys and named scenarios from `review3/run-{wire,focused,contract,offline}/suite.log` or the docs verification `fix-doc-contract/suite.log`. `*` means `chat` and `responses`, and braces list alternatives. The source links above identify the dispatch rules for cases grouped in the same row.

| Final condition | Public result | Successful generation? | Tool handling | Evidence |
|---|---|---|---|---|
| SSE connection becomes unwritable before a terminal signal | Connection ends without a terminal event. Any status already sent stands. | No. Outcome unknown to the caller. | No further dispatch. An already received call can have side effects. | `run-focused/suite.log` · `SSE backpressure is bounded by writeTimeoutMs and AbortSignal, destroying stalled sockets and freeing active/inFlight slots` |
| `stream: true`, normal completion verified (§1) | HTTP `200`. Chat `finish_reason: "stop"` or `"tool_calls"` and `[DONE]`. Responses item `done` events and `response.completed` without an interruption marker. | Yes | Deliver validated calls once. For a same-ID revision, deliver only the completed final call with its ID and full arguments. | `*/sse/revised/end` |
| `stream: false`, normal completion verified (§1) | HTTP `200` JSON. Chat `finish_reason: "stop"` or `"tool_calls"`. Responses `status: "completed"`. | Yes | Same final-call validation and single delivery as SSE. | `*/json/revised/end` and `run-contract/suite.log` · `responses-delivery-offline.mjs` normal completion |
| `stream: true`, headers unsent, output idle timeout while verified text is held (short text or buffered structured output) | HTTP `504` JSON with `error.code: "NATIVE_TURN_TIMEOUT"`. | No | Discard held text and withhold any unconfirmed drafts. | `*/sse/{prefix,structured}/idle` and `run-focused/suite.log` · `post-output idle fails before and after SSE output is committed` |
| `stream: true`, headers sent, idle timeout or hard deadline with output delivered, or idle timeout with text still held after a keepalive | HTTP `200` with the **timeout failure** above. Already-delivered text is retained. Held text is discarded. | No | Withhold unconfirmed same-ID drafts. Preserve delivered calls without replay. Responses carries the same `call_id` in the failure output. | `*/sse/{text,append}/idle`, `*/sse/text-draft/{idle,deadline}`, `chat/sse/prefix/keepalive` and `run-focused/suite.log` · `post-tool idle keeps one already delivered append-only call and prevents replay` |
| `stream: true`, Chat comment-only keepalive has sent headers, then an allowlisted terminal zero-output failure | HTTP `200`, one Chat SSE `error` frame with terminal zero-output fields, no `[DONE]`. | No | No calls. Withhold any unconfirmed drafts. | `chat/sse/empty/keepalive` |
| No SSE headers sent (either streaming requested or `stream: false`), allowlisted terminal zero-output failure with no verified text held on output idle | HTTP `422` Chat or `400` Responses, `GENERATION_FAILED` JSON with the terminal zero-output fields and `X-Should-Retry: false`. No `choices` or `output`. | No | No calls. A pure same-ID draft, including a later unconfirmed revision after an earlier completion marker, is withheld. | `*/sse/empty/deadline`, `*/{sse,json}/draft/{idle,deadline}` and `run-wire/suite.log` · `*/{sse,json}/reopened/deadline` |
| `stream: false`, interruption leaves deliverable text and zero eligible calls | **Incomplete JSON**. Chat retains text without `message.tool_calls`. Responses `output` contains only a `message` item. | No | Withhold the unconfirmed draft even when its arguments parse. | `*/json/{text,text-draft}/{idle,deadline}` and `fix-doc-contract/suite.log` · `JSON: incomplete timeout metadata` |
| `stream: false`, interruption leaves one or more eligible calls, with or without text | **Incomplete JSON**. Chat includes `message.tool_calls` and Responses includes the `function_call` items in `output`. | No | Deliver eligible calls once with their IDs and full arguments. Verified append-only calls and validated final revisions with current model completion qualify. Withhold unconfirmed drafts. | `*/json/append/{idle,deadline}`, `*/json/revised/deadline` and `run-focused/suite.log` · `buffered hard deadline keeps text and verified calls but discards revisable drafts` |
| `stream: true`, headers sent, any remaining hard interruption | HTTP `200` with Chat `error` or Responses `response.failed` and the original failure code and status in the error object. No success terminal. | No | Preserve delivered calls without replay. Withhold unconfirmed drafts and discard held fragments. | `run-focused/suite.log` · `revising already-published >2KB prose still fails closed with NON_MONOTONIC_NATIVE_RESPONSE` and `run-contract/suite.log` · `responses-delivery-offline.mjs` early-close and committed-tool scenarios |
| `stream: true`, eligible non-hard interruption, verified output meets the qualified completion gate | HTTP `200`. Chat sends `finish_reason: "stop"` or `"tool_calls"`, `incomplete: true` and `incomplete_details`, then `[DONE]`. Responses sends item `done` events then `response.completed` with `incomplete: true` on the event and `response`, plus `response.incomplete_details` and `response.error: null`. The details carry `reason: "upstream_interrupted"` and the original `code`. | No. Qualified delivery only. | Keep verified delivered calls. A rejected later call is withheld. | `run-focused/suite.log` · `multi-call partial failure matrix` (Gateway SSE A1), `run-contract/suite.log` · `responses-delivery-offline.mjs` valid call followed by `INVALID_TOOL_JSON`, `fix-doc-contract/suite.log` · `SSE: non-hard usable text` |
| `stream: true`, remaining non-hard interruption handled by SSE partial delivery without meeting the qualified completion gate | HTTP `200`. Chat sends `{ error, incomplete: true }` without `[DONE]`. Responses sends `response.incomplete` with the original `response.error` and `incomplete_details`. | No | Withhold unconfirmed calls. | `fix-doc-contract/suite.log` · `SSE: non-hard short output` |
| Remaining failures before SSE starts, or non-streaming failures without deliverable partial output | Applicable HTTP error and JSON body. For example, a native early close with a held short prefix returns HTTP `502 NATIVE_STREAM_CLOSED_EARLY` after recovery. | No | No call is dispatched from a held draft. | `run-contract/suite.log` · `zero-output-terminal-offline.mjs` held-prefix and exclusion scenarios |

Inspect the terminal event and interruption fields even when HTTP is `200`. Both the qualified SSE close and `200` with `status: "incomplete"` signal an interrupted generation. A missing SSE terminal signal leaves completion unknown.

## 6. Failure inventory: responsibility and caller action

The Status column lists internal failure status and, where applicable, the public zero-output terminal mapping (`Chat 422 / Responses 400`). Original upstream status and error codes remain preserved in `upstream_status` / `upstream_code` and admin attempt diagnostics.

| Failure family | Codes | Status | Responsibility | Caller action |
|---|---|---|---|---|
| Upstream early EOF / reset | `NATIVE_STREAM_CLOSED_EARLY`, `NATIVE_STREAM_RESET` | Internal `502`. Zero-output Chat `422` / Responses `400`. | gateway | **D**. Once SSE headers are sent, use the hard interruption result in §5. |
| Connection / stream failure | `NATIVE_CONNECTION_FAILED`, `NATIVE_STREAM_FAILED` | Internal `502` → zero-output Chat `422` / Responses `400` | gateway | **D** via `GENERATION_FAILED` |
| Upstream service unavailable | `NATIVE_UPSTREAM_UNAVAILABLE` | HTTP `503` before headers after recovery. If headers are sent, HTTP `200` with the applicable interruption event in §5. | operator / upstream | **D**. Bounded failover runs when configured with eligible accounts and uncommitted downstream headers. |
| Transport timeout | `NATIVE_TRANSPORT_TIMEOUT` → `NATIVE_TURN_TIMEOUT` | Internal `504`. See §5 for the public timeout outcome. | gateway | **D**. Retain only eligible output per §5. |
| Protocol abnormality | `NATIVE_HTTP_REJECTED`, `NATIVE_INVALID_STATUS`, `NATIVE_FRAME_REJECTED`, `NATIVE_READER_BUSY` | `502` | gateway | **D** |
| Deadline / turn timeout | `NATIVE_TURN_TIMEOUT` (internal `REQUEST_DEADLINE`) | Internal `504`. See §5 for HTTP `504`, SSE failure, incomplete JSON and the terminal zero-output mapping. | gateway | **D** · Stop this turn and retain only eligible output per §5. |
| Quota / rate | `NATIVE_QUOTA_EXHAUSTED`, `NATIVE_QUOTA_INSUFFICIENT`, `NATIVE_RATE_LIMITED` | `429` | **operator** | **D** — shared account pool quota, not the caller's own key |
| Upstream credential | `NATIVE_AUTH_FAILED` | `503` | operator | **D** |
| Upstream identity | `NATIVE_PERMISSION_OR_AUTH` | `403` | operator | **D** |
| Account needs login | `ACCOUNT_LOGIN_REQUIRED` | `401` | operator | **D** — distinct from `INVALID_API_KEY` |
| Token refresh | `OAUTH_REFRESH_FAILED` | `502` | operator | **D** |
| Upstream rejection / precondition | `NATIVE_AUTH_REJECTED`, `NATIVE_PERMISSION_REJECTED`, `NATIVE_PRECONDITION_REQUIRED` | `502` | operator | **D** |
| Non-monotonic response | `NON_MONOTONIC_NATIVE_RESPONSE` | HTTP `502` before headers if rejected. After SSE headers, HTTP `200` with a hard failure event. | gateway | Uncommitted same-ID revisions reconcile internally. Post-commit conflicts preserve delivered output with **D**. |
| Malformed native payload | `INVALID_NATIVE_RESPONSE`, `INVALID_NATIVE_EVENT`, `UNSUPPORTED_NATIVE_TOOL_EVENT` | `502` | gateway | **D** |
| Unproven completion | `INCOMPLETE_NATIVE_RESPONSE` | Internal `502`. Zero-output Chat `422` / Responses `400`. | gateway | **D**. See §5 for partial JSON and the hard SSE failure. |
| Empty / soft error | `EMPTY_NATIVE_RESPONSE` / `NATIVE_SOFT_ERROR_RESPONSE` | Empty zero-output → Chat `422` / Responses `400`; soft-error `502` / partial | gateway | **D** |
| Model / mode mismatch | `MODEL_DOWNGRADE_REJECTED`, `MISSING_NATIVE_MODE_EVIDENCE` | `502` | gateway | **D** — no silent model downgrade |
| Output / wire limits | `NATIVE_RESPONSE_LIMIT`, `NATIVE_RECEIVE_LIMIT`, `RESPONSE_TOO_LARGE` | `502` | gateway | **D** — output bounds, not caller input bounds |
| Generated tool-call defects | `MALFORMED_TOOL_CALL`, `INVALID_TOOL_JSON`, `TRUNCATED_TOOL_CALL`, `UNDECLARED_TOOL`, `TOOL_ARGUMENT_SCHEMA_MISMATCH`, `TOOL_SIZE_LIMIT` (generation side), `PARALLEL_TOOL_CALLS_DISABLED` | `502` | gateway | **D** — callers must never repair model-generated tool JSON |
| Delivery state | `OUTPUT_ALREADY_FINISHED`, `OUTPUT_ALREADY_STARTED`, `SPLITTER_CLOSED` | `502` | gateway | **D** |
| Refusal | `NATIVE_RESPONSE_REFUSED` | `422` | terminal | **D** — surface refusal without retrying around it |
| Unsupported output shape | `NATIVE_OUTPUT_NOT_TEXT`, `NATIVE_ASYNC_RESPONSE_UNSUPPORTED` | `422` | gateway | **D** |
| Unsupported thinking level | `NATIVE_DEEP_THINK_UNSUPPORTED`, `CONFLICTING_THINKING_SETTINGS` | `422` / `400` | caller | **C** — select a supported synchronous level (`0`, `1`, `2`, `4`) |
| Pool / local capacity | `NO_AVAILABLE_ACCOUNTS`, `SESSION_CAPACITY` | `503` | operator | **D** |
| Local saturation | `GATEWAY_BUSY` | `429` | operator | **D** |
| Resumption cache | `RESUMABLE_REQUEST_CAPACITY`, `RESUMABLE_CACHE_LIMIT`, `RESUMABLE_OUTPUT_LIMIT` | `503` / `502` | gateway | **D** |
| Image fetch (runtime) | `IMAGE_DOWNLOAD_FAILED`, `IMAGE_DOWNLOAD_HTTP_ERROR`, `IMAGE_DOWNLOAD_TIMEOUT`, `IMAGE_DOWNLOAD_ABORTED` | `502` / `504` / `499` | gateway or caller | **D**, or **C** when the caller-supplied image URL is broken |
| Image upload (runtime) | `NATIVE_IMAGE_UPLOAD_*`, `INVALID_NATIVE_IMAGE_UPLOAD` | `502` / `403` / `429` / `504` | gateway / operator | **D** |
| Cancellation | `REQUEST_CANCELLED`, `NATIVE_TURN_ABORTED` | `499` | caller or server | **D** |
| Unclassified | `NATIVE_TURN_FAILED`, `INTERNAL_ERROR` | `502` / `500` | gateway | **D** |
| Caller input too large | `REQUEST_TOO_LARGE`, `PROMPT_TOO_LARGE`, `PROMPT_SIZE_LIMIT`, `IMAGE_COUNT_EXCEEDED`, `IMAGE_TOO_LARGE`, `IMAGES_TOO_LARGE`, `IMAGE_DIMENSIONS_TOO_LARGE`, `TOOL_SIZE_LIMIT` (declaration side) | `413` / `400` | caller | **B** |
| Caller request invalid | `INVALID_API_KEY`, `INVALID_JSON`, `JSON_CONTENT_TYPE_REQUIRED`, `PENDING_TOOL_CALLS`, `INVALID_TOOL_RESULT`, `INVALID_INPUT_STATUS`, schema/parameter validation errors | `400` / `401` / `415` | caller | **C** |
| Policy refusal at entry | `REMOTE_IMAGES_DISABLED` | `403` | caller | **C** — inline as a `data:` URL or ask the operator to enable remote image fetching |

## 7. Known boundaries and limitations

1. **No server-side continuation checkpoint (Class A).** `request-resumption` shares an in-flight or recently completed identical response (`< 400` and complete); interrupted or failed responses are evicted rather than continued from a model KV checkpoint.
2. **Partial history replay scope.** Explicit `status: "incomplete"` Responses items are rejected if replayed verbatim as unsettled items, whereas qualified delivery-completed partial turns can remain in ordinary client threads without forcing a new session.
3. **Tool call / result pairing is strictly enforced.** `PENDING_TOOL_CALLS` rejects turns where assistant tool calls lack matching tool results (`src/openai-contract.mjs`). Truncated tool fences are never emitted as executable calls.
4. **`finish_reason: "length"` is never synthesized for transport interruptions.** Because the gateway enforces byte/structural bounds rather than an output-token cap, an unexpected upstream EOF is never mislabelled as a token-limit stop.
5. **Structured size-limit fields are minimal.** While `GENERATION_FAILED` carries machine-readable `terminal`, `retryable`, `client_action`, and `upstream_code`, input-size errors (`400` / `413`) currently report fixed error codes without uniform `{ scope, unit, maximum, actual }` metadata.
6. **Already-committed revisions cannot be retracted.** Same-ID upstream revisions before any bytes or tool calls are committed downstream reconcile atomically in memory. A conflicting revision after downstream output was flushed preserves the delivered prefix and takes the hard SSE failure path with `NON_MONOTONIC_NATIVE_RESPONSE` (see §5).
7. **`maxPromptBytes` measures the raw UTF-8 HTTP request body** (including JSON syntax and escaping), not tokenized prompt length. It is optional and `0` (disabled) by default.
8. **Client SDK retry loops remain client-controlled.** HTTP status codes and `X-Should-Retry: false` are chosen for compatibility with tested OpenAI SDKs and coding agents, but custom callers with aggressive retry middleware should inspect `error.code === "GENERATION_FAILED"` and `incomplete: true`.
