import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import packageJson from '../../package.json';
import {
  addStock,
  consumeStock,
  createInventoryEntry,
  deleteInventoryEntry,
  getInventoryEntry,
  getInventoryStock,
  listInventoryEntries,
  markStockOpened,
  setStock,
  updateInventoryEntry,
} from '@/lib/use-cases/inventory/manage';
import {
  getHistoryRunResource,
  listHistoryActivityResource,
  listRecentHistoryResource,
} from '@/lib/use-cases/history/read';
import {
  removeProductMapping,
  removeUnitMapping,
  upsertProductMapping,
  upsertUnitMapping,
} from '@/lib/use-cases/mappings/manage';
import {
  suggestProductMappings,
  suggestUnitMappings,
} from '@/lib/use-cases/mappings/suggestions';
import {
  checkProductDuplicates,
  getProductOverview,
  searchProducts,
} from '@/lib/use-cases/products/catalog';
import {
  listProducts,
} from '@/lib/use-cases/products/list';
import {
  createGrocyLocation,
  createGrocyProductGroup,
  deleteGrocyLocation,
  deleteGrocyProductGroup,
  listGrocyLocations,
  listGrocyProductGroups,
  updateGrocyLocation,
  updateGrocyProductGroup,
} from '@/lib/use-cases/catalog/manage';
import {
  createProductInGrocy,
  createProductInMealie,
  createProductInBoth,
  updateBasicProduct,
  updateGrocyStockSettings,
  deleteProduct,
  updateProductUnits,
} from '@/lib/use-cases/products/manage';
import {
  getStatusResource,
  listLowStockProductsResource,
  listOpenMappingConflictsResource,
  listProductMappingsResource,
  listUnitMappingsResource,
  listUnmappedProductsResource,
  listUnmappedUnitsResource,
} from '@/lib/use-cases/resources/read-models';
import {
  addShoppingListItem,
  checkShoppingListProduct,
  getShoppingListItemsResource,
  mergeShoppingListDuplicates,
  removeShoppingListItem,
  updateShoppingListItem,
  updateShoppingItemUnit,
} from '@/lib/use-cases/shopping/list';
import {
  compareUnits,
  createGrocyUnit,
  createMealieUnit,
  deleteGrocyUnit,
  deleteMealieUnit,
  getUnitCatalog,
  normalizeMappedUnits,
  updateGrocyUnitMetadata,
  updateMealieUnitMetadata,
} from '@/lib/use-cases/units/manage';
import {
  createUnitConversion,
  deleteUnitConversion,
  listConversions,
} from '@/lib/use-cases/conversions/manage';
import { explainProductState } from '@/lib/use-cases/diagnostics/explain';
import type { GrocyMealieSyncMcpServiceOverrides, GrocyMealieSyncMcpServices } from './contracts';
import { applyAssistProfile, captureRegisteredTools, type McpProfile } from './profiles';
import {
  createHistoryWrappedCatalogServices,
  createHistoryWrappedConversionServices,
  createHistoryWrappedInventoryServices,
  createHistoryWrappedMappingServices,
  createHistoryWrappedProductServices,
  createHistoryWrappedShoppingServices,
  createHistoryWrappedUnitServices,
} from './action-history';
import { registerCorePrompts } from './prompts/core';
import { registerCoreResources } from './resources/core';
import { registerHistoryResources } from './resources/history';
import { registerInventoryResources } from './resources/inventory';
import { registerCatalogResources } from './resources/catalog';
import { registerProductResources } from './resources/products';
import { registerShoppingResources } from './resources/shopping';
import { registerUnitResources } from './resources/units';
import { registerConflictTools } from './tools/conflicts';
import { registerConversionTools } from './tools/conversions';
import { registerConversionLibrary, registerConversionLibraryResources } from './tools/conversion-library';
import { previewConversionImport, importConversionLibrary } from '@/lib/use-cases/conversions/library';
import { registerDiagnosticTools } from './tools/diagnostics';
import { registerHistoryTools } from './tools/history';
import { registerInventoryTools } from './tools/inventory';
import { registerMappingTools } from './tools/mappings';
import { registerProductTools } from './tools/products';
import { registerShoppingTools } from './tools/shopping';
import { registerUnitTools } from './tools/units';
import { registerShopTools } from './tools/shop';
import { registerCatalogTools } from './tools/catalog';

export interface GrocyMealieSyncMcpServerOptions {
  /** Tool surface for this server; one session keeps the profile it started with. */
  profile?: McpProfile;
}

export function createGrocyMealieSyncMcpServer(
  overrides: GrocyMealieSyncMcpServiceOverrides = {},
  options: GrocyMealieSyncMcpServerOptions = {},
): McpServer {
  const profile = options.profile ?? 'full';
  const defaultProductServices = createHistoryWrappedProductServices({
    searchProducts,
    getProductOverview,
    checkProductDuplicates,
    listProducts,
    updateGrocyStockSettings,
    createProductInGrocy,
    createProductInMealie,
    createProductInBoth,
    updateBasicProduct,
    deleteProduct,
    updateProductUnits,
  });

  const defaultShoppingServices = createHistoryWrappedShoppingServices({
    getShoppingListItemsResource,
    checkShoppingListProduct,
    addShoppingListItem,
    removeShoppingListItem,
    updateShoppingListItem,
    updateShoppingItemUnit,
    mergeShoppingListDuplicates,
  });

  const defaultInventoryServices = createHistoryWrappedInventoryServices({
    getInventoryStock,
    listLowStockProductsResource,
    listInventoryEntries,
    getInventoryEntry,
    addStock,
    createInventoryEntry,
    consumeStock,
    deleteInventoryEntry,
    setStock,
    markStockOpened,
    updateInventoryEntry,
  });

  const defaultMappingServices = createHistoryWrappedMappingServices({
    listProductMappingsResource,
    listUnitMappingsResource,
    listUnmappedProductsResource,
    listUnmappedUnitsResource,
    suggestProductMappings,
    suggestUnitMappings,
    upsertProductMapping,
    removeProductMapping,
    upsertUnitMapping,
    removeUnitMapping,
  });

  const defaultUnitServices = createHistoryWrappedUnitServices({
    getUnitCatalog,
    createGrocyUnit,
    createMealieUnit,
    compareUnits,
    normalizeMappedUnits,
    updateGrocyUnitMetadata,
    updateMealieUnitMetadata,
    deleteGrocyUnit,
    deleteMealieUnit,
  });

  const services: GrocyMealieSyncMcpServices = {
    products: {
      ...defaultProductServices,
      ...overrides.products,
    },
    resources: {
      getStatusResource,
      listProductMappingsResource,
      listUnitMappingsResource,
      listUnmappedProductsResource,
      listUnmappedUnitsResource,
      listOpenMappingConflictsResource,
      getShoppingListItemsResource,
      listLowStockProductsResource,
      getUnitCatalogResource: getUnitCatalog,
      listRecentHistoryResource: () => listRecentHistoryResource(),
      getHistoryRunResource,
      ...overrides.resources,
    },
    shopping: {
      ...defaultShoppingServices,
      ...overrides.shopping,
    },
    inventory: {
      ...defaultInventoryServices,
      ...overrides.inventory,
    },
    mappings: {
      ...defaultMappingServices,
      ...overrides.mappings,
    },
    units: {
      ...defaultUnitServices,
      ...overrides.units,
    },
    conversions: {
      ...createHistoryWrappedConversionServices({
        listConversions,
        createUnitConversion,
        deleteUnitConversion,
      }),
      ...overrides.conversions,
    },
    conversionLibrary: {
      previewConversionImport,
      importConversionLibrary: input => importConversionLibrary(input, undefined, 'mcp'),
      ...overrides.conversionLibrary,
    },
    history: {
      listHistoryActivityResource,
      listRecentHistoryResource,
      getHistoryRunResource,
      ...overrides.history,
    },
    conflicts: {
      listOpenMappingConflictsResource,
      ...overrides.conflicts,
    },
    diagnostics: {
      explainProductState,
      ...overrides.diagnostics,
    },
    catalog: {
      ...createHistoryWrappedCatalogServices({
        listGrocyLocations,
        listGrocyProductGroups,
        createGrocyLocation,
        updateGrocyLocation,
        deleteGrocyLocation,
        createGrocyProductGroup,
        updateGrocyProductGroup,
        deleteGrocyProductGroup,
      }),
      ...overrides.catalog,
    },
  };

  const server = new McpServer({
    name: 'grocy-mealie-sync',
    version: packageJson.version,
  });

  const tools = captureRegisteredTools(server);
  registerProductTools(server, services.products);
  registerShoppingTools(server, services.shopping);
  registerInventoryTools(server, services.inventory);
  registerMappingTools(server, services.mappings);
  registerUnitTools(server, services.units);
  registerConversionTools(server, services.conversions);
  registerConversionLibrary(server, services.conversionLibrary);
  registerHistoryTools(server, services.history);
  registerShopTools(server);
  registerConflictTools(server, services.conflicts);
  registerDiagnosticTools(server, services.diagnostics);
  registerCatalogTools(server, services.catalog);

  if (profile === 'assist') {
    // Voice assistants get a small tool set; resources and prompts are left out.
    applyAssistProfile(server, tools);
    return server;
  }

  registerCorePrompts(server);
  registerCoreResources(server, services.resources);
  registerConversionLibraryResources(server, services.conversions);
  registerProductResources(server, services.products);
  registerShoppingResources(server, services.shopping);
  registerInventoryResources(server, services.inventory);
  registerCatalogResources(server, services.catalog);
  registerUnitResources(server, services.units);
  registerHistoryResources(server, services.history);

  return server;
}
