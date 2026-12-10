# Shop list readiness check and voice mapping

Status: implemented on branch `feat/assist-mcp-profile`, 2026-12-10.
Acceptance 1 passes; acceptance 2 is checked after deployment.

## Goal

Right before going to the store, the household asks the Home Assistant voice
assistant (assist MCP profile, local Qwen model with a 150k token context):
"Is everything on the AH list?" The answer must be either "yes" or a short
list of what is missing and why. Unmapped items are only reported, never
added to the retailer list as free text. The user then maps a missing item by
voice: the agent searches the retailer catalogue, reads out about three
options, and maps the one the user picks.

Design constraint: keep it small. Reuse the existing projection, list sync,
catalogue search and mapping save code. No new tables, no migrations, no UI
changes, no new history actions.

## Problem observed in production

On 2026-12-10 the question "is alles op de ah boodschappenlijst?" failed:

- No tool answers it directly, so the model called `tools.search` twice and
  then `shop.overview`.
- Every `tools.search` result was about 55 KB, because it returns the full
  `inputSchema` of up to 8 tools.
- `shop.overview` returned 533,000 characters (pretty-printed JSON): 50
  receipts with all lines (297 KB compact), 85 review rows (38 KB) and 50
  recent checks. The relevant parts (`lines`, `exports`, `openDemand`,
  `projectionReview`) were about 5 KB.
- vLLM rejected the request: more than 150,000 input tokens.

## Changes

### 1. `shop.lists.check` (both profiles, direct tool in assist)

Input: `{ refresh?: boolean, installationId?: string }`, `refresh` defaults to `true`. Route `POST /api/shop/lists/check`
(a POST because a refresh writes: history, projection and possibly the
retailer list). The MCP tool is not read-only and its description says that a
refresh updates the retailer list the same way the scheduler would.

Which retailers: `installationId` when given, otherwise every installation
with list sync enabled that owns its retailer account's list (`listSyncOwner`,
exported from `worker.ts`, resolved against all installations like the
worker). Writes during the refresh only touch that scope. The voice mapping
tools use the same selection and refuse with "pass installationId" when more
than one installation qualifies.

When `refresh` is true, before answering:

1. Under the sync lock (wait at most 15 s), run `runShopDemandStep()` so newly
   added or changed Mealie rows are observed and projected. Its history events
   are recorded like a manual run under the existing `shop_list_sync` action.
   If the lock stays busy or the step fails, report `demand: "busy"` or
   `"failed"` and skip step 2: the list writer must not act on stale exports.
2. For each checked installation, call `syncInstallationList` directly with
   the gateway (the same call the worker makes, under the same list lease) and
   report its per-installation result status (`ok`, `skipped`, `error`, ...).
   No catalogue discovery or receipt pulls. Each plugin call gets a 15 s
   timeout instead of the default 30 s; an apply that times out stays pending
   with its operation id, as today. Worst case is a few plugin calls of 15 s,
   well inside the Assist pipeline's 300 s run timeout, so no shared deadline
   is threaded through the calls.

Then it builds the answer per installation:

- Live Mealie rows: `fetchAllMealieShoppingItems(resolveShoppingListId())`,
  unchecked rows only. A failed Mealie read returns "Mealie could not be
  read", not an empty list.
- Live retailer list: `list.read` through the plugin gateway (read-only). It
  counts as verified only when the account is authenticated and the list id
  equals the stored pin (`settings.pinnedListId`); without a pin, or with
  another list, the answer is not verified.
- Per unchecked Mealie row, one status:
  - `on_list`: the row's current demand revision has active export
    allocations, and for each of those retailer products the live list holds
    at least the export's package count on top of the household's own units
    (`baselineUserQty` of the line record, as reconciliation counts them), so
    manually added units never satisfy Mealie demand. Packages are rounded
    once per product, so the comparison is per export and applies to every
    row that contributes to it. A replacement note counts when the live list holds
    the normalized text of `noteTextForExport` for the current export,
    including its amount.
  - `pending`: the row is not yet observed, its latest observed revision
    differs from the live row (`fingerprintOf(snapshotOf(item))`, so an edit
    made after the refresh is also pending), or it has neither an allocation
    nor a review row.
  - `not_mapped`: projection review reason `no_retailer_mapping`. Can be fixed
    by voice with change 2.
  - `needs_attention` with a `reason` code and a one-line English `hint`:
    other projection reasons, a replacement block, a paused line record, an
    operation issue from the last list sync, or a product that is exported
    but missing or short on the live list (checked in that order).
- A row with sub-products has several parts; the row gets the status of its
  worst part (`needs_attention` > `not_mapped` > `pending` > `on_list`).

`ready` is true only when the live list was read for every checked
installation and every row is `on_list`. When the plugin is offline, the list
belongs to another binding, or Mealie is not configured, the answer is
explicitly not ready and says why; rows are then judged from the stored line
records (managed quantity at least the export's packages, or the stored note
text equal to the current note text) and marked `unverified`, never `ready`.

Output stays compact: `ready`, a message, refresh outcome, and per retailer
the counts, `lastListSync`, the labels of rows on the list, and the rows that
are not on the list with their details. Both arrays are capped (50 rows) with
a `truncated` flag; labels and hints are short.

Implementation: `src/lib/shop/list-check.ts`, a route, the
`invokeShopUiAction` entry and the MCP tool, like the other shop tools.

### 2. Voice mapping: `shop.mappings.options` and `shop.mappings.choose`

Both are direct tools in the assist profile and also available in the full
profile.

`shop.mappings.options` input: `{ mealieItemId, query?, installationId? }`
(`installationId` defaults to the single checked installation from change 1).

- Resolves the mapping target of the open Mealie row the same way projection
  does: the linked Grocy product when the food is linked, otherwise the Mealie
  food. Rows without a food, and rows with sub-products, are refused with a
  short explanation (map those in the app).
- Base unit: for a Grocy product its stock unit. For a Mealie food the unit
  `mappingPreview` suggests for that product (`suggestedBaseUnit`), or count
  (null) when there is none. That same unit is used for the derivation, the
  single-row projection and later for the save.
- Searches the retailer catalogue with `searchCatalog` (query defaults to the
  target name). Pending suggestions for the same target that are in the
  result rank first, then the catalogue order. Discontinued products are
  skipped. When the target already has an unconfirmed or outdated preferred
  mapping, that product is option 1.
- Returns at most 3 options, each with: `retailerProductId`, name, brand,
  package size as text, availability, the derived package amount and base
  unit name (amount null when it cannot be derived), and an estimate of what
  this row would become: packages, or the projection reason, from
  `projectDemand` on this single row with the option as a confirmed mapping
  (an estimate because other rows can share packages).

Each option also carries an `optionKey`: a sha256 over the values the choice
depends on (row fingerprint, installation, target kind and id, base unit id,
the product's package amount, package unit and measure, and the id of the
current preferred mapping of the target). It is recomputed, not stored, and
needs no secret: it only detects that something changed.

Options skip products that are discontinued (also the current preferred
product) or already mapped to another target. For products sold by weight the
amount is described as "per kilogram sold", not as package contents.

`shop.mappings.choose` input:
`{ mealieItemId, retailerProductId, optionKey, packageBaseAmount, installationId? }`.

- Recomputes the option and its `optionKey`; on a mismatch it refuses with
  "the options changed, ask for options again". The preferred mapping id is
  checked once more in `saveRetailerMapping`'s `beforeWrite` hook.
- The agent echoes the amount it read out to the user, or the amount the
  user stated in the offered unit when none could be derived. This echo is
  the explicit confirmation `saveRetailerMapping` requires (`confirm: true`).
- Saves a preferred mapping with `saveRetailerMapping`, which keeps all
  existing validation (discontinued products, reassignment refusal, unit
  checks). Making it preferred demotes the previous preferred product of the
  same target to an alternative, as in the app; the result says so.
- Then runs the refresh and check from change 1 and returns the save result
  and the row's list status separately, so a failed refresh after a
  successful save is clear.

Implementation: `src/lib/shop/voice-mapping.ts`, two routes, two
`invokeShopUiAction` entries and two MCP tools.

### 3. Compact `shop.overview` for MCP

Add `detail?: 'summary' | 'full'` (default `summary`) to the MCP tool, passed
to the route as a query parameter; the UI keeps calling the route without it
and gets the full overview.

`summary` keeps installations, caps exports, lines, openDemand and
projectionReview at 50 each, reduces effects and discrepancies to their id,
kind, status and short text fields (no payload or evidence) capped at 20, adds
a total count for every capped list, and replaces:

- `receipts` with the 10 most recent receipts without their lines, plus a
  line count per status;
- `review` with its count and the first 20 rows;
- `recentChecks` with the 10 most recent.

The tool description tells the model to use `shop.lists.check` for the list
question and `detail: "full"` only when it needs receipt lines.

### 4. Compact `tools.search` (implemented)

- Results return `name`, `description`, annotations and `arguments` (the
  argument names, optional ones with a `?` suffix), not the full
  `inputSchema`.
- The full `inputSchema` is returned only for an exact tool-name match.
- Default limit 5 instead of 8.
- A `tools.call` validation error ends with a hint to search the exact tool
  name for its schema.

## Review decisions

- Not adopted: a signed, short-lived option token binding a choice to the
  offered row revision, product and preferred mapping. Echoing amount and
  unit, plus the save validation that already exists, covers the realistic
  failure (a changed unit) without new state. A product or row that changes
  in the seconds between two voice turns is not worth the extra machinery.
- Not adopted: a payload-size test on a large fixture. The caps are explicit
  and tested by count.
- Not adopted: one request deadline passed into every upstream call. Short
  fixed timeouts per plugin call bound the refresh well enough for a voice
  request.

Code review, adopted: coverage needs a line record the app manages with at
least the exported packages; `skipped` demand counts as not refreshed; only a
completed refresh can give `ready`; the option key also binds the row, product,
amount and unit, and a different echoed amount is refused; options with a
known projection failure are skipped; the voice tools check the row against
the live Mealie list and recheck its revision in `beforeWrite`; the choose
result looks the row up directly and reports an old product still on the list;
combined rows get an "in the app" hint; both writing tools are marked
destructive.

Second code review round, adopted: the owned `lineId` decides product
coverage; an identical note counts even when the household wrote it (list
sync leaves it in place); an unknown package size is still projected with 1 to
catch unit and target problems, and choose projects the submitted amount;
choose reports `pending` when its refresh did not complete; distinct rows are
counted; combined-row hints name the sub-product.

Code review, not adopted:

- Races in the seconds between selection, refresh, read and write (an
  installation disabled or rebound, settings or mappings edited, a row
  deleted, catalogue package data changed by the availability refresh during
  the save). Each needs version tracking across several tables; the effect is
  at most one wrong answer that the next check corrects, or a mapping the user
  can fix in the app.
- Trying the row's own unit when the catalogue unit is ambiguous for a Mealie
  food. Such products are simply not offered.
- The pagination helper in `src/lib/sync/helpers.ts` stopping on a short
  page. Pre-existing and shared with the scheduler; outside this change.

- Revalidating installation selection inside the list lease. The window is
  seconds and the worker uses the same captured selection today.
- An overall request deadline (see above).
- Building the overview summary with separate bounded queries. The goal is
  the response size; computing the full view first costs only server time.
- Retrieving attention rows beyond the 50-row cap, and an MCP test through
  the real list sync with a fake plugin. The planner is covered by its own
  tests; the check is tested against its stored and live inputs.

## Not in scope

- Free-text fallback notes for unmapped items (explicitly not wanted).
- Reading the checked state of retailer lines (`list.read` does not expose it).
- Changes to the UI, the plugin protocol or the database schema.
- Compact JSON for all MCP tool output.

## Tests

- `list-check`: ready only after a refresh and only on the owned line;
  household line never written, owned line replaced; shared package for two
  rows; household baseline units not counted; replacement note (also written
  by the household) and stale note text; paused line, unmapped and
  unprocessed rows; row edited after projection; changed list binding and
  offline plugin (never ready); refresh busy or without a Mealie list (no
  list write); Mealie read failure; single-row lookup.
- `voice-mapping`: options for a linked Grocy product (suggestions first,
  discontinued and otherwise mapped products skipped) and a Mealie-only food
  sold by weight; unconfirmed preferred product first; refusal for rows
  without food or not open; choose saves a confirmed preferred mapping and
  reports the list status; refuses another amount, a row edited in Mealie,
  and a stale option after a package change.
- `shop.overview` summary versus full; `tools.search` compact output and
  exact-name schema; assist profile tool list (18 + 2 meta tools).

## Acceptance

1. Unit tests pass; typecheck passes.
2. In Home Assistant, "is alles op de AH lijst?" answers within the context
   limit, and a missing item can be mapped by choosing one of three options.
