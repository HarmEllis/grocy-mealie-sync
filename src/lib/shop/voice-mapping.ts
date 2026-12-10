import { createHash } from 'crypto';
import { getInstallation, type PluginInstallation } from '../plugins/installations';
import { ShopApiError } from './api-helpers';
import { searchCatalog } from './catalog-service';
import { loadUnitContext } from './context';
import { fingerprintOf, getDemand, listOpenDemand, recordedDemandLabels, snapshotOf } from './demand-observer';
import { resolveShoppingListId } from '../settings';
import { fetchAllMealieShoppingItems } from '../sync/helpers';
import { checkedInstallations, checkShopLists, type RowCheck } from './list-check';
import { saveRetailerMapping } from './mapping-save';
import { mappingPreviewWithContext } from './mapping-preview';
import { projectDemand, targetKey, type ProjectionDemand } from './projection';
import { getRetailerMapping, getRetailerProduct, listRetailerMappings, listSuggestions, type RetailerMappingRow, type RetailerProductRow } from './retailer-catalog';
import { mappingBaseUnitValid, type TargetKind, type UnitContext } from './units';

/**
 * Map an open shopping list row to a retailer product by voice: offer a few
 * catalogue products with their package amount, then save the one the user
 * picks. All validation of the regular mapping save applies.
 */

const OPTION_LIMIT = 3;
/** A spoken amount that needs more packages than this is almost certainly in the wrong unit. */
const MAX_PACKAGES = 50;

interface RowTarget {
  installation: PluginInstallation;
  providerId: string;
  demand: ProjectionDemand;
  fingerprint: string;
  kind: TargetKind;
  id: string;
  name: string;
  ctx: UnitContext;
}

export interface MappingOption {
  retailerProductId: string;
  name: string;
  brand?: string;
  /** Package size as sold, for example "500 g", or "sold by weight". */
  package: string;
  availability: string;
  /** The target's current, not yet usable preferred product. */
  current?: true;
  /** Base units in one package, or per kilogram sold for products sold by weight; null when it must be asked. */
  packageBaseAmount: number | null;
  baseUnitName: string;
  amountText: string;
  /** What this row alone would become on the retailer list; other rows can share packages. */
  estimate: { packages: number } | { reason: string } | null;
  optionKey: string;
}

function resolveInstallation(installationId?: string): PluginInstallation {
  const candidates = checkedInstallations();
  if (installationId) {
    const match = candidates.find(installation => installation.id === installationId);
    if (!match) throw new ShopApiError(404, 'That installation does not synchronize a retailer list.');
    return match;
  }
  if (candidates.length === 0) throw new ShopApiError(409, 'No retailer has list sync enabled.');
  if (candidates.length > 1) throw new ShopApiError(409, `More than one retailer list is synchronized; pass installationId (${candidates.map(item => `${item.id} = ${item.name}`).join(', ')}).`);
  return candidates[0];
}

/** Resolve the mapping target of an open row the same way projection does. */
async function resolveRowTarget(mealieItemId: string, installationId?: string): Promise<RowTarget> {
  const installation = resolveInstallation(installationId);
  // The row must still be open on the configured Mealie list, exactly as it was last processed.
  const shoppingListId = await resolveShoppingListId();
  if (!shoppingListId) throw new ShopApiError(409, 'No Mealie shopping list is configured.');
  const live = (await fetchAllMealieShoppingItems(shoppingListId)).find(item => item.id === mealieItemId && !item.checked);
  const open = listOpenDemand(shoppingListId).find(row => row.demand.mealieItemId === mealieItemId);
  if (!live || !open) throw new ShopApiError(404, 'This is not an open shopping list item, or it was not processed yet. Run shop.lists.check first.');
  const { revision } = open;
  if (revision.fingerprint !== fingerprintOf(snapshotOf(live))) throw new ShopApiError(409, 'This item changed since it was last processed. Run shop.lists.check first.');
  if (revision.subItemsJson) throw new ShopApiError(409, 'This item combines several products; map those in the app.');
  if (!revision.foodId) throw new ShopApiError(409, 'This item has no Mealie ingredient; select one in Mealie first.');
  const ctx = await loadUnitContext();
  const label = ctx.mealieFoodNames.get(revision.foodId) || recordedDemandLabels().get(mealieItemId) || revision.note || mealieItemId;
  const grocyId = ctx.foodToGrocyProduct.get(revision.foodId);
  const demand: ProjectionDemand = { revisionId: revision.id, mealieItemId, foodId: revision.foodId, unitId: revision.unitId, quantity: revision.quantity, subItems: null, label };
  const base = { installation, providerId: installation.providerId!, demand, fingerprint: revision.fingerprint, ctx };
  return grocyId !== undefined
    ? { ...base, kind: 'grocy_product', id: String(grocyId), name: ctx.grocyProducts.get(grocyId)?.name ?? label }
    : { ...base, kind: 'mealie_food', id: revision.foodId, name: label };
}

function preferredFor(target: RowTarget): RetailerMappingRow | null {
  return listRetailerMappings(target.providerId)
    .find(mapping => mapping.role === 'preferred' && mapping.targetKind === target.kind && mapping.targetId === target.id) ?? null;
}

function describePackage(product: RetailerProductRow): string {
  if (product.measure === 'weight') return 'sold by weight';
  if (product.packageAmount) return `${product.packageAmount}${product.packageUnit ? ` ${product.packageUnit}` : ''}`;
  return 'package size unknown';
}

/** What the row alone would become with this product as its confirmed mapping. */
function projectRow(target: RowTarget, product: RetailerProductRow, baseUnitId: string | null, amount: number): { packages: number } | { reason: string } {
  const projection = projectDemand([target.demand], new Map([[targetKey(target.kind, target.id), {
    retailerProductId: product.externalId, targetKind: target.kind, targetId: target.id,
    packageBaseAmount: amount, packageBaseUnitId: baseUnitId,
    confirmed: true, measure: product.measure === 'weight' ? 'weight' as const : 'unit' as const,
  }]]), target.ctx);
  return projection.lines[0] ? { packages: projection.lines[0].packages } : { reason: projection.review[0]?.reason ?? 'unknown' };
}

/** One offered product, plus the base unit id its amount is expressed in. */
function buildOption(target: RowTarget, product: RetailerProductRow, preferred: RetailerMappingRow | null): { option: MappingOption; baseUnitId: string | null } {
  const input = { providerId: target.providerId, retailerProductId: product.externalId, targetKind: target.kind, targetId: target.id };
  const first = mappingPreviewWithContext(target.ctx, input);
  // A Mealie food uses the unit the product suggests, or a count; a Grocy product its stock unit.
  const baseUnitId = target.kind === 'grocy_product' ? first.baseUnitId : first.suggestedBaseUnit?.id ?? null;
  const preview = target.kind === 'mealie_food' && baseUnitId ? mappingPreviewWithContext(target.ctx, { ...input, baseUnitId }) : first;
  const baseUnitName = preview.baseUnitName ?? (target.kind === 'mealie_food' && !baseUnitId ? 'piece' : 'stock unit');
  const amount = preview.derivation?.amount ?? null;
  const weight = product.measure === 'weight';
  // With an unknown package size, project with 1 to still catch unit and target problems.
  const projected = projectRow(target, product, baseUnitId, amount ?? 1);
  const estimate: MappingOption['estimate'] = 'reason' in projected || amount !== null ? projected : null;
  const optionKey = createHash('sha256').update(JSON.stringify([
    target.demand.mealieItemId, target.fingerprint, target.installation.id, target.kind, target.id,
    product.externalId, baseUnitId, baseUnitName, amount,
    product.packageAmount ?? null, product.packageUnit ?? null, product.measure, preferred?.id ?? null,
  ])).digest('hex').slice(0, 16);
  const amountText = amount === null
    ? `Ask the user how many ${baseUnitName} ${weight ? 'one kilogram sold' : 'one package'} contains.`
    : weight ? `${amount} ${baseUnitName} per kilogram sold` : `${amount} ${baseUnitName} per package`;
  return { baseUnitId, option: {
    retailerProductId: product.externalId,
    name: product.name,
    ...(product.brand ? { brand: product.brand } : {}),
    package: describePackage(product),
    availability: product.availability ?? 'unknown',
    ...(preferred?.retailerProductId === product.externalId ? { current: true as const } : {}),
    packageBaseAmount: amount,
    baseUnitName,
    amountText,
    estimate,
    optionKey,
  } };
}

/** A product can be offered when it is still sold and not mapped to another target. */
function offerable(target: RowTarget, product: RetailerProductRow | null): product is RetailerProductRow {
  if (!product || product.availability === 'discontinued') return false;
  const mapping = getRetailerMapping(target.providerId, product.externalId);
  return !mapping || (mapping.targetKind === target.kind && mapping.targetId === target.id);
}

export async function mappingOptions(input: { mealieItemId: string; query?: string; installationId?: string }) {
  const target = await resolveRowTarget(input.mealieItemId, input.installationId);
  const preferred = preferredFor(target);
  const search = await searchCatalog(target.installation.id, input.query?.trim() || target.name);
  const found = (search?.products ?? []).map(product => getRetailerProduct(target.providerId, product.id));
  const scores = new Map(listSuggestions(target.providerId)
    .filter(suggestion => suggestion.targetKind === target.kind && suggestion.targetId === target.id)
    .map(suggestion => [suggestion.retailerProductId, suggestion.score]));
  const ranked = found
    .map((product, index) => ({ product, index }))
    .sort((a, b) => (scores.get(b.product?.externalId ?? '') ?? -1) - (scores.get(a.product?.externalId ?? '') ?? -1) || a.index - b.index)
    .map(entry => entry.product);
  // An existing preferred product that is not usable yet (unconfirmed or outdated unit) comes first.
  const current = preferred && (!preferred.confirmed || !mappingBaseUnitValid(target.ctx, { ...preferred, targetKind: preferred.targetKind as TargetKind }))
    ? getRetailerProduct(target.providerId, preferred.retailerProductId) : null;
  const options: MappingOption[] = [];
  for (const product of [current, ...ranked]) {
    if (options.length >= OPTION_LIMIT) break;
    if (!offerable(target, product) || options.some(option => option.retailerProductId === product.externalId)) continue;
    const { option } = buildOption(target, product, preferred);
    // Skip products this row could never be projected onto, for example for lack of a unit conversion.
    if (option.estimate && 'reason' in option.estimate) continue;
    options.push(option);
  }
  return {
    mealieItemId: input.mealieItemId,
    item: target.demand.label,
    target: { kind: target.kind, name: target.name },
    installationId: target.installation.id,
    retailer: target.installation.name,
    catalog: search?.status ?? 'offline',
    ...(search?.message ? { catalogMessage: search.message } : {}),
    options,
    instructions: 'Read each option with its amountText. After the user picks one, call shop.mappings.choose with its retailerProductId and optionKey and the amount the user agreed to as packageBaseAmount.',
  };
}

export async function chooseMapping(input: { mealieItemId: string; retailerProductId: string; optionKey: string; packageBaseAmount: number; installationId?: string }) {
  const target = await resolveRowTarget(input.mealieItemId, input.installationId);
  const preferred = preferredFor(target);
  const product = getRetailerProduct(target.providerId, input.retailerProductId);
  if (!offerable(target, product)) throw new ShopApiError(409, 'This product cannot be chosen for this item any more. Ask for options again.');
  const { option, baseUnitId } = buildOption(target, product, preferred);
  if (option.optionKey !== input.optionKey) throw new ShopApiError(409, 'The options changed since they were offered. Ask for options again.');
  if (option.estimate && 'reason' in option.estimate) throw new ShopApiError(409, `This item could not be put on the list with this product (${option.estimate.reason}). Choose another product.`);
  if (option.packageBaseAmount !== null && Math.abs(option.packageBaseAmount - input.packageBaseAmount) > 1e-9) {
    throw new ShopApiError(409, `Use the amount that was read out (${option.amountText}), or change it in the app.`);
  }
  const withAmount = projectRow(target, product, baseUnitId, input.packageBaseAmount);
  if ('reason' in withAmount) throw new ShopApiError(409, `This item could not be put on the list with that amount (${withAmount.reason}).`);
  if (withAmount.packages < 1 || withAmount.packages > MAX_PACKAGES) {
    throw new ShopApiError(409, `With that amount this item would need ${withAmount.packages} packages. Check the amount per package.`);
  }
  const saved = await saveRetailerMapping({
    providerId: target.providerId,
    retailerProductId: product.externalId,
    targetKind: target.kind,
    targetId: target.id,
    targetName: target.name,
    role: 'preferred',
    baseUnitId,
    baseUnitName: option.baseUnitName,
    packageBaseAmount: input.packageBaseAmount,
    confirm: true,
  }, {
    // The preferred product may have changed during the catalogue check.
    beforeWrite: () => {
      if ((preferredFor(target)?.id ?? null) !== (preferred?.id ?? null)
        || getDemand(input.mealieItemId)?.latestRevisionId !== target.demand.revisionId) {
        throw new ShopApiError(409, 'The item or its mapping changed meanwhile. Ask for options again.');
      }
    },
  });
  const replaced = preferred && preferred.retailerProductId !== product.externalId ? preferred.retailerProductName : null;
  let listStatus: Pick<RowCheck, 'status' | 'reason' | 'hint'> | { error: string };
  try {
    const check = await checkShopLists({ installationId: target.installation.id, itemId: input.mealieItemId });
    const row = check.item;
    listStatus = !row ? { error: check.retailers.length ? 'The item is no longer open on the shopping list.' : check.message }
      // Without a fresh projection the row may still reflect the previous mapping.
      : check.refresh?.demand !== 'done' ? { status: 'pending', reason: 'not_refreshed', hint: 'Saved; the next automatic sync puts it on the list.' }
      // The row can still be on the list as the old product when the refresh did not complete.
      : row.status === 'on_list' && row.retailerProductId !== product.externalId
        ? { status: 'needs_attention', reason: 'old_product', hint: `Still on the list as ${row.product}; the next sync replaces it.` }
        : { status: row.status, ...(row.reason ? { reason: row.reason } : {}), ...(row.hint ? { hint: row.hint } : {}) };
  } catch (error) {
    listStatus = { error: error instanceof Error ? error.message : String(error) };
  }
  return {
    saved: {
      product: saved.mapping.retailerProductName,
      target: saved.mapping.targetName,
      packageBaseAmount: saved.mapping.packageBaseAmount,
      baseUnitName: saved.mapping.packageBaseUnitName ?? option.baseUnitName,
      warnings: saved.warnings,
      ...(replaced ? { replaced } : {}),
    },
    listStatus,
    installation: getInstallation(target.installation.id)?.name ?? target.installation.name,
  };
}
