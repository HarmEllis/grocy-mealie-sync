import { desc, eq, inArray } from 'drizzle-orm';
import { db } from '../db';
import { checkLifecycles, productMappings, receiptLines, receipts, reconciliationLinks } from '../db/schema';
import { listOpenDemand, recordedDemandLabels } from './demand-observer';
import { listInstallations, type PluginInstallation } from '../plugins/installations';
import { getPluginGateway } from '../plugins/runtime';
import { listDiscrepancies } from './discrepancies';
import { listEffects } from './ledger';
import { getPendingListApply, listLineRecords, listReplacementBlocks, type ListReplacementBlock } from './list-sync';
import { manualNoteProductIds } from './note-preferences';
import { listActiveExports } from './projection';
import { getReceiptCursor } from './receipts';
import { listRetailerMappings, listRetailerProducts } from './retailer-catalog';
import { getProjectionReview } from './projection-diagnostics';
import { getLastListSync } from './status';

export interface InstallationView {
  id: string;
  name: string;
  tokenHint: string;
  providerId: string | null;
  providerLabel: string | null;
  accountLabel: string | null;
  authState: string | null;
  pluginName: string | null;
  pluginVersion: string | null;
  capabilities: string[];
  features?: string[];
  connected: boolean;
  connectedAt: string | null;
  lastSeenAt: string | null;
  createdAt: string;
  settings: PluginInstallation['settings'];
  receiptCursor: { lastPullAt: string | null; lastError: string | null; resuming: boolean } | null;
  pendingListApply: boolean;
  lastListSync?: ReturnType<typeof getLastListSync>;
  /** Preferred retailer products this account shows as a text note by choice. */
  manualNoteProductIds?: string[];
  listReplacementBlocks?: ListReplacementBlock[];
}

export function installationViews(): InstallationView[] {
  const gateway = getPluginGateway();
  return listInstallations().map((installation) => {
    const session = gateway?.getSession(installation.id) ?? null;
    const manifest = session?.hello ?? installation.manifest;
    const cursor = installation.accountKey ? getReceiptCursor(installation.id, installation.accountKey) : null;
    return {
      id: installation.id,
      name: installation.name,
      tokenHint: installation.tokenHint,
      providerId: installation.providerId,
      providerLabel: installation.providerLabel,
      accountLabel: installation.accountLabel,
      authState: installation.authState,
      pluginName: manifest?.pluginName ?? null,
      pluginVersion: manifest?.pluginVersion ?? null,
      capabilities: manifest?.capabilities ?? [],
      features: manifest?.features ?? [],
      connected: Boolean(session),
      connectedAt: session?.connectedAt.toISOString() ?? null,
      lastSeenAt: installation.lastSeenAt?.toISOString() ?? null,
      createdAt: installation.createdAt.toISOString(),
      settings: installation.settings,
      receiptCursor: cursor ? {
        lastPullAt: cursor.lastPullAt?.toISOString() ?? null,
        lastError: cursor.lastError,
        resuming: Boolean(cursor.pageCursor),
      } : null,
      pendingListApply: Boolean(getPendingListApply(installation.id)),
      lastListSync: getLastListSync(installation.id),
      manualNoteProductIds: manualNoteProductIds(installation.id),
      listReplacementBlocks: listReplacementBlocks(installation.id),
    };
  });
}

/** Everything the Shopping page shows, read in one go. */
export function shopOverview() {
  const installations = installationViews();
  const productNames = new Map(listRetailerProducts().map(product => [`${product.providerId}:${product.externalId}`, product.name]));
  const providerOf = new Map(installations.map(installation => [installation.id, installation.providerId]));
  const nameOf = (installationId: string, retailerProductId: string) =>
    productNames.get(`${providerOf.get(installationId)}:${retailerProductId}`) ?? retailerProductId;

  const exports = listActiveExports().map(row => ({
    id: row.id,
    installationId: row.installationId,
    retailerProductId: row.retailerProductId,
    productName: nameOf(row.installationId, row.retailerProductId),
    packages: row.packages,
    baseAmount: row.baseAmount,
    createdAt: row.createdAt.toISOString(),
  }));

  const lines = installations.flatMap(installation => listLineRecords(installation.id).map(row => ({
    installationId: installation.id,
    retailerProductId: row.retailerProductId,
    /** `note`: free-text replacement for a discontinued product. */
    kind: row.kind,
    noteText: row.noteText,
    productName: nameOf(installation.id, row.retailerProductId),
    managedQty: row.managedQty,
    baselineUserQty: row.baselineUserQty,
    lastWrittenQty: row.lastWrittenQty,
    pausedReason: row.pausedReason,
    pausedObservedQty: row.pausedObservedQty,
  })));

  const retailerMappings = new Map(listRetailerMappings().map(mapping => [`${mapping.providerId}:${mapping.retailerProductId}`, mapping]));
  const recentReceipts = db.select().from(receipts).orderBy(desc(receipts.purchasedAt)).limit(50).all();
  const receiptIds = recentReceipts.map(row => row.id);
  const lineRows = receiptIds.length > 0 ? db.select().from(receiptLines).where(inArray(receiptLines.receiptId, receiptIds)).all() : [];
  const lineIds = lineRows.map(row => row.id);
  const links = lineIds.length > 0 ? db.select().from(reconciliationLinks).where(inArray(reconciliationLinks.receiptLineId, lineIds)).all() : [];
  const receiptViews = recentReceipts.map(receipt => ({
    id: receipt.id,
    installationId: receipt.installationId,
    externalReceiptId: receipt.externalReceiptId,
    providerId: receipt.providerId,
    referenceOnly: receipt.status === 'reference_only' || receipt.status === 'ignored_before_activation',
    purchasedAt: receipt.purchasedAt.toISOString(),
    storeLabel: receipt.storeLabel,
    totalCents: receipt.totalCents,
    status: receipt.status,
    lines: lineRows.filter(line => line.receiptId === receipt.id).sort((a, b) => a.lineNo - b.lineNo).map(line => ({
      id: line.id,
      lineNo: line.lineNo,
      kind: line.kind,
      retailerProductId: line.retailerProductId,
      description: line.description,
      mapping: retailerMappings.get(`${receipt.providerId}:${line.retailerProductId}`) ?? null,
      quantity: line.quantity,
      unit: line.unit,
      amountCents: line.amountCents,
      status: line.status,
      reviewReason: line.reviewReason,
      links: links.filter(link => link.receiptLineId === line.id).map(link => ({
        kind: link.kind, baseAmount: link.baseAmount, mealieItemId: link.mealieItemId, lifecycleId: link.lifecycleId, effectId: link.effectId,
      })),
    })),
  }));

  const review = receiptViews.flatMap(receipt => receipt.lines
    .filter(line => line.status === 'review')
    .map(line => ({ ...line, receiptId: receipt.id, purchasedAt: receipt.purchasedAt, installationId: receipt.installationId })));

  const attention = listEffects({ statuses: ['unknown', 'not_applied'] }).map(effect => ({
    id: effect.id,
    kind: effect.kind,
    sourceKind: effect.sourceKind,
    sourceRef: effect.sourceRef,
    status: effect.status,
    attempts: effect.attempts,
    payload: effect.payload,
    evidence: effect.evidence,
    error: effect.error,
    updatedAt: effect.updatedAt.toISOString(),
  }));

  const recentChecks = db.select().from(checkLifecycles).where(eq(checkLifecycles.status, 'completed'))
    .orderBy(desc(checkLifecycles.checkedObservedAt)).limit(50).all()
    .map(lifecycle => ({
      id: lifecycle.id,
      mealieItemId: lifecycle.mealieItemId,
      grocyProductId: lifecycle.grocyProductId,
      quantity: lifecycle.quantity,
      checkedObservedAt: lifecycle.checkedObservedAt.toISOString(),
    }));

  const discrepancyViews = listDiscrepancies('open').map(row => {
    let evidence: unknown = null;
    try {
      evidence = JSON.parse(row.evidenceJson);
    } catch {
      evidence = null;
    }
    return { id: row.id, kind: row.kind, receiptLineId: row.receiptLineId, lifecycleId: row.lifecycleId, evidence, createdAt: row.createdAt.toISOString() };
  });

  const foodNames = new Map(db.select().from(productMappings).all().map(row => [row.mealieFoodId, row.mealieFoodName]));
  const labels = recordedDemandLabels();
  const open = listOpenDemand();
  const openRevisionIds = new Set(open.map(({ revision }) => revision.id));
  const projectionReview = installations.filter(installation => installation.settings.listSyncEnabled)
    .flatMap(installation => getProjectionReview(installation.id)
      .filter(row => openRevisionIds.has(row.revisionId))
      .map(row => ({ ...row, installationId: installation.id })));
  const openDemand = open.map(({ demand, revision }) => ({
    mealieItemId: demand.mealieItemId,
    label: labels.get(demand.mealieItemId) || (revision.foodId && foodNames.get(revision.foodId)) || revision.note || `Shopping item ${demand.mealieItemId}`,
    quantity: revision.quantity,
    observedAt: revision.observedAt.toISOString(),
  }));

  return { installations, exports, lines, receipts: receiptViews, review, effects: attention, discrepancies: discrepancyViews, recentChecks, openDemand, projectionReview };
}

export type ShopOverview = ReturnType<typeof shopOverview>;

const SUMMARY_RECEIPTS = 10;
const SUMMARY_SHORT_LIST = 20;
const SUMMARY_LONG_LIST = 50;

/**
 * The overview without receipt lines, payloads or evidence, and with every
 * variable list capped (its total in `<name>Count`), for MCP clients with a
 * small context. The full overview can exceed 500 KB.
 */
export function summarizeShopOverview(overview: ShopOverview) {
  const { receipts, review, recentChecks, effects, discrepancies, exports, lines, openDemand, projectionReview, ...rest } = overview;
  return {
    ...rest,
    exports: exports.slice(0, SUMMARY_LONG_LIST),
    exportCount: exports.length,
    lines: lines.slice(0, SUMMARY_LONG_LIST),
    lineCount: lines.length,
    openDemand: openDemand.slice(0, SUMMARY_LONG_LIST),
    openDemandCount: openDemand.length,
    projectionReview: projectionReview.slice(0, SUMMARY_LONG_LIST),
    projectionReviewCount: projectionReview.length,
    effects: effects.slice(0, SUMMARY_SHORT_LIST).map(effect => ({
      id: effect.id, kind: effect.kind, status: effect.status, attempts: effect.attempts, error: effect.error, updatedAt: effect.updatedAt,
    })),
    effectCount: effects.length,
    discrepancies: discrepancies.slice(0, SUMMARY_SHORT_LIST).map(row => ({
      id: row.id, kind: row.kind, receiptLineId: row.receiptLineId, lifecycleId: row.lifecycleId, createdAt: row.createdAt,
    })),
    discrepancyCount: discrepancies.length,
    receipts: receipts.slice(0, SUMMARY_RECEIPTS).map(({ lines: receiptLines, ...receipt }) => ({
      ...receipt,
      lineCount: receiptLines.length,
      lineStatuses: receiptLines.reduce<Record<string, number>>((counts, line) => {
        counts[line.status] = (counts[line.status] ?? 0) + 1;
        return counts;
      }, {}),
    })),
    receiptCount: receipts.length,
    review: review.slice(0, SUMMARY_SHORT_LIST).map(line => ({
      id: line.id, receiptId: line.receiptId, purchasedAt: line.purchasedAt, installationId: line.installationId,
      retailerProductId: line.retailerProductId, description: line.description, quantity: line.quantity, unit: line.unit,
      reviewReason: line.reviewReason, mapped: Boolean(line.mapping),
    })),
    reviewCount: review.length,
    recentChecks: recentChecks.slice(0, SUMMARY_SHORT_LIST),
    recentCheckCount: recentChecks.length,
    detail: 'summary' as const,
  };
}
