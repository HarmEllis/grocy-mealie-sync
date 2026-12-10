import { z } from 'zod';
import type { McpServer, RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  getParseErrorMessage,
  normalizeObjectSchema,
  safeParseAsync,
  type AnySchema,
} from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { ErrorCode, McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createJsonTextContent, createOkResult } from './helpers';

/**
 * `full`: every tool, resource and prompt (Claude Code, Codex and similar clients).
 * `assist`: a small tool set for voice/chat assistants on local models, plus
 * `tools.search`/`tools.call` to reach the rest.
 */
export type McpProfile = 'full' | 'assist';

export const TOOLS_SEARCH = 'tools.search';
export const TOOLS_CALL = 'tools.call';

/**
 * Tools the assist profile exposes directly, with descriptions written for
 * spoken requests. The full profile keeps the original descriptions.
 */
export const ASSIST_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  'shopping.list_items': 'Read the shopping list: what still needs to be bought, with item ids for other shopping tools.',
  'shopping.add_item': 'Put a product on the shopping list. Pass only the product name in query (for example "eggs") and the number in quantity (for example 2). For a plain count pass unitId: null, so it only adds up with an item without a unit. When the user names a unit, find its Mealie unit id with tools.search ("units.list_catalog") and pass it as unitId.',
  'shopping.remove_item': 'Delete an item from the shopping list without marking it bought. Get the itemId from shopping.list_items.',
  'shopping.set_checked': 'Mark a shopping list item as bought (checked: true) or not bought (checked: false). Get the itemId from shopping.list_items.',
  'shopping.update_quantity': 'Change how many of a shopping list item are needed. Get the itemId from shopping.list_items.',
  'inventory.get_stock': 'How much of a product is in stock at home. Find the productRef with products.search first.',
  'inventory.add_stock': 'Add stock for a product that was bought or found at home. Find the productRef with products.search first.',
  'inventory.consume_stock': 'Remove stock for a product that was used, eaten or thrown away (spoiled: true). Find the productRef with products.search first.',
  'inventory.list_low_stock': 'List products that are running low (below their minimum stock).',
  'products.search': 'Find a product by name. Returns productRef values that the stock and product tools need.',
  'products.get_overview': 'Show everything about one product: stock, units, Grocy and Mealie details and whether they are linked.',
  'products.check_duplicates': 'Before adding a new product, check whether it already exists under a similar name.',
  'products.create_in_both': 'Add a brand-new product to both Grocy and Mealie and link them. Run products.check_duplicates first.',
  'shop.lists.check': 'Check whether everything on the shopping list is on the store (retailer) shopping list, for example right before going shopping. Updates the store list first. ready true means every item is on it; otherwise tell the user which items are missing and why. For items with status not_mapped, offer to pick a store product with shop.mappings.options.',
  'shop.mappings.options': 'Find up to three store products for one shopping list item that has no store product yet. Read each option to the user with its name and amountText, then let the user pick one.',
  'shop.mappings.choose': 'Link the store product the user picked to the shopping list item and put it on the store list. Pass retailerProductId and optionKey from shop.mappings.options and the agreed amount as packageBaseAmount. Then tell the user the listStatus.',
  'mappings.suggest_products': 'Suggest which Grocy product each unlinked Mealie ingredient (food) should be linked to.',
  'mappings.upsert_product': 'Link a Mealie ingredient (mealieFoodId) to a Grocy product (grocyProductId), or change an existing link. This also renames the Grocy product to the Mealie name: confirm that with the user first. Leaving grocyUnitId out keeps the current unit only when both the Mealie ingredient and the Grocy product stay the same; otherwise tell the user the unit link is reset.',
};

export const ASSIST_TOOL_NAMES: readonly string[] = Object.keys(ASSIST_TOOL_DESCRIPTIONS);

const SEARCH_LIMIT_DEFAULT = 5;
const SEARCH_LIMIT_MAX = 20;

/**
 * Record every tool registered on `server` from now on. All tool modules use
 * `registerTool`, so the profile can reach tools it hides.
 */
export function captureRegisteredTools(server: McpServer): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>();
  const register = server.registerTool.bind(server) as (...args: unknown[]) => RegisteredTool;
  server.registerTool = ((...args: unknown[]) => {
    const tool = register(...args);
    tools.set(args[0] as string, tool);
    return tool;
  }) as typeof server.registerTool;
  return tools;
}

function inputJsonSchema(tool: RegisteredTool): Record<string, unknown> {
  const schema = normalizeObjectSchema(tool.inputSchema);
  return schema
    ? toJsonSchemaCompat(schema, { strictUnions: true, pipeStrategy: 'input' }) as Record<string, unknown>
    : { type: 'object', properties: {} };
}

function words(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** Argument names, optional ones suffixed with `?`. */
function argumentNames(schema: Record<string, unknown>): string[] {
  const required = new Set(Array.isArray(schema.required) ? schema.required as string[] : []);
  return Object.keys((schema.properties ?? {}) as Record<string, unknown>).map(key => required.has(key) ? key : `${key}?`);
}

/**
 * Rank hidden tools by how many query words appear in their name or
 * description. Results list argument names only, to keep the answer small for
 * local models; an exact tool name also returns its full inputSchema.
 */
export function searchTools(hidden: Map<string, RegisteredTool>, query: string, limit: number) {
  const terms = [...new Set(words(query))];
  const wanted = query.trim().toLowerCase();
  return [...hidden.entries()]
    .map(([name, tool]) => {
      const haystack = `${name} ${tool.title ?? ''} ${tool.description ?? ''}`.toLowerCase();
      // An exact tool name always ranks first.
      const exact = name.toLowerCase() === wanted ? terms.length + 1 : 0;
      return { name, tool, score: exact + terms.filter(term => haystack.includes(term)).length };
    })
    .filter(match => match.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map(({ name, tool }) => {
      const schema = inputJsonSchema(tool);
      return {
        name,
        description: tool.description ?? '',
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
        arguments: argumentNames(schema),
        ...(name.toLowerCase() === wanted ? { inputSchema: schema } : {}),
      };
    });
}

/**
 * Run a hidden tool exactly like a direct call: the same input validation and
 * error text, the same handler (including history wrapping) and the same
 * output validation.
 */
async function callHiddenTool(
  name: string,
  tool: RegisteredTool,
  args: Record<string, unknown> | undefined,
  extra: unknown,
): Promise<CallToolResult> {
  let parsedArgs: unknown;
  if (tool.inputSchema) {
    const schema = (normalizeObjectSchema(tool.inputSchema) ?? tool.inputSchema) as AnySchema;
    const parsed = await safeParseAsync(schema, args ?? {});
    if (!parsed.success) {
      throw new McpError(ErrorCode.InvalidParams,
        `Input validation error: Invalid arguments for tool ${name}: ${getParseErrorMessage(parsed.error)} `
        + `Search "${name}" with ${TOOLS_SEARCH} to read its full inputSchema.`);
    }
    parsedArgs = parsed.data;
  }
  const handler = tool.handler as (...handlerArgs: unknown[]) => Promise<CallToolResult> | CallToolResult;
  const result = await (tool.inputSchema ? handler(parsedArgs, extra) : handler(extra));
  if (tool.outputSchema && !result.isError) {
    if (!result.structuredContent) {
      throw new McpError(ErrorCode.InvalidParams,
        `Output validation error: Tool ${name} has an output schema but no structured content was provided`);
    }
    const parsed = await safeParseAsync(normalizeObjectSchema(tool.outputSchema) as AnySchema, result.structuredContent);
    if (!parsed.success) {
      throw new McpError(ErrorCode.InvalidParams,
        `Output validation error: Invalid structured content for tool ${name}: ${getParseErrorMessage(parsed.error)}`);
    }
  }
  return result;
}

/**
 * Hide every tool outside the assist set and register `tools.search` and
 * `tools.call`, which reach the hidden ones. Call after all tools are registered.
 */
export function applyAssistProfile(server: McpServer, tools: Map<string, RegisteredTool>): void {
  const hidden = new Map<string, RegisteredTool>();
  for (const [name, tool] of tools) {
    const description = ASSIST_TOOL_DESCRIPTIONS[name];
    if (description) {
      tool.update({ description });
    } else {
      tool.disable();
      hidden.set(name, tool);
    }
  }
  const missing = ASSIST_TOOL_NAMES.filter(name => !tools.has(name));
  if (missing.length) throw new Error(`Assist profile tools are not registered: ${missing.join(', ')}`);

  server.registerTool(
    TOOLS_SEARCH,
    {
      title: 'Search Other Tools',
      description: `Find a tool for a request that none of the other tools cover, such as storage locations, units, conversions, stock entries, product settings, history or the retailer shop. Search with English keywords. Then run the tool with ${TOOLS_CALL}.`,
      inputSchema: {
        query: z.string().trim().min(1).max(200).describe('English keywords, for example "storage locations" or "unit conversion".'),
        limit: z.number().int().min(1).max(SEARCH_LIMIT_MAX).optional().describe(`Maximum number of tools to return (default ${SEARCH_LIMIT_DEFAULT}).`),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, limit = SEARCH_LIMIT_DEFAULT }) => {
      const matches = searchTools(hidden, query, limit);
      const result = createOkResult(
        matches.length
          ? `Found ${matches.length} tool(s). Run one with ${TOOLS_CALL}. Arguments ending in ? are optional; search the exact tool name to read its full inputSchema.`
          : 'No tools matched. Try other English keywords.',
        { count: matches.length, tools: matches },
      );
      return { content: [createJsonTextContent(result)], structuredContent: result };
    },
  );

  server.registerTool(
    TOOLS_CALL,
    {
      title: 'Run Other Tool',
      description: `Run a tool found with ${TOOLS_SEARCH}. Pass its name and an arguments object with the arguments ${TOOLS_SEARCH} listed.`,
      inputSchema: {
        name: z.string().trim().min(1).max(100).describe(`Tool name from ${TOOLS_SEARCH}, for example "catalog.list_locations".`),
        arguments: z.record(z.string(), z.unknown()).optional().describe('Arguments for that tool. Omit or pass {} when it needs none.'),
      },
    },
    async ({ name, arguments: args }, extra) => {
      const tool = hidden.get(name);
      if (!tool) {
        // `tools` also holds the profile tools and both meta tools.
        if (tools.has(name)) {
          throw new McpError(ErrorCode.InvalidParams, `Tool ${name} is available directly; call it directly instead of through ${TOOLS_CALL}.`);
        }
        throw new McpError(ErrorCode.InvalidParams, `Tool ${name} not found. Use ${TOOLS_SEARCH} to find the right tool name.`);
      }
      return callHiddenTool(name, tool, args, extra);
    },
  );
}
