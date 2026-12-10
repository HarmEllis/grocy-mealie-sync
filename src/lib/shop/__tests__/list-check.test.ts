import { beforeEach, expect, it, vi } from 'vitest';
const mocked = vi.hoisted(() => ({
  items: [] as unknown[],
  context: null as unknown,
  list: { listId: 'L', lines: [] as Array<{ lineId: string; retailerProductId: string | null; description: string; quantity: number }> },
  session: { hello: { capabilities: ['list', 'catalog'], authState: 'authenticated' } } as unknown,
  lockBusy: false,
  mealieError: null as Error | null,
  shoppingListId: 'list' as string | null,
  sync: vi.fn(async () => ({ status: 'ok', applied: 0, conflicts: 0, failed: 0, paused: 0 })),
}));
vi.mock('@/lib/db', async () => { const { createTestDb } = await import('@/test-utils/test-db'); return { db: createTestDb() }; });
vi.mock('@/lib/settings', () => ({ resolveShoppingListId: async () => mocked.shoppingListId }));
vi.mock('@/lib/sync/helpers', () => ({ fetchAllMealieShoppingItems: async () => { if (mocked.mealieError) throw mocked.mealieError; return mocked.items; } }));
vi.mock('../context', () => ({ loadUnitContext: async () => mocked.context }));
vi.mock('@/lib/history-store', () => ({ recordHistoryRun: vi.fn(async () => null) }));
vi.mock('@/lib/plugins/runtime', () => ({
  getPluginGateway: () => ({
    getSession: () => mocked.session,
    call: async (_id: string, method: string) => { if (method === 'list.read') return mocked.list; throw new Error(`unexpected ${method}`); },
  }),
  setShopWorker: vi.fn(),
  getShopWorker: () => null,
}));
vi.mock('../list-sync', async () => ({ ...await vi.importActual<typeof import('../list-sync')>('../list-sync'), syncInstallationList: mocked.sync }));
vi.mock('@/lib/use-cases/shared/sync-lock', async () => {
  const actual = await vi.importActual<typeof import('@/lib/use-cases/shared/sync-lock')>('@/lib/use-cases/shared/sync-lock');
  return { ...actual, runWithSyncLock: async (_deps: unknown, operation: () => Promise<unknown>) => {
    if (mocked.lockBusy) throw new actual.SyncLockTimeoutError(1);
    return operation();
  } };
});
import { randomUUID } from 'crypto';
import { db } from '@/lib/db';
import { appMeta, demandRevisions, demands, pluginInstallations, retailerMappings, retailerProducts, retailerSuggestions, shopCatalogSearches, shopExportAllocations, shopExports, shopListLines } from '@/lib/db/schema';
import { createInstallation, pinListId, recordHello, updateInstallationSettings } from '@/lib/plugins/installations';
import { emptyUnitContext } from '../units';
import { runShopDemandStep } from '../worker';
import { upsertRetailerMapping, upsertRetailerProducts } from '../retailer-catalog';
import { checkShopLists } from '../list-check';

let installationId: string;
const tomato = (id: string, quantity = 1) => ({ id, shoppingListId: 'list', foodId: 'tomatoes', food: { name: 'Cherry tomaten' }, quantity, checked: false });
function record(values: Partial<typeof shopListLines.$inferInsert>) {
  db.insert(shopListLines).values({ id: randomUUID(), installationId, retailerProductId: '123', kind: 'product', lineId: 'line', managedQty: 1, baselineUserQty: 0, lastWrittenQty: 1, updatedAt: new Date(), ...values }).run();
}
async function check(options: { refresh?: boolean; itemId?: string } = { refresh: false }) {
  const result = await checkShopLists(options);
  return { result, retailer: result.retailers[0] };
}

beforeEach(async () => {
  for (const table of [appMeta, demands, demandRevisions, pluginInstallations, retailerMappings, retailerProducts, retailerSuggestions, shopCatalogSearches, shopExports, shopExportAllocations, shopListLines]) db.delete(table).run();
  const ctx = emptyUnitContext();
  ctx.foodToGrocyProduct.set('tomatoes', 1);
  ctx.grocyProducts.set(1, { id: 1, name: 'Cherry tomaten', quIdStock: 1, quIdPurchase: 1, parentProductId: null, noOwnStock: false });
  mocked.context = ctx;
  mocked.items = [tomato('row')];
  mocked.list = { listId: 'L', lines: [{ lineId: 'line', retailerProductId: '123', description: 'AH Cherry tomaten', quantity: 1 }] };
  mocked.session = { hello: { capabilities: ['list', 'catalog'], authState: 'authenticated' } };
  mocked.lockBusy = false;
  mocked.mealieError = null;
  mocked.shoppingListId = 'list';
  mocked.sync.mockClear();
  installationId = createInstallation('AH household').installation.id;
  recordHello(installationId, { pluginName: 'AH', pluginVersion: 'test', providerId: 'ah', providerLabel: 'AH', accountKey: 'synthetic', accountLabel: 'Synthetic', protocolVersions: [1], capabilities: ['auth', 'catalog', 'list'], authState: 'authenticated' });
  updateInstallationSettings(installationId, { listSyncEnabled: true });
  pinListId(installationId, 'L');
  upsertRetailerProducts('ah', [{ id: '123', name: 'AH Cherry tomaten', measure: 'unit' }]);
  upsertRetailerMapping({ providerId: 'ah', retailerProductId: '123', targetKind: 'grocy_product', targetId: '1', targetName: 'Cherry tomaten', role: 'preferred', baseUnitId: '1', baseUnitName: 'piece', packageBaseAmount: 1, confirm: true });
  await runShopDemandStep();
});

it('is ready when every open row is on the live retailer list after a refresh', async () => {
  record({});
  const { result, retailer } = await check({ refresh: true });
  expect(result.ready).toBe(true);
  expect(retailer).toMatchObject({ list: 'live', onList: ['Cherry tomaten'], attention: [], counts: { on_list: 1 } });
  // Without a fresh projection a changed mapping could go unnoticed, so it is never "ready".
  const stale = await check();
  expect(stale.result).toMatchObject({ ready: false, message: expect.stringContaining('not verified') });
});

it('does not count a household line the app never wrote', async () => {
  const { retailer } = await check();
  expect(retailer.attention).toEqual([expect.objectContaining({ mealieItemId: 'row', reason: 'not_on_list' })]);
});

it('only counts the line the app owns', async () => {
  record({ lineId: 'gone' });
  const { retailer } = await check();
  expect(retailer.attention).toEqual([expect.objectContaining({ mealieItemId: 'row', reason: 'not_on_list' })]);
});

it('accepts an identical replacement note, also when the household wrote it', async () => {
  upsertRetailerProducts('ah', [{ id: '123', name: 'AH Cherry tomaten', measure: 'unit', availability: 'discontinued' }]);
  mocked.list.lines = [{ lineId: 'note', retailerProductId: null, description: 'Cherry tomaten — 1 piece', quantity: 1 }];
  expect((await check()).retailer).toMatchObject({ onList: ['Cherry tomaten'], attention: [] });
  mocked.list.lines[0].description = 'Cherry tomaten — 3 piece';
  expect((await check()).retailer.attention).toEqual([expect.objectContaining({ mealieItemId: 'row', status: 'needs_attention' })]);
});

it('returns one requested row uncapped', async () => {
  record({});
  expect((await check({ refresh: false, itemId: 'row' })).result.item).toMatchObject({ mealieItemId: 'row', status: 'on_list', retailerProductId: '123' });
  expect((await check({ refresh: false, itemId: 'gone' })).result.item).toBeNull();
});

it('compares a shared package export once for every contributing row', async () => {
  mocked.items = [tomato('a'), tomato('b')];
  await runShopDemandStep();
  record({ managedQty: 2, lastWrittenQty: 2 });
  expect((await check()).retailer.counts.needs_attention).toBe(2);
  mocked.list.lines[0].quantity = 2;
  expect((await check({ refresh: true })).result.ready).toBe(true);
});

it('never counts units the household added itself', async () => {
  record({ baselineUserQty: 5 });
  mocked.list.lines[0].quantity = 5;
  const { result, retailer } = await check();
  expect(result.ready).toBe(false);
  expect(retailer.attention).toEqual([expect.objectContaining({ mealieItemId: 'row', status: 'needs_attention', reason: 'quantity_short', listQuantity: 5 })]);
});

it('explains paused and missing lines, unmapped and unprocessed rows', async () => {
  record({ pausedReason: 'reduced_by_other' });
  mocked.list.lines = [];
  mocked.items = [tomato('row'), { id: 'basil', shoppingListId: 'list', foodId: 'basil', food: { name: 'Basil' }, quantity: 1, checked: false }];
  await runShopDemandStep();
  mocked.items.push({ id: 'new', shoppingListId: 'list', foodId: 'tomatoes', food: { name: 'Cherry tomaten' }, quantity: 3, checked: false });
  const { retailer } = await check();
  expect(retailer.attention).toEqual(expect.arrayContaining([
    expect.objectContaining({ mealieItemId: 'row', status: 'needs_attention', reason: 'paused_reduced_by_other' }),
    expect.objectContaining({ mealieItemId: 'basil', status: 'not_mapped', reason: 'no_retailer_mapping' }),
    expect.objectContaining({ mealieItemId: 'new', status: 'pending' }),
  ]));
});

it('treats a row edited after the last projection as pending', async () => {
  record({});
  mocked.items = [tomato('row', 4)];
  expect((await check()).retailer.attention).toEqual([expect.objectContaining({ mealieItemId: 'row', status: 'pending' })]);
});

it('is never ready without a live read of the pinned list', async () => {
  record({});
  mocked.list = { ...mocked.list, listId: 'other' };
  let outcome = await check();
  expect(outcome.result.ready).toBe(false);
  expect(outcome.retailer).toMatchObject({ list: 'stored', onList: ['Cherry tomaten'] });
  expect(outcome.retailer.listMessage).toContain('different retailer list');

  mocked.session = null;
  outcome = await check();
  expect(outcome.result.ready).toBe(false);
  expect(outcome.result.message).toContain('not verified');
});

it('refreshes demand and the retailer list, but never writes when the demand step did not run', async () => {
  record({});
  const done = await check({ refresh: true });
  expect(done.result.refresh).toEqual({ demand: 'done', lists: { [installationId]: 'ok' } });
  expect(mocked.sync).toHaveBeenCalledOnce();

  mocked.sync.mockClear();
  mocked.lockBusy = true;
  const busy = await check({ refresh: true });
  expect(busy.result.refresh).toEqual({ demand: 'busy', lists: { [installationId]: 'not_run' } });
  expect(mocked.sync).not.toHaveBeenCalled();

  // Without a Mealie list the old exports stay, so they must not be written either.
  mocked.lockBusy = false;
  mocked.shoppingListId = null;
  const skipped = await check({ refresh: true });
  expect(skipped.result.refresh).toEqual({ demand: 'skipped', lists: { [installationId]: 'not_run' } });
  expect(mocked.sync).not.toHaveBeenCalled();
});

it('says so when Mealie cannot be read instead of reporting an empty list', async () => {
  mocked.mealieError = new Error('down');
  const { result } = await check();
  expect(result).toMatchObject({ ready: false, message: 'The Mealie shopping list could not be read.' });
});
