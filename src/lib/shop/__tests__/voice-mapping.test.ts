import { beforeEach, expect, it, vi } from 'vitest';
const mocked = vi.hoisted(() => ({
  items: [] as unknown[],
  context: null as unknown,
  catalog: [] as unknown[],
  sync: vi.fn(async () => ({ status: 'ok', applied: 1, conflicts: 0, failed: 0, paused: 0 })),
}));
vi.mock('@/lib/db', async () => { const { createTestDb } = await import('@/test-utils/test-db'); return { db: createTestDb() }; });
vi.mock('@/lib/settings', () => ({ resolveShoppingListId: async () => 'list' }));
vi.mock('@/lib/sync/helpers', () => ({ fetchAllMealieShoppingItems: async () => mocked.items }));
vi.mock('../context', () => ({ loadUnitContext: async () => mocked.context }));
vi.mock('@/lib/history-store', () => ({ recordHistoryRun: vi.fn(async () => null) }));
vi.mock('@/lib/grocy/types', async () => ({ ...await vi.importActual<typeof import('@/lib/grocy/types')>('@/lib/grocy/types'),
  getGrocyEntities: async (entity: string) => entity === 'products' ? [{ id: 1, name: 'Cherry tomaten', qu_id_stock: 1 }] : [{ id: 1, name: 'piece' }] }));
vi.mock('../product-inventory', async () => ({ ...await vi.importActual<typeof import('../product-inventory')>('../product-inventory'),
  loadAllMealieUnits: async () => [{ id: 'g', name: 'gram' }] }));
vi.mock('@/lib/plugins/runtime', () => ({
  getPluginGateway: () => ({
    getSession: () => ({ sessionId: 's', hello: { capabilities: ['list', 'catalog'], authState: 'authenticated', accountKey: 'synthetic' } }),
    listSessions: () => [],
    call: async (_id: string, method: string, params: { ids?: string[] }) => {
      if (method === 'catalog.search') return { products: mocked.catalog };
      if (method === 'catalog.get') return { products: (mocked.catalog as Array<{ id: string }>).filter(product => params.ids?.includes(product.id)) };
      if (method === 'list.read') return { listId: 'L', lines: [] };
      throw new Error(`unexpected ${method}`);
    },
  }),
  setShopWorker: vi.fn(),
  getShopWorker: () => null,
}));
vi.mock('../list-sync', async () => ({ ...await vi.importActual<typeof import('../list-sync')>('../list-sync'), syncInstallationList: mocked.sync }));
vi.mock('@/lib/use-cases/shared/sync-lock', async () => ({
  ...await vi.importActual<typeof import('@/lib/use-cases/shared/sync-lock')>('@/lib/use-cases/shared/sync-lock'),
  runWithSyncLock: async (_deps: unknown, operation: () => Promise<unknown>) => operation(),
}));
import { db } from '@/lib/db';
import { appMeta, demandRevisions, demands, pluginInstallations, retailerMappings, retailerProducts, retailerSuggestions, shopCatalogSearches, shopExportAllocations, shopExports, shopListLines } from '@/lib/db/schema';
import { createInstallation, pinListId, recordHello, updateInstallationSettings } from '@/lib/plugins/installations';
import { clearCatalogSearchCache } from '../catalog-service';
import { emptyUnitContext } from '../units';
import { runShopDemandStep } from '../worker';
import { getRetailerMapping, upsertRetailerMapping, upsertRetailerProducts } from '../retailer-catalog';
import { chooseMapping, mappingOptions } from '../voice-mapping';

const product = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `AH ${id}`, measure: 'unit', packageAmount: 1, packageUnit: 'stuk', availability: 'available', ...extra });

beforeEach(async () => {
  for (const table of [appMeta, demands, demandRevisions, pluginInstallations, retailerMappings, retailerProducts, retailerSuggestions, shopCatalogSearches, shopExports, shopExportAllocations, shopListLines]) db.delete(table).run();
  clearCatalogSearchCache();
  const ctx = emptyUnitContext();
  ctx.foodToGrocyProduct.set('tomatoes', 1);
  ctx.grocyProducts.set(1, { id: 1, name: 'Cherry tomaten', quIdStock: 1, quIdPurchase: 1, parentProductId: null, noOwnStock: false });
  ctx.grocyUnitNames.set(1, 'piece');
  ctx.mealieFoodNames.set('cheese', 'Kaas');
  ctx.mealieUnits.set('g', { id: 'g', name: 'gram', abbreviation: 'g', standardUnit: 'g', standardQuantity: 1 });
  mocked.context = ctx;
  mocked.items = [
    { id: 'row', shoppingListId: 'list', foodId: 'tomatoes', food: { name: 'Cherry tomaten' }, quantity: 2, checked: false },
    { id: 'cheese-row', shoppingListId: 'list', foodId: 'cheese', food: { name: 'Kaas' }, quantity: 500, unitId: 'g', checked: false },
    { id: 'note-row', shoppingListId: 'list', note: 'iets lekkers', quantity: 1, checked: false },
  ];
  mocked.catalog = [product('a'), product('discontinued', { availability: 'discontinued' }), product('taken'), product('b'), product('c'), product('d')];
  const installationId = createInstallation('AH household').installation.id;
  recordHello(installationId, { pluginName: 'AH', pluginVersion: 'test', providerId: 'ah', providerLabel: 'AH', accountKey: 'synthetic', accountLabel: 'Synthetic', protocolVersions: [1], capabilities: ['auth', 'catalog', 'list'], authState: 'authenticated' });
  updateInstallationSettings(installationId, { listSyncEnabled: true });
  pinListId(installationId, 'L');
  upsertRetailerProducts('ah', [product('taken') as never]);
  upsertRetailerMapping({ providerId: 'ah', retailerProductId: 'taken', targetKind: 'mealie_food', targetId: 'other', targetName: 'Other', role: 'preferred', baseUnitId: null, baseUnitName: null, packageBaseAmount: 1, confirm: true });
  await runShopDemandStep();
});

it('offers three products that can still be mapped, suggestions first, with amount and estimate', async () => {
  db.insert(retailerSuggestions).values({ id: 's', providerId: 'ah', retailerProductId: 'c', targetKind: 'grocy_product', targetId: '1', targetName: 'Cherry tomaten', score: 0.9, status: 'pending', createdAt: new Date() }).run();
  const result = await mappingOptions({ mealieItemId: 'row' });
  expect(result.target).toEqual({ kind: 'grocy_product', name: 'Cherry tomaten' });
  expect(result.options.map(option => option.retailerProductId)).toEqual(['c', 'a', 'b']);
  expect(result.options[0]).toMatchObject({ packageBaseAmount: 1, baseUnitName: 'piece', amountText: '1 piece per package', estimate: { packages: 2 } });
});

it('puts an unconfirmed preferred product first', async () => {
  upsertRetailerProducts('ah', [product('b') as never]);
  upsertRetailerMapping({ providerId: 'ah', retailerProductId: 'b', targetKind: 'grocy_product', targetId: '1', targetName: 'Cherry tomaten', role: 'preferred', baseUnitId: '1', baseUnitName: 'piece', packageBaseAmount: null, confirm: false });
  const result = await mappingOptions({ mealieItemId: 'row' });
  expect(result.options[0]).toMatchObject({ retailerProductId: 'b', current: true });
});

it('describes products sold by weight per kilogram for a Mealie-only food', async () => {
  mocked.catalog = [product('kaas', { measure: 'weight', packageAmount: undefined, packageUnit: undefined })];
  const result = await mappingOptions({ mealieItemId: 'cheese-row' });
  expect(result.target).toEqual({ kind: 'mealie_food', name: 'Kaas' });
  expect(result.options).toEqual([expect.objectContaining({ baseUnitName: 'gram', packageBaseAmount: 1000, amountText: '1000 gram per kilogram sold' })]);
});

it('refuses rows without an ingredient', async () => {
  await expect(mappingOptions({ mealieItemId: 'note-row' })).rejects.toThrow('no Mealie ingredient');
  await expect(mappingOptions({ mealieItemId: 'missing' })).rejects.toThrow('not an open shopping list item');
});

it('saves the chosen product as a confirmed preferred mapping and reports the list status', async () => {
  const { options } = await mappingOptions({ mealieItemId: 'row' });
  const result = await chooseMapping({ mealieItemId: 'row', retailerProductId: 'a', optionKey: options[0].optionKey, packageBaseAmount: 1 });
  expect(getRetailerMapping('ah', 'a')).toMatchObject({ targetKind: 'grocy_product', targetId: '1', role: 'preferred', confirmed: true, packageBaseAmount: 1 });
  expect(result.saved).toMatchObject({ product: 'AH a', packageBaseAmount: 1, baseUnitName: 'piece' });
  expect(mocked.sync).toHaveBeenCalled();
  expect(result.listStatus).toMatchObject({ status: 'needs_attention', reason: 'not_on_list' });
});

it('refuses a different amount than the one read out, and a row edited in Mealie', async () => {
  const { options } = await mappingOptions({ mealieItemId: 'row' });
  await expect(chooseMapping({ mealieItemId: 'row', retailerProductId: 'a', optionKey: options[0].optionKey, packageBaseAmount: 6 }))
    .rejects.toThrow('Use the amount that was read out');
  (mocked.items[0] as { quantity: number }).quantity = 5;
  await expect(chooseMapping({ mealieItemId: 'row', retailerProductId: 'a', optionKey: options[0].optionKey, packageBaseAmount: 1 }))
    .rejects.toThrow('changed since it was last processed');
  expect(getRetailerMapping('ah', 'a')).toBeNull();
});

it('refuses a stale option when the package data changed', async () => {
  const { options } = await mappingOptions({ mealieItemId: 'row' });
  upsertRetailerProducts('ah', [product('a', { packageAmount: 6 }) as never]);
  await expect(chooseMapping({ mealieItemId: 'row', retailerProductId: 'a', optionKey: options[0].optionKey, packageBaseAmount: 1 }))
    .rejects.toThrow('options changed');
  expect(getRetailerMapping('ah', 'a')).toBeNull();
});
