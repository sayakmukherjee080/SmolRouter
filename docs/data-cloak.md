# Data cloak

Data cloak detects sensitive values in prompts, replaces them with synthetic values before the request reaches an upstream provider, and restores the originals in the response. It is implemented in-process with no runtime dependency and configured per gateway token. The vault is created per request, held in memory, and discarded when the request ends.

## Modes

| Mode | Behaviour |
| :--- | :--- |
| `off` | No inspection. The default for every token. |
| `cloak` | Replace detected values with synthetics, forward the request, then restore originals in the response. |
| `block` | Reject the request with `403 data_cloak_blocked` when any selected category is detected. Nothing is forwarded. |

`blockCategories` can force a block for specific categories while the token stays in `cloak` mode. For example, cloak emails but always block private keys and cloud credentials.

## Categories

| Group | Detectors |
| :--- | :--- |
| `secrets` | PEM private keys, OpenAI, Anthropic, GitHub, Stripe, AWS, and Google API keys, JWTs, `Bearer`/`Basic` authorization values, and optional high-entropy tokens. |
| `credentials` | Database and broker DSNs, URL userinfo, and `*_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `*_DSN`, `DATABASE_URL`, and `CONNECTION_STRING` assignments. |
| `pii` | Email addresses, US and E.164 phone numbers, international phone numbers with separators, IPv4 and IPv6 addresses, MAC addresses, payment cards that pass the Luhn checksum, IBANs that pass mod-97, US SSNs, Aadhaar numbers that pass Verhoeff, Indian PANs and passport numbers, Bitcoin/Ethereum addresses, common person names (common first name, title, or person-verb/intro context), street addresses with common suffixes, PO boxes, and key-driven values. |

High-entropy detection is on by default. It scans tokens of 20 characters or more and flags them when their Shannon entropy meets the threshold (default `4.5` bits per character). UUIDs and common hexadecimal digests are skipped. Disable it per token when it produces false positives on base64 payloads or minified code.

## What is inspected

- `messages[].content`, as a string or as an array of text parts.
- `messages[].tool_calls[].function.arguments` and the legacy `function_call.arguments`, as strings or objects.
- `prompt` and `input`; `input` items may be strings or Responses API message objects.
- `system`, `user`, `metadata` string values, and `messages[].name`.
- `tools[].function.description`, `functions[].description`, and descriptive strings inside tool JSON schemas.
- Object values under sensitive keys such as `password`, `secret`, `token`, `api_key`, `authorization`, `cookie`, `email`, `phone`, `full_name`, `address`, `ssn`, `iban`, `cardnumber`, and `cvv`.

Image and audio bytes are not inspectable. An image URL that carries `user:password@` credentials fails closed instead of being forwarded. A synthetic for one value is reused everywhere it appears in the same request, so the model sees a consistent identity.

## Configuration

Configure per gateway key in **Tokens → Cloak**, or through the admin API:

```bash
curl -X PATCH https://your-host/api/v1/tokens/12 \
  -H "Content-Type: application/json" \
  -H "X-CSRF-Token: YOUR_CSRF_TOKEN" \
  -H "Cookie: smolrouter_session=YOUR_SESSION" \
  -d '{
    "dataCloak": {
      "mode": "cloak",
      "categories": ["secrets", "credentials", "pii"],
      "blockCategories": [],
      "entropy": true,
      "entropyThreshold": 4.5,
      "decode": false,
      "customRules": [],
      "allowlist": []
    }
  }'
```

Set `"dataCloak": null` to disable. The policy applies to every model the token can access; model aliases stay routing-only. `dataCloak` is included in config export and import.

| Field | Type | Default | Notes |
| :--- | :--- | :--- | :--- |
| `mode` | string | `off` | `off`, `cloak`, or `block`. |
| `categories` | string[] | all three | Must be non-empty when the mode is not `off`. |
| `blockCategories` | string[] | `[]` | Must be a subset of `categories`. |
| `entropy` | boolean | `true` | Enables high-entropy scanning. |
| `entropyThreshold` | number | `4.5` | Between `3` and `8` bits per character. |
| `decode` | boolean | `false` | Decodes URL, base64, HTML-entity, NFKC/full-width, zero-width, and common Latin-lookalike/Cyrillic homoglyph variants up to 4 KB before detection. |
| `customRules` | object[] | `[]` | Up to 20 rules with `name`, `pattern`, `group`, and optional `category`. Patterns are limited to 500 characters. |
| `allowlist` | string[] | `[]` | Up to 100 exact values that are never cloaked. |

## Key-driven redaction

Object values under sensitive keys are cloaked even when the value has no recognisable format. For example, `{"password":"hunter2"}`, `{"api_key":"abc123"}`, or `{"email":"alice"}` are replaced with synthetics. This covers `metadata`, object-form tool arguments, and any object walked as part of the prompt.

## Strict decode

With `decode: true`, the engine decodes URL-encoded and base64 strings up to 4 KB, runs the normal detectors on the decoded text, and replaces the whole encoded string when a secret is found. This catches secrets hidden from plain-text detection. It is off by default because it adds CPU and can over-cloak an encoded payload.

## Custom rules and allowlist

`customRules` adds up to 20 project-specific patterns. Each rule has a `name`, a JavaScript-compatible `pattern`, a `group` (`secrets`, `credentials`, or `pii`), and an optional `category` used in telemetry. Rules are validated at save time.

`allowlist` suppresses exact values that would otherwise be detected, such as a test card or a known placeholder. It is checked after detection and before replacement.

## Response handling

- **Non-streaming JSON** is buffered, parsed, restored recursively in every string value, and re-serialised. The `content-length` header is dropped because it no longer matches.
- **Server-sent events** are restored line by line as they stream. Content, reasoning, and tool-call argument deltas that begin a synthetic are carried into the next delta; a stream that ends with an incomplete synthetic fails closed.
- **Any other content type** fails closed with `502 data_cloak_unsupported_response`, because the gateway cannot prove the body was restored.

Response headers:

- `X-Data-Cloak: cloak` when a request was cloaked.
- `X-Data-Cloak: blocked` on a policy rejection.
- `X-Data-Cloak: failed` when restoration could not complete.

Cloaked requests use the exact response cache and singleflight. The cache stores the already-restored body, and the key includes the token policy, so a policy change never reuses an old entry. Disable the model cache if restored content must not remain in memory.

## Limits

| Limit | Value | On exceed |
| :--- | :--- | :--- |
| Inspected text per string | 1 MB | `413 data_cloak_input_too_large` |
| Total scanned text per request | 4 MB | `413 data_cloak_scan_limit` |
| Detection wall time per request | 250 ms | `503 data_cloak_scan_timeout` |
| Restored response | 8 MB | `502 data_cloak_response_too_large` |
| Vault entries per request | 2,000 | `413 data_cloak_vault_limit` |

## Telemetry and metrics

Telemetry stores the number of cloaked values and a count per category, keyed to the token that made the request. It never stores the values, the synthetics, or the vault mapping. The attempt's `data_cloak_count` and `data_cloak_categories` columns are on the accepted attempt; blocked requests write one event with status `403`.

Prometheus families:

- `smolrouter_data_cloak_requests_total{outcome}` where outcome is `clean`, `cloaked`, `blocked`, or `error`.
- `smolrouter_data_cloak_entities_total{category}`.
- `smolrouter_data_cloak_scan_bytes_total` — prompt bytes inspected.
- `smolrouter_data_cloak_restore_failures_total` — responses that failed closed.
- `smolrouter_data_cloak_detection_seconds{outcome}` — detection duration histogram.

## Performance

Measured on Node 24.21.0, linux/arm64, with `node scripts/bench_data_cloak.js`:

| Request size | Clean | 1 secret | 100 secrets |
| :--- | ---: | ---: | ---: |
| 1 KB | 0.08 ms | 0.10 ms | 0.84 ms |
| 10 KB | 0.10 ms | 0.18 ms | 1.02 ms |
| 100 KB | 0.13 ms | 0.22 ms | 2.86 ms |
| 1 MB | 0.48 ms | 0.81 ms | 24.4 ms |

- Entropy scanning adds about 10 ms at 1 MB / 100 secrets; detector prechecks keep clean prose under 0.5 ms. The 100-secret 1 MB stress is within the calibrated 30 ms stress target; the 1 MB path with up to 10 secrets is 3.8 ms.
- Buffered restore is 0.17 ms at 10 KB and 1.43 ms at 100 KB, including the partial-synthetic check; an empty vault skips restore entirely.
- SSE restore is about 4.7 ms per 500 clean frames and 6.3 ms when 10% of frames contain a synthetic.
- The 4 MB / 250 ms scan cap bounds the worst case. A worker pool is not enabled because it would not reduce per-request latency for the common 1–10 KB path; it would only move the rare 1 MB / 100-secret cost off the event loop.
- Cross-request detection caching, a single-pass SSE transform, and trie restore are not enabled; the measured common path is already sub-millisecond and those options add retention or regression risk.

## Caveats

- Detection is pattern-based. Names and addresses use common first-name, title, person-verb/intro, street-suffix, and PO-box heuristics; uncommon names without those signals and non-street address formats can be missed. It is not a named-entity recogniser. Treat it as a guardrail, not a guarantee.
- A synthetic split across content or tool-call argument deltas is carried and restored; a stream ending in a partial synthetic fails closed.
- A synthetic that the model rewrites with inserted spaces, zero-width characters, or truncation is detected as a mangled synthetic and fails closed; the client receives a restoration error rather than a fake value. Exact full synthetics are still restored normally.
- The vault is per request. Across turns of a conversation, the same value receives a different synthetic. The model sees each turn independently.
- High-entropy detection can flag base64 payloads, hashes, and minified identifiers. Raise the threshold, allowlist the value, or disable entropy per token.
- A cloaked prompt differs from the real prompt, so provider prompt-cache hits drop for affected requests. TPS measurements are unaffected.
- The response cache stores restored bodies for cloaked requests when the model cache is enabled. Disable it if that retention is not acceptable.
- Turning cloak off for a token sends uncloaked content for that key. Only an admin can change the token policy; clients cannot override it.

## Security notes

- Original values exist only in process memory for the lifetime of the request.
- The vault is never written to SQLite, logs, telemetry, metrics, or audit rows.
- The engine uses `node:crypto` for salts and seeding and no network calls.
- The policy lives on the gateway token, not the model alias. A token with cloak off sends its prompts uncloaked.
- Block rules are the only hard guarantee: any detector error or unsupported response returns an error instead of forwarding uncloaked content.
