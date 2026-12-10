import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const { recordHistoryRun, createGrocyLocation } = vi.hoisted(() => ({
  recordHistoryRun: vi.fn(async () => undefined),
  createGrocyLocation: vi.fn(async ({ name }: { name: string }) => ({ id: 7, name, description: null })),
}));

vi.mock('@/lib/history-store', async () => ({
  ...await vi.importActual<typeof import('@/lib/history-store')>('@/lib/history-store'),
  recordHistoryRun,
}));

vi.mock('@/lib/use-cases/catalog/manage', async () => ({
  ...await vi.importActual<typeof import('@/lib/use-cases/catalog/manage')>('@/lib/use-cases/catalog/manage'),
  createGrocyLocation,
}));

import type { GrocyMealieSyncMcpServiceOverrides } from '../contracts';
import { ASSIST_TOOL_NAMES, TOOLS_CALL, TOOLS_SEARCH } from '../profiles';
import { createGrocyMealieSyncMcpServer } from '../server';

const listGrocyLocations = vi.fn(async () => ({ count: 1, locations: [{ id: 1, name: 'Fridge', description: null }] }));

async function connect(profile: 'full' | 'assist', overrides: GrocyMealieSyncMcpServiceOverrides = {}) {
  const server = createGrocyMealieSyncMcpServer(overrides, { profile });
  const client = new Client({ name: 'assist-profile-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result.content as Array<{ type: string; text: string }>).map(part => part.text).join('\n');
}

describe('assist MCP profile', () => {
  let session: Awaited<ReturnType<typeof connect>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    session = await connect('assist', {
      catalog: { listGrocyLocations } as unknown as GrocyMealieSyncMcpServiceOverrides['catalog'],
    });
  });

  afterEach(async () => {
    await session.close();
  });

  it('lists exactly the assist tools plus the two meta tools, without resources or prompts', async () => {
    const { tools } = await session.client.listTools();
    expect(tools.map(tool => tool.name).sort()).toEqual([...ASSIST_TOOL_NAMES, TOOLS_SEARCH, TOOLS_CALL].sort());
    expect(ASSIST_TOOL_NAMES).toHaveLength(18);
    expect(session.client.getServerCapabilities()?.resources).toBeUndefined();
    expect(session.client.getServerCapabilities()?.prompts).toBeUndefined();
  });

  it('uses voice-oriented descriptions on the direct tools', async () => {
    const { tools } = await session.client.listTools();
    expect(tools.find(tool => tool.name === 'shopping.add_item')?.description).toContain('Put a product on the shopping list');
  });

  it('finds hidden tools with their argument names but without full schemas', async () => {
    const result = await session.client.callTool({ name: TOOLS_SEARCH, arguments: { query: 'storage locations update' } });
    const data = (result.structuredContent as { data: { tools: Array<{ name: string; arguments: string[]; inputSchema?: unknown }> } }).data;
    expect(data.tools.map(tool => tool.name)).toContain('catalog.update_location');
    expect(data.tools.length).toBeLessThanOrEqual(5);
    expect(data.tools.find(tool => tool.name === 'catalog.update_location')?.arguments).toEqual(['locationId', 'name?', 'description?']);
    expect(data.tools.every(tool => tool.inputSchema === undefined)).toBe(true);
    expect(data.tools.filter(tool => ASSIST_TOOL_NAMES.includes(tool.name))).toEqual([]);
  });

  it('ranks an exact tool name first and returns its full input schema', async () => {
    const result = await session.client.callTool({ name: TOOLS_SEARCH, arguments: { query: 'units.list_catalog', limit: 1 } });
    const data = (result.structuredContent as { data: { tools: Array<{ name: string; inputSchema?: { type: string } }> } }).data;
    expect(data.tools.map(tool => tool.name)).toEqual(['units.list_catalog']);
    expect(data.tools[0]?.inputSchema?.type).toBe('object');
  });

  it('returns no matches for unrelated keywords', async () => {
    const result = await session.client.callTool({ name: TOOLS_SEARCH, arguments: { query: 'zzqx' } });
    expect((result.structuredContent as { data: { count: number } }).data.count).toBe(0);
  });

  it('runs a hidden tool through tools.call with the same result as a direct call', async () => {
    const result = await session.client.callTool({ name: TOOLS_CALL, arguments: { name: 'catalog.list_locations' } });
    expect(result.isError).toBeFalsy();
    expect(listGrocyLocations).toHaveBeenCalledOnce();

    const full = await connect('full', {
      catalog: { listGrocyLocations } as unknown as GrocyMealieSyncMcpServiceOverrides['catalog'],
    });
    try {
      const direct = await full.client.callTool({ name: 'catalog.list_locations', arguments: {} });
      expect(result.structuredContent).toEqual(direct.structuredContent);
    } finally {
      await full.close();
    }
  });

  it('records history for mutations run through tools.call', async () => {
    const result = await session.client.callTool({ name: TOOLS_CALL, arguments: { name: 'catalog.create_location', arguments: { name: 'Pantry' } } });
    expect(result.isError).toBeFalsy();
    expect(createGrocyLocation).toHaveBeenCalledWith({ name: 'Pantry', description: undefined });
    expect(recordHistoryRun).toHaveBeenCalledWith(expect.objectContaining({ action: 'catalog_create_location', status: 'success' }));
  });

  it('validates arguments with the hidden tool schema and the same error text as a direct call', async () => {
    const result = await session.client.callTool({ name: TOOLS_CALL, arguments: { name: 'catalog.create_location', arguments: { name: '' } } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Input validation error: Invalid arguments for tool catalog.create_location');
    expect(createGrocyLocation).not.toHaveBeenCalled();

    const full = await connect('full');
    try {
      const direct = await full.client.callTool({ name: 'catalog.create_location', arguments: { name: '' } });
      // Same text as a direct call, plus a pointer to the full schema.
      expect(textOf(result).startsWith(textOf(direct).trimEnd())).toBe(true);
      expect(textOf(result)).toContain(`with ${TOOLS_SEARCH} to read its full inputSchema`);
    } finally {
      await full.close();
    }
  });

  it('refuses unknown tools and tools that are available directly', async () => {
    const unknown = await session.client.callTool({ name: TOOLS_CALL, arguments: { name: 'nope.tool' } });
    expect(unknown.isError).toBe(true);
    expect(textOf(unknown)).toContain(`Use ${TOOLS_SEARCH}`);

    for (const name of ['shopping.add_item', TOOLS_SEARCH, TOOLS_CALL]) {
      const direct = await session.client.callTool({ name: TOOLS_CALL, arguments: { name } });
      expect(direct.isError).toBe(true);
      expect(textOf(direct)).toContain('call it directly');
    }
  });

  it('does not let hidden tools be called directly', async () => {
    const result = await session.client.callTool({ name: 'catalog.list_locations', arguments: {} });
    expect(result.isError).toBe(true);
    expect(listGrocyLocations).not.toHaveBeenCalled();
  });
});

describe('full MCP profile', () => {
  it('keeps every tool, resource and prompt', async () => {
    const full = await connect('full');
    try {
      const { tools } = await full.client.listTools();
      expect(tools.length).toBeGreaterThan(ASSIST_TOOL_NAMES.length + 50);
      expect(tools.map(tool => tool.name)).not.toContain(TOOLS_SEARCH);
      expect(tools.find(tool => tool.name === 'shopping.add_item')?.description).not.toContain('Put a product on the shopping list');
      expect(full.client.getServerCapabilities()?.resources).toBeDefined();
      expect(full.client.getServerCapabilities()?.prompts).toBeDefined();
    } finally {
      await full.close();
    }
  });
});
