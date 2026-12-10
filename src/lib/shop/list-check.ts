import { recordHistoryRun } from '../history-store';
import { log } from '../logger';
import type { MealieShoppingItem } from '../mealie/types';
import { getInstallation, listInstallations, type PluginInstallation } from '../plugins/installations';
import type { ShopList } from '../plugins/protocol/v1';
import { getPluginGateway } from '../plugins/runtime';
import { resolveShoppingListId } from '../settings';
import { fetchAllMealieShoppingItems } from '../sync/helpers';
import { runWithSyncLock, defaultSyncLockDeps, SyncLockTimeoutError } from '../use-cases/shared/sync-lock';
import { helloHasFeature } from '../plugins/gateway';
import { FEATURES } from '../plugins/protocol/v1';
import { fingerprintOf, listOpenDemand, snapshotOf } from './demand-observer';
import { normalizeNoteText, type PauseReason } from './list-ownership';
import { listLineRecords, listReplacementBlocks, noteTextForExport, syncInstallationList, type ListSyncResult } from './list-sync';
import { manualNoteProductIds } from './note-preferences';
import { listActiveExports, listAllocations, type ProjectionReviewReason } from './projection';
import { getProjectionReview } from './projection-diagnostics';
import { PROJECTION_LABELS } from './projection-reasons';
import { getRetailerProduct } from './retailer-catalog';
import { getLastListSync } from './status';
import { listSyncOwner, runShopDemandStep } from './worker';

/**
 * "Is everything on the retailer list?" in one answer: per unchecked Mealie
 * row, whether its retailer product is on the live retailer list, and if not,
 * why. Optionally refreshes first with the same steps the scheduler runs.
 */

export type RowListStatus = 'on_list' | 'pending' | 'not_mapped' | 'needs_attention';

export interface RowCheck {
  mealieItemId: string;
  label: string;
  status: RowListStatus;
  reason?: string;
  hint?: string;
  product?: string;
  retailerProductId?: string;
  packages?: number;
  listQuantity?: number;
}

export interface RefreshOutcome {
  /** Mealie rows observed and projected; `busy` when another sync held the lock, `skipped` without a Mealie list. */
  demand: 'done' | 'busy' | 'skipped' | 'failed';
  /** List sync result per installation; `not_run` when the demand step did not complete. */
  lists: Record<string, ListSyncResult['status'] | 'not_connected' | 'not_run'>;
}

export interface RetailerListCheck {
  installationId: string;
  name: string;
  /** `live`: read from the retailer now; `stored`: plugin offline, based on what the app last wrote. */
  list: 'live' | 'stored';
  listMessage?: string;
  lastListSync: { finishedAt: string; status: string; message?: string } | null;
  counts: Record<RowListStatus, number>;
  onList: string[];
  attention: RowCheck[];
  /** Set when onList or attention was cut to ROW_LIMIT entries. */
  truncated?: true;
}

export interface ShopListCheck {
  ready: boolean;
  message: string;
  refresh: RefreshOutcome | null;
  retailers: RetailerListCheck[];
  /** With `itemId`: that row's result, uncapped; null when it is not an open row of the Mealie list. */
  item?: RowCheck | null;
}

const LOCK_WAIT_MS = 15_000;
/** Shorter than the gateway default, so a voice request does not wait minutes. */
const PLUGIN_TIMEOUT_MS = 15_000;
const ROW_LIMIT = 50;

const RANK: Record<RowListStatus, number> = { on_list: 0, pending: 1, not_mapped: 2, needs_attention: 3 };

const PAUSE_HINTS: Record<PauseReason, string> = {
  reduced_by_other: 'Someone lowered or removed this product on the retailer list, so the app stopped changing it. Add it in the retailer app or resolve it with shop.lines.resolve.',
  line_missing: 'The line disappeared from the retailer list, so the app stopped changing it. Add it in the retailer app or resolve it with shop.lines.resolve.',
  duplicate_lines: 'The product is on the retailer list more than once, so the app stopped changing it. Merge the lines in the retailer app.',
  line_reused: 'The retailer reused this line for something else, so the app stopped changing it. Resolve it with shop.lines.resolve.',
  released: 'The household took this line over, so the app no longer adds it. Add it in the retailer app.',
  notes_unsupported: 'The plugin cannot write text lines, so this replacement note was not added.',
};

/** Installations whose retailer list this check covers: list sync on, and owner of their account's list. */
export function checkedInstallations(): PluginInstallation[] {
  const installations = listInstallations();
  return installations.filter(installation => installation.providerId && installation.settings.listSyncEnabled && listSyncOwner(installations, installation));
}

/** Observe and project Mealie rows, then synchronize each retailer list, like the next scheduler run would. */
export async function refreshShopLists(installations: PluginInstallation[]): Promise<RefreshOutcome> {
  const outcome: RefreshOutcome = { demand: 'done', lists: {} };
  try {
    await runWithSyncLock(defaultSyncLockDeps, async () => {
      const startedAt = new Date();
      const step = await runShopDemandStep();
      // `skipped` (no Mealie list) leaves old exports in place, so it is no basis for a list write.
      if (step.status !== 'success') outcome.demand = step.status === 'skipped' ? 'skipped' : 'failed';
      if (step.events?.length) {
        await recordHistoryRun({ trigger: 'manual', action: 'shop_list_sync', status: step.status === 'success' ? 'success' : 'partial',
          message: 'Shopping list check updated the retailer list plan.', startedAt, finishedAt: new Date(), events: step.events,
        }).catch(error => log.warn('[Shop] Could not record the list check refresh:', error));
      }
    }, { maxWaitMs: LOCK_WAIT_MS });
  } catch (error) {
    outcome.demand = error instanceof SyncLockTimeoutError ? 'busy' : 'failed';
    if (outcome.demand === 'failed') log.warn('[Shop] List check could not refresh Mealie demand:', error);
  }
  const gateway = getPluginGateway();
  for (const installation of installations) {
    // Never write retailer lists from exports that may be stale.
    if (outcome.demand !== 'done') {
      outcome.lists[installation.id] = 'not_run';
      continue;
    }
    const session = gateway?.getSession(installation.id);
    if (!gateway || !session || !session.hello.capabilities.includes('list')) {
      outcome.lists[installation.id] = 'not_connected';
      continue;
    }
    // The same leased call the shop worker makes; a running sync answers `skipped`.
    const result = await syncInstallationList(installation.id, {
      readList: () => gateway.call(installation.id, 'list.read', {}, { timeoutMs: PLUGIN_TIMEOUT_MS }),
      applyList: params => gateway.call(installation.id, 'list.apply', params, { timeoutMs: PLUGIN_TIMEOUT_MS }),
      now: () => new Date(),
      notesSupported: helloHasFeature(session.hello, FEATURES.listNotes),
    });
    outcome.lists[installation.id] = result.status;
  }
  return outcome;
}

async function readLiveList(installation: PluginInstallation): Promise<{ list: ShopList | null; message?: string }> {
  const gateway = getPluginGateway();
  const session = gateway?.getSession(installation.id);
  if (!gateway || !session) return { list: null, message: 'The plugin is not connected; showing what the app last wrote.' };
  if (session.hello.authState !== 'authenticated') return { list: null, message: 'The retailer account is signed out; showing what the app last wrote.' };
  try {
    const list = await gateway.call(installation.id, 'list.read', {}, { timeoutMs: PLUGIN_TIMEOUT_MS });
    // Only the list the sync is bound to counts; no pin means it was never synchronized.
    if (installation.settings.pinnedListId !== list.listId) {
      return { list: null, message: installation.settings.pinnedListId
        ? 'The plugin reports a different retailer list than before; reset the list binding in the app.'
        : 'This retailer list has not been synchronized yet; showing what the app last wrote.' };
    }
    return { list };
  } catch (error) {
    return { list: null, message: `The retailer list could not be read (${error instanceof Error ? error.message : String(error)}); showing what the app last wrote.` };
  }
}

function labelOf(item: MealieShoppingItem): string {
  return item.food?.name?.trim() || item.display?.trim() || item.note?.trim() || `Shopping item ${item.id}`;
}

function checkInstallation(installation: PluginInstallation, items: MealieShoppingItem[], live: ShopList | null, itemId?: string): Omit<RetailerListCheck, 'list' | 'listMessage'> & { item?: RowCheck; missingIds: string[] } {
  const providerId = installation.providerId!;
  const open = new Map(listOpenDemand().map(row => [row.demand.mealieItemId, row.revision]));
  const exports = listActiveExports(installation.id);
  const exportById = new Map(exports.map(row => [row.id, row]));
  const allocations = listAllocations(exports.map(row => row.id));
  const review = getProjectionReview(installation.id);
  const records = listLineRecords(installation.id);
  const blocks = listReplacementBlocks(installation.id);
  const manual = new Set(manualNoteProductIds(installation.id));
  const lastSync = getLastListSync(installation.id);
  const liveLines = new Map((live?.lines ?? []).map(line => [line.lineId, line]));
  const liveNotes = new Set((live?.lines ?? []).filter(line => line.retailerProductId === null).map(line => normalizeNoteText(line.description)));

  const reviewPart = (reason: ProjectionReviewReason, combined: boolean, reviewLabel: string): Omit<RowCheck, 'mealieItemId' | 'label'> => {
    // Voice mapping refuses combined (sub-product) rows, so point to the app instead.
    if (combined && (reason === 'no_retailer_mapping' || reason === 'mapping_unconfirmed' || reason === 'mapping_unit_changed')) {
      return { status: 'needs_attention', reason, hint: `${reviewLabel}: ${PROJECTION_LABELS[reason]} This item combines several products; map them in the app.` };
    }
    if (reason === 'no_retailer_mapping') return { status: 'not_mapped', reason, hint: 'No retailer product is mapped. Use shop.mappings.options to offer choices.' };
    if (reason === 'mapping_unconfirmed' || reason === 'mapping_unit_changed') {
      return { status: 'needs_attention', reason, hint: `${PROJECTION_LABELS[reason]} Use shop.mappings.options and shop.mappings.choose.` };
    }
    return { status: 'needs_attention', reason, hint: PROJECTION_LABELS[reason] };
  };

  const exportPart = (exportId: string): Omit<RowCheck, 'mealieItemId' | 'label'> => {
    const row = exportById.get(exportId)!;
    const productId = row.retailerProductId;
    const product = getRetailerProduct(providerId, productId);
    const base = { product: product?.name ?? productId, retailerProductId: productId, packages: row.packages };
    const asNote = product?.availability === 'discontinued' || manual.has(productId);
    const record = records.find(candidate => candidate.retailerProductId === productId && candidate.kind === (asNote ? 'note' : 'product'));
    const noteText = asNote ? normalizeNoteText(noteTextForExport(row, providerId)) : '';
    // Units the household added itself are reserved for them, as in reconciliation.
    const baseline = record && record.pausedReason !== 'released' ? record.baselineUserQty : 0;
    // A product counts only on the line the app owns, with the packages it wrote on top of the household's units.
    const managed = Boolean(record && !record.pausedReason && record.managedQty >= row.packages);
    if (live) {
      const owned = record?.lineId ? liveLines.get(record.lineId) : undefined;
      if (owned && owned.retailerProductId !== productId) return { status: 'needs_attention', ...base, reason: 'paused_line_reused', hint: PAUSE_HINTS.line_reused };
      const quantity = owned?.quantity ?? 0;
      // An identical note counts even when the household wrote it; list sync leaves it in place on purpose.
      if (asNote ? liveNotes.has(noteText) : managed && quantity >= baseline + row.packages) {
        return { status: 'on_list', ...base, ...(asNote ? { reason: 'as_note' } : { listQuantity: quantity }) };
      }
      const block = blocks.find(candidate => candidate.retailerProductId === productId);
      if (block) return { status: 'needs_attention', ...base, reason: 'replacement_blocked', hint: `Waits until ${block.blockingProductName} is off the retailer list.` };
      if (record?.pausedReason) return { status: 'needs_attention', ...base, reason: `paused_${record.pausedReason}`, hint: PAUSE_HINTS[record.pausedReason as PauseReason] };
      const issue = lastSync?.result.operationIssues?.find(candidate => candidate.retailerProductId === productId);
      if (issue) return { status: 'needs_attention', ...base, reason: `list_${issue.outcome}`, hint: issue.reason };
      if (quantity > 0 && !managed) return { status: 'needs_attention', ...base, listQuantity: quantity, reason: 'not_on_list', hint: `The retailer list has ${quantity} that the app did not add; the next list sync adds the ${row.packages} needed.` };
      if (quantity > 0) return { status: 'needs_attention', ...base, listQuantity: quantity, reason: 'quantity_short', hint: `The retailer list has ${quantity}, ${baseline + row.packages} needed${baseline ? ` (${baseline} added by the household)` : ''}.` };
      return { status: 'needs_attention', ...base, reason: 'not_on_list', hint: 'Not on the retailer list yet; the next list sync should add it.' };
    }
    // Without a live list, trust only what the app last wrote and still manages.
    const written = asNote ? Boolean(record?.noteText) && normalizeNoteText(record!.noteText!) === noteText : (record?.managedQty ?? 0) >= row.packages;
    if (record && !record.pausedReason && written) return { status: 'on_list', ...base, reason: 'unverified' };
    if (record?.pausedReason) return { status: 'needs_attention', ...base, reason: `paused_${record.pausedReason}`, hint: PAUSE_HINTS[record.pausedReason as PauseReason] };
    return { status: 'needs_attention', ...base, reason: 'not_on_list', hint: 'Not on the retailer list yet; the next list sync should add it.' };
  };

  const rows: RowCheck[] = [];
  for (const item of items) {
    if (item.checked) continue;
    const label = labelOf(item);
    const revision = open.get(item.id);
    const parts: Array<Omit<RowCheck, 'mealieItemId' | 'label'>> = [];
    if (revision && revision.fingerprint === fingerprintOf(snapshotOf(item))) {
      for (const row of review) if (row.revisionId === revision.id) parts.push(reviewPart(row.reason, Boolean(revision.subItemsJson), row.label));
      for (const allocation of allocations) if (allocation.demandRevisionId === revision.id) parts.push(exportPart(allocation.exportId));
    }
    if (parts.length === 0) parts.push({ status: 'pending', reason: 'not_processed', hint: 'Not processed yet; check again in a minute.' });
    // A row with sub-products has several parts; the row is as good as its worst part.
    const worst = parts.reduce((a, b) => RANK[b.status] > RANK[a.status] ? b : a);
    rows.push({ mealieItemId: item.id, label, ...worst });
  }

  const counts: Record<RowListStatus, number> = { on_list: 0, pending: 0, not_mapped: 0, needs_attention: 0 };
  for (const row of rows) counts[row.status]++;
  const onList = rows.filter(row => row.status === 'on_list').map(row => row.label);
  const attention = rows.filter(row => row.status !== 'on_list');
  return {
    installationId: installation.id,
    name: installation.name,
    lastListSync: lastSync ? { finishedAt: lastSync.finishedAt, status: lastSync.result.status, ...(lastSync.result.message ? { message: lastSync.result.message } : {}) } : null,
    counts,
    onList: onList.slice(0, ROW_LIMIT),
    attention: attention.slice(0, ROW_LIMIT),
    ...(onList.length > ROW_LIMIT || attention.length > ROW_LIMIT ? { truncated: true as const } : {}),
    ...(itemId ? { item: rows.find(row => row.mealieItemId === itemId) } : {}),
    missingIds: attention.map(row => row.mealieItemId),
  };
}

export async function checkShopLists(options: { refresh?: boolean; installationId?: string; itemId?: string } = {}): Promise<ShopListCheck> {
  const installations = checkedInstallations().filter(installation => !options.installationId || installation.id === options.installationId);
  if (installations.length === 0) {
    return { ready: false, message: options.installationId
      ? 'That installation does not synchronize a retailer list.' : 'No retailer has list sync enabled.', refresh: null, retailers: [] };
  }
  const refresh = options.refresh === false ? null : await refreshShopLists(installations);
  const shoppingListId = await resolveShoppingListId();
  if (!shoppingListId) return { ready: false, message: 'No Mealie shopping list is configured.', refresh, retailers: [] };
  let items: MealieShoppingItem[];
  try {
    items = await fetchAllMealieShoppingItems(shoppingListId);
  } catch (error) {
    log.warn('[Shop] List check could not read the Mealie shopping list:', error);
    return { ready: false, message: 'The Mealie shopping list could not be read.', refresh, retailers: [] };
  }
  const retailers: RetailerListCheck[] = [];
  let item: RowCheck | null | undefined = options.itemId ? null : undefined;
  const missingIds = new Set<string>();
  for (const installation of installations) {
    const current = getInstallation(installation.id) ?? installation;
    const { list, message } = await readLiveList(current);
    const { item: found, missingIds: missingHere, ...checked } = checkInstallation(current, items, list, options.itemId);
    for (const missingId of missingHere) missingIds.add(missingId);
    if (found && (!item || RANK[found.status] > RANK[item.status])) item = found;
    retailers.push({ ...checked, list: list ? 'live' : 'stored', ...(message ? { listMessage: message } : {}) });
  }
  // Distinct rows, so one Mealie row missing at two retailers is counted once.
  const missing = missingIds.size;
  // A mapping can change without the Mealie row changing, so only a fresh projection can say "ready".
  const fresh = refresh?.demand === 'done';
  const ready = missing === 0 && fresh && retailers.every(retailer => retailer.list === 'live');
  return {
    ready,
    message: ready ? 'Every open shopping list item is on the retailer list.'
      : missing ? `${missing} open shopping list item(s) are not on the retailer list; see attention.`
        : !fresh ? 'Every open item appears to be on the retailer list, but the list plan could not be refreshed, so this is not verified.'
          : 'The retailer list could not be read live, so this is not verified; see listMessage.',
    refresh,
    retailers,
    ...(options.itemId ? { item } : {}),
  };
}
