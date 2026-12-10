# Assist MCP profile and strict-grammar-safe tool schemas

Status: implemented on branch `feat/assist-mcp-profile`, 2026-12-10.
Acceptance 1 (unit tests) and 2 (live vLLM check) pass. Acceptance 3 (Home
Assistant reconfiguration and test sentences) is pending until deployment.

## Problem

The Home Assistant voice/chat assistant "Grocy-mealie-sync" (Assist pipeline
with a local LLM agent: vLLM/HyperQwen, Qwen3.8-27B, through the
`local_openai` custom integration) fails on **every** request, even "Hoi", with
`API server returned an error`. Home Assistant logs
`openai.APIError: Invalid grammar specification: 'triggers'`.

Root cause, reproduced against vLLM on 2026-12-10:

1. `/api/mcp` exposes 98 tools. 34 of them contain an exclusive numeric bound
   (Zod `.positive()`, `.gt()`, `.lt()`, `.negative()`), which the MCP server
   publishes correctly as `"exclusiveMinimum": 0`.
2. Home Assistant converts MCP schemas with `probatio` (`from_openapi`), and
   `local_openai` renders them back with `to_openapi`, whose default is
   OpenAPI 3.0. That becomes `"minimum": 0, "exclusiveMinimum": true`.
3. vLLM runs with `--tool-strict-level parameter`, so it compiles every tool's
   argument schema into an xgrammar grammar. xgrammar rejects the boolean
   `exclusiveMinimum` and the whole request fails before generation (about 60 ms).

A single test tool with `{"type":"integer","minimum":0,"exclusiveMinimum":true}`
reproduces the exact error. The raw 98 tools sent directly to vLLM work. Regex
patterns with `\p{…}` or lookaheads trigger the same error; the current
patterns (dates, `^[a-f0-9]{64}$`) are fine.

Separately, 98 tools is too many for a voice assistant on a 27B local model:
thousands of prompt tokens on every turn and worse tool selection.

## Scope

### Part 1: no exclusive bounds in published tool schemas

- Replace every exclusive bound in `src/mcp/**` (36 occurrences: `schemas.ts`,
  `tools/{catalog,conversions,inventory,mappings,products,shopping,shop,units}.ts`).
  - Integer IDs/counts: `.int().positive()` → `.int().min(1)` (same meaning).
  - Non-integer values that must be > 0 (amounts, `factor`, …): an inclusive
    schema bound plus validation that keeps the current behaviour, for example
    `.min(0).refine((v) => v > 0, 'Must be greater than 0')`. The refinement is
    not visible in JSON Schema, so the published schema stays inclusive while
    the input check stays strict. Use a shared helper in `schemas.ts`.
- Add a test that runs `tools/list` on a fully registered server and fails if
  any input schema contains `exclusiveMinimum` or `exclusiveMaximum`, so this
  does not come back.
- Keep the error messages and behaviour of the existing tools unchanged.

### Part 2: `assist` profile with a small tool set

A second MCP endpoint, **`/api/mcp/assist`**, for voice/chat assistants. The
existing `/api/mcp` stays unchanged (full set, for Claude Code and similar
clients).

Directly exposed tools (15), covering shopping, stock, new products and
linking Grocy ↔ Mealie:

| Area | Tools |
|---|---|
| Shopping list | `shopping.list_items`, `shopping.add_item`, `shopping.remove_item`, `shopping.set_checked`, `shopping.update_quantity` |
| Stock | `inventory.get_stock`, `inventory.add_stock`, `inventory.consume_stock`, `inventory.list_low_stock` |
| Products | `products.search`, `products.get_overview`, `products.check_duplicates`, `products.create_in_both` |
| Linking | `mappings.suggest_products`, `mappings.upsert_product` |

Plus two meta tools for the long tail (the remaining 83 tools):

- `tools.search`: input `{ query: string, limit?: integer }`; returns matching
  hidden tools with `name`, `description` and their JSON input schema. Simple
  case-insensitive matching on name + description is enough.
- `tools.call`: input `{ name: string, arguments: object }`; looks up the
  registered tool, validates `arguments` with that tool's own Zod schema
  (same errors as a direct call) and runs the same handler, including the
  history wrapping. Unknown names and profile tools return a clear error
  ("call it directly").

Design notes:

- Profile is a parameter of `createGrocyMealieSyncMcpServer` /
  `createMcpHttpHandler` (for example `{ profile: 'full' | 'assist' }`),
  chosen per endpoint; one session keeps its profile. No duplicate tool
  registration code: register everything as today, then hide non-profile
  tools for `assist` (the SDK's `RegisteredTool.disable()`), and let the
  meta tools reach the hidden ones.
- `tools.call` arguments are not grammar-constrained (generic object), so the
  model can make argument errors there; that is acceptable for rare actions.
  The 15 direct tools keep full schema enforcement.
- Check that `tools.call`'s own schema (`z.record(...)` → `propertyNames` +
  `additionalProperties`) survives the Home Assistant round trip and vLLM; this
  form was tested OK on 2026-12-10.
- Short descriptions on the 15 tools matter more than on the full set: review
  them for voice use (what to call for "zet melk op de lijst", "hebben we nog
  eieren", "voeg product X toe", "koppel X aan Y").
- Resources and prompts: the assist profile does not need them; leave them out
  unless that is more work than keeping them.
- Document the endpoint in `README.md` (MCP section) and `docs/MCP-SPEC.md`.

## Acceptance

1. Unit tests: profile tool list (exactly 15 + 2), `tools.search` results,
   `tools.call` validation/errors/history, the no-exclusive-bounds test,
   existing MCP tests green. `npm run typecheck`, `npm test`.
2. Live check against vLLM (`http://llm.it-joost.jvn/v1/chat/completions`,
   model `qwen3.8-27b`): send the tool list of both endpoints, converted to
   OpenAI tools, with the OpenAPI 3.0 rendering (`minimum` +
   `exclusiveMinimum: true` style); no `Invalid grammar specification` error.
3. After deployment, in Home Assistant (done from the home-assistant workspace,
   via the HA MCP tools, with the user's approval):
   - The MCP config entry "grocy-mealie-sync" cannot be reconfigured
     (`supports_reconfigure: false`): remove it and add it again with
     `https://gm-sync.it-joost.jvn/api/mcp/assist`. The tool-provider id
     (`mcp-<entry_id>`) changes, so select the new one again in the
     "Local LLM Server: qwen3.8-27b AI Agent" conversation subentry used by
     the "Grocy-mealie-sync" pipeline (keep `assist` selected too).
   - Test sentences through that pipeline: "Hoi", "Wat staat er op de
     boodschappenlijst?", "Zet melk op de boodschappenlijst", "Hoeveel eieren
     hebben we nog?", "Voeg een nieuw product … toe", "Koppel het Grocy-product
     … aan het Mealie-ingrediënt …", and one long-tail action through
     `tools.search`/`tools.call` (for example "Welke opslaglocaties zijn er?").

## Release

Follow `AGENTS.md`: a pre-release tag to test the image on real data, then the
normal release prep. Part 1 alone already fixes the error for `/api/mcp`;
ship it in the same release.
