# Grocy-Mealie Sync - MCP Server Spec v0.2

> **Status**: DRAFT
> **Date**: 2026-03-28
> **Author**: Codex (draft), Joost (requirements)

---

## Shared conversion library extension

The shipped library exposes `conversions.library.list`,
`conversions.library.preview`, and `conversions.library.import`, plus
`gms://conversions/library` and `gms://conversions/installed` resources.
The list and preview operations are read-only. Import requires the complete
reviewed selection and its preview fingerprint; stale or blocked plans return
structured errors without starting writes. Partial imports return each completed
and failed step so a client can request a fresh preview before retrying.

The default target configures Mealie native `standardQuantity` / `standardUnit`,
Grocy conversions, and identity mappings between equivalent units. Mealie 3.13
or newer is required for the shared target; `target: "grocy"` leaves Mealie units
and mappings untouched. `units.create_mealie` and `units.update_mealie` also
accept the paired native standardization fields and preserve them during edits.
Existing `conversions.list`, `conversions.create`, and `conversions.delete`
remain available for custom global and product-specific definitions.

See [the conversion guide](conversions.md) for request examples, conflict
handling, and the distinction between native conversions and cross-system sync.

## Purpose

This document defines an MCP server for the existing Grocy-Mealie Sync project.

The server is meant to support **daily operational work** through MCP-capable clients such as Open WebUI or Claude Desktop, not generic app administration.

The core idea is:

- manage products across Grocy and Mealie
- manage mappings and unit alignment
- manage inventory and shelf-life related product settings in Grocy
- manage Mealie shopping list items for error correction and daily use
- explain sync and mapping behavior when things do not line up

This MCP server is not a generic Grocy MCP server and not a generic Mealie MCP server. It is an operational layer over the combined Grocy + Mealie + sync-app workflow.

---

## Product Positioning

### What this MCP server is for

- creating and maintaining products
- mapping products and units
- adjusting stock and minimum stock
- setting shelf-life related product defaults in Grocy
- adding and removing shopping list items in Mealie
- diagnosing mapping and sync outcomes

### What this MCP server is not for

- editing sync-app settings as a primary workflow
- manually triggering syncs as a primary workflow
- duplicating the sync-app behavior that already pushes low-stock products to Mealie
- broad Grocy administration such as locations, product groups, or barcode administration in v1
- creating new units in v1

---

## Development Approach

This MCP server is intended to be built with **TDD first**.

That means:

- every capability starts with a failing test
- business behavior is tested before the MCP transport wiring
- MCP handlers stay thin and mostly translate validated input into use-case calls
- service-level behavior carries the real logic and therefore the real test weight

### Test layers

1. **Unit tests** for pure helper logic, normalization, duplicate detection, and merge rules.
2. **Service tests** for operational use-cases such as product creation, stock mutation, mapping changes, and shopping-list updates.
3. **MCP contract tests** for tool/resource schemas, response envelopes, and error handling.
4. **Integration tests** for orchestration against mocked Grocy and Mealie clients.
5. **Selective end-to-end workflow tests** for the highest-risk daily flows.

### TDD quality gates

A capability is not considered complete until:

- the failing test was written first
- the happy path passes
- the main error paths pass
- duplicate prevention behavior is covered where relevant
- response shapes are stable and asserted

---

## Functional Scope

## Out of Scope for the First Core Release

- sync-app settings management
- sync triggering as a normal user workflow
- low-stock push-to-list logic that is already owned by the sync app
- broad Grocy admin outside product-related workflows
- bulk actions in the first core release

## Must

### Product Management

- Search products by name across Grocy, Mealie, and existing mappings.
- Return a combined product overview with the relevant state from all three perspectives.
- Create a new product in Grocy only.
- Create a new product in Mealie only.
- Create a new product in Grocy and Mealie in one operation.
- When creating in both systems, create the mapping immediately.
- Check for likely duplicates in both systems before creation.
- Update product details needed for daily product and inventory management.

### Mapping Management

- List product mappings.
- Create, update, and remove product mappings.
- List unit mappings.
- Create, update, and remove unit mappings.
- List unmapped products and unmapped units.
- Show mapping suggestions.
- Show open mapping conflicts.
- Explain why a product is not mapped or why a mapping looks suspicious.

### Unit Management

- Create new units in Grocy and/or Mealie when an exact match does not already exist.
- Compare Grocy and Mealie units.
- Update unit naming metadata in Grocy and/or Mealie.
- Maintain plural forms and aliases so matching becomes more reliable.
- Normalize units so product creation and mapping suggestions improve over time.

### Inventory Management

- Get the current stock state of a product.
- Increase stock.
- Decrease stock.
- Set stock to an exact desired value.
- Add stock with amount, unit, best-before date, and note.
- Mark stock as opened.
- Answer practical questions such as "Do I have this?" and "What is almost out?"

### Grocy Product Stock Settings

- View and update `min_stock_amount`.
- View and update whether opened stock counts as out of stock via `treat_opened_as_out_of_stock`.
- View and update `default_best_before_days`.
- View and update `default_best_before_days_after_open`.
- View and update `default_best_before_days_after_freezing`.
- View and update `default_best_before_days_after_thawing`.
- View and update `due_type` for THT vs expiration semantics.
- View and update whether a product may be frozen via `should_not_be_frozen`.
- Manage the user's desired shelf-life model through the Grocy product fields exposed by the target API version.

### Shopping List Management

- Check whether a product already exists on the Mealie shopping list.
- Add a product to the Mealie shopping list.
- Mark a shopping list item as checked or unchecked.
- Update the exact quantity on a shopping list item.
- Remove a product from the Mealie shopping list without checking it off.
- Search and inspect shopping list items for error correction.
- Prevent or merge duplicates on the shopping list.

### Diagnostics and Explainability

- Explain why a product was not processed as expected.
- Explain which mapping is active for a product.
- Explain why an item is considered a duplicate.
- Explain recent sync outcomes when they affect daily operations.

## Should

- Explain differences between Grocy and Mealie for one product.
- Suggest the best mapping candidate for unmapped items.
- Offer human-readable proposals before performing ambiguous write operations.
- Support natural-language daily requests that resolve to one safe operational action.

## Could

- Bulk mapping actions.
- Bulk product creation.
- Bulk stock corrections.
- Bulk minimum-stock updates.
- Bulk shopping-list corrections.
- Free-text to action-plan conversion for multi-item intake.

---

## v1 Delivery Scope

The first meaningful version should focus on:

- product search and combined product overview
- creating products in Grocy, Mealie, or both
- creating units in Grocy or Mealie
- product and unit mapping management
- unit naming, plural, and alias management
- stock mutation workflows
- minimum stock and shelf-life related Grocy product settings
- Mealie shopping-list add/check/update/remove flows
- conflict and sync explanation

Explicitly not part of the first delivery:

- sync settings management
- manual sync triggers as a core user feature
- bulk operations
- broad Grocy admin features outside product operations

---

## MCP Surface

## Transport

### MVP: Streamable HTTP

The first version should ship as a Streamable HTTP MCP server exposed by the app itself.

Reasons:

- works for remote clients such as Claude Desktop, Claude Code, and Open WebUI
- matches the deployment model where this app runs as a long-lived server in Docker
- reuses the app's existing HTTP auth surface instead of requiring process-spawned local execution
- still supports local development by testing against the same HTTP endpoint

### Transport shape

The initial implementation should expose the MCP endpoint from the Next app, currently planned at `/api/mcp`.

For v1, stateless Streamable HTTP with JSON response mode is sufficient because the initial capabilities are request/response oriented:

- tool listing
- resource listing and reads
- synchronous tool calls for product lookup and duplicate analysis

If later capabilities need notifications, resumability, or long-running sessions, the transport can be extended to full stateful Streamable HTTP without changing the high-level MCP surface.

### Profiles

The endpoint path selects a tool profile. A session keeps the profile it was initialized with.

| Endpoint | Profile | Surface |
|---|---|---|
| `/api/mcp` | `full` | every tool, resource and prompt, for clients such as Claude Code and Codex |
| `/api/mcp/assist` | `assist` | 18 daily-use tools plus `tools.search` and `tools.call`; no resources or prompts |

The `assist` profile is for voice and chat assistants on local models, such as a Home Assistant Assist pipeline. It exposes these tools directly, with descriptions written for spoken requests:

- shopping list: `shopping.list_items`, `shopping.add_item`, `shopping.remove_item`, `shopping.set_checked`, `shopping.update_quantity`
- stock: `inventory.get_stock`, `inventory.add_stock`, `inventory.consume_stock`, `inventory.list_low_stock`
- products: `products.search`, `products.get_overview`, `products.check_duplicates`, `products.create_in_both`
- linking: `mappings.suggest_products`, `mappings.upsert_product`
- retailer list: `shop.lists.check`, `shop.mappings.options`, `shop.mappings.choose`

Every other tool stays reachable through two meta tools:

- `tools.search` (`query`, optional `limit`, default 5) returns matching hidden tools with their name, description, annotations and argument names (optional ones end in `?`). A query that equals a tool name exactly ranks that tool first and also returns its full JSON input schema; the rest are ranked by how many query words occur in the name, title or description. Leaving the schemas out keeps each result a few kilobytes for local models.
- `tools.call` (`name`, optional `arguments` object) runs a hidden tool with the same input validation, handler, history recording and output validation as a direct call on `/api/mcp`. A validation error has the same text as a direct call, followed by a hint to search the exact tool name for its full input schema. Tools that the profile exposes directly, and unknown names, return an error.

### Retailer list check

These shop tools exist in both profiles:

- `shop.lists.check` (optional `refresh`, default true, and `installationId`) answers whether every open shopping list item is on the retailer list. A refresh first observes Mealie and synchronizes the retailer list, as the next scheduler run would; the list write is skipped when the Mealie step did not complete. `ready` is true only after a completed refresh, when the pinned retailer list was read live and every item is on it: a product on the line the app owns with the exported packages on top of the household's own units, or a replacement note with the current text (also when the household wrote it). The check reflects the moment it ran; a mapping or setting changed during the request shows up at the next check. Every other item has status `pending`, `not_mapped` or `needs_attention` with a reason and hint.
- `shop.mappings.options` (`mealieItemId`, optional `query`, `installationId`) offers up to three retailer products for an item: still sold, not mapped to another ingredient, pending suggestions first. Each option has the package amount in the target's base unit (per kilogram sold for products sold by weight), an estimate of the packages for that item and an `optionKey`.
- `shop.mappings.choose` (`mealieItemId`, `retailerProductId`, `optionKey`, `packageBaseAmount`; `installationId` when more than one retailer list is synchronized) saves the pick as the confirmed preferred product with the regular mapping validation, refuses when the `optionKey` no longer matches (the item, unit, package data, amount or preferred product changed) or when the amount differs from the one offered, then runs the list check and returns the item's list status.

`shop.overview` returns a summary by default: receipts without lines, effects and discrepancies without payload or evidence, and every list capped with its total in `<name>Count` (receipts and recent checks count within the 50 most recent). Pass `detail: "full"` for everything; that response can exceed 500 KB.

### Schema compatibility

Published tool schemas contain no `exclusiveMinimum` or `exclusiveMaximum`. Home Assistant re-renders MCP schemas as OpenAPI 3.0 (`"exclusiveMinimum": true`), and strict-grammar backends such as vLLM with xgrammar then reject the whole request. Integer ids use `minimum: 1`; other values that must be greater than 0 publish `minimum: 0` and keep rejecting 0 at validation time. A test fails when an exclusive bound appears in any published schema.

## Resources

Resources should cover stable read-heavy operational context.

### Direct resources

| URI | Purpose |
|-----|---------|
| `gms://status` | High-level operational status of the sync app |
| `gms://mappings/products` | Current product mappings |
| `gms://mappings/units` | Current unit mappings |
| `gms://products/unmapped` | Unmapped products across Grocy and Mealie |
| `gms://units/unmapped` | Unmapped units |
| `gms://units/catalog` | Current Grocy and Mealie unit catalogs |
| `gms://conflicts/open` | Current open mapping conflicts |
| `gms://shopping/items` | Current Mealie shopping-list items |
| `gms://inventory/low-stock` | Current low-stock product overview |
| `gms://history/recent` | Recent sync and manual operation history |

### Resource templates

| Template | Purpose |
|----------|---------|
| `gms://products/{productRef}` | Combined product overview for one product |
| `gms://history/runs/{runId}` | Detailed history run with events |

### Resource rules

- Resources must be read-only.
- Resources must not expose secrets.
- Resources may include a short summary block ahead of the main JSON payload.

## Tools

### Read tools

| Tool name | Purpose |
|-----------|---------|
| `products.search` | Search products across Grocy, Mealie, and mappings |
| `products.get_overview` | Return a combined product overview |
| `products.check_duplicates` | Check likely duplicate candidates before creation |
| `mappings.list_products` | Return product mappings |
| `mappings.list_units` | Return unit mappings |
| `mappings.list_unmapped` | Return unmapped products and units |
| `mappings.suggest_products` | Suggest likely product mappings for unmapped Mealie foods |
| `mappings.suggest_units` | Suggest likely unit mappings for unmapped Mealie units |
| `units.list_catalog` | Return Grocy and Mealie unit catalogs for comparison |
| `units.compare` | Compare one candidate unit pair across both systems |
| `conflicts.list` | Return open conflicts |
| `shopping.list_items` | Return shopping-list items |
| `inventory.get_stock` | Return stock state for one product |
| `inventory.list_low_stock` | Return low-stock products |
| `diagnostics.explain_product_state` | Explain mapping/sync/product state for one product |
| `history.list_runs` | Return recent history runs |
| `history.get_run` | Return one history run in detail |

### Mutating tools for v1

| Tool name | Purpose |
|-----------|---------|
| `products.create_grocy` | Create a product in Grocy |
| `products.create_mealie` | Create a product in Mealie |
| `products.create_in_both` | Create a product in Grocy and Mealie and map it |
| `products.update_basic` | Update product details needed for daily product management |
| `products.update_grocy_stock_settings` | Update Grocy stock and shelf-life related product defaults |
| `mappings.upsert_product` | Create or update a product mapping |
| `mappings.remove_product` | Remove a product mapping |
| `mappings.upsert_unit` | Create or update a unit mapping |
| `mappings.remove_unit` | Remove a unit mapping |
| `units.create_grocy` | Create a unit in Grocy |
| `units.create_mealie` | Create a unit in Mealie |
| `units.update_grocy` | Update Grocy unit metadata such as name or plural forms |
| `units.update_mealie` | Update Mealie unit metadata such as name, plural name, plural abbreviation, and aliases |
| `inventory.add_stock` | Add stock with quantity and optional best-before date |
| `inventory.consume_stock` | Decrease stock due to use/consumption |
| `inventory.set_stock` | Correct stock to an exact value |
| `inventory.mark_opened` | Mark stock as opened |
| `shopping.add_item` | Add an item to the Mealie shopping list |
| `shopping.set_checked` | Mark a shopping-list item as checked or unchecked |
| `shopping.update_quantity` | Update the exact quantity on a shopping-list item |
| `shopping.remove_item` | Remove an item from the Mealie shopping list |
| `shopping.merge_duplicates` | Resolve duplicate shopping-list items |

### Deferred tools

- bulk mapping tools
- bulk stock correction tools
- bulk shopping-list tools
- sync trigger tools
- broad Grocy admin tools

## Prompts

| Prompt name | Purpose |
|-------------|---------|
| `create-new-product` | Walk through safe creation in Grocy, Mealie, or both |
| `review-unmapped-items` | Review unmapped products and units and suggest the next actions |
| `diagnose-product-state` | Explain why a product is in its current cross-system state |
| `process-shopping-fix` | Review one shopping-list issue before mutating it |
| `apply-stock-correction` | Turn a natural-language stock correction into one safe action |

---

## Tool Contract Principles

### Write tools must be explicit

Write tools must avoid vague behavior.

Examples:

- do not accept "fix this" without a clear target
- do not mutate on fuzzy matches without an explicit chosen candidate
- do not auto-merge duplicates without a deterministic merge rule

### Duplicate prevention is part of the contract

For product creation and shopping-list writes, duplicate prevention is not an implementation detail. It is a user-visible guarantee and must therefore be covered by tests and surfaced in results.

### Stable result envelope

All tools should return a normalized envelope:

```ts
interface McpActionResult<TSummary = unknown, TData = unknown> {
  ok: boolean;
  status: 'ok' | 'partial' | 'skipped' | 'busy' | 'error';
  message: string;
  summary?: TSummary;
  data?: TData;
}
```

For read tools, `status` should normally be `ok`.

For write tools, the envelope should make it obvious:

- what changed
- what was skipped
- whether duplicate prevention changed the outcome
- whether upstream Grocy or Mealie constraints blocked the action

---

## Suggested Internal Architecture

The MCP layer should remain thin.

Recommended structure:

```text
src/
  mcp/
    server.ts
    resources/
    tools/
    prompts/
  lib/
    use-cases/
      products/
      mappings/
      units/
      inventory/
      shopping/
      diagnostics/
```

### Design rule

- MCP handlers validate input
- MCP handlers call use-case services
- use-case services hold the business behavior
- clients for Grocy and Mealie stay behind the use-case layer

This structure keeps the TDD boundary clean and makes contract tests much easier to maintain.

---

## TDD Test Plan by Capability Area

### Products

- duplicate detection before creation
- create in Grocy only
- create in Mealie only
- create in both and map
- rollback/error reporting behavior when one side fails

### Mappings

- create/update/remove product mappings
- create/update/remove unit mappings
- conflict detection and explanation
- unmapped list generation

### Units

- Grocy unit creation with exact duplicate prevention
- Mealie unit creation with exact duplicate prevention
- Grocy unit rename/plural handling
- Mealie unit rename/plural/alias handling
- normalization behavior

### Inventory

- add stock with best-before date
- consume stock
- exact stock correction
- mark opened
- opened-count behavior explanation
- minimum-stock updates
- shelf-life setting updates

### Shopping List

- add item
- set checked state
- update quantity
- remove item
- duplicate detection
- duplicate merge behavior
- find existing item before write

### Diagnostics

- explain missing mapping
- explain duplicate classification
- explain recent sync effect on one product
- explain cross-system mismatch

### MCP Contract

- schema validation
- stable envelopes
- read vs write distinction
- predictable error mapping

---

## Acceptance Criteria

- A user can manage products, mappings, unit metadata, stock, and shopping-list correction through MCP without touching sync-app settings.
- A user can create a product in Grocy, Mealie, or both in one guided workflow.
- A user can create a unit in Grocy or Mealie without accidentally duplicating an exact existing unit.
- A user can update Grocy stock-related product defaults relevant to daily household use.
- Shopping-list add/update/remove flows prevent or explain duplicates.
- The MCP layer provides practical explanations when mappings or sync outcomes are confusing.
- Every shipped capability is backed by TDD at the appropriate test layer.
