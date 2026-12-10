import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createMcpHttpHandler } from '../http';
import { ASSIST_TOOL_NAMES, TOOLS_CALL, TOOLS_SEARCH } from '../profiles';

type Profile = 'full' | 'assist';
const URLS: Record<Profile, string> = { full: 'http://localhost/api/mcp', assist: 'http://localhost/api/mcp/assist' };

function createEndpoints(maxSessions?: number) {
  const options = { sweepIntervalMs: 60_000, ...(maxSessions ? { maxSessions } : {}) };
  return {
    full: createMcpHttpHandler({}, options),
    assist: createMcpHttpHandler({}, { ...options, profile: 'assist' }),
  };
}

async function connect(endpoints: ReturnType<typeof createEndpoints>, profile: Profile) {
  const handle = endpoints[profile];
  const client = new Client({ name: 'http-profile-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(URLS[profile]), {
    fetch: async (input, init) => handle(input instanceof Request ? input : new Request(input, init)),
  });
  await client.connect(transport);
  return {
    client,
    transport,
    // Closing the client alone leaves the server session alive until it expires.
    close: async () => { await transport.terminateSession(); await client.close(); },
  };
}

/** JSON paths of every exclusive bound in a schema. */
function exclusiveBounds(value: unknown, path = ''): string[] {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => [
    ...(key === 'exclusiveMinimum' || key === 'exclusiveMaximum' ? [`${path}/${key}`] : []),
    ...exclusiveBounds(child, `${path}/${key}`),
  ]);
}

describe('MCP HTTP endpoints per profile', () => {
  it('serve their own tool set without exclusive bounds and reject sessions from the other endpoint', async () => {
    const endpoints = createEndpoints();
    const full = await connect(endpoints, 'full');
    const assist = await connect(endpoints, 'assist');
    try {
      const fullTools = (await full.client.listTools()).tools;
      const assistTools = (await assist.client.listTools()).tools;
      expect(assistTools.map(tool => tool.name).sort()).toEqual([...ASSIST_TOOL_NAMES, TOOLS_SEARCH, TOOLS_CALL].sort());
      expect(fullTools.map(tool => tool.name)).not.toContain(TOOLS_SEARCH);
      expect(fullTools.length).toBeGreaterThan(assistTools.length);
      for (const tool of [...fullTools, ...assistTools]) {
        expect(exclusiveBounds(tool.inputSchema, tool.name)).toEqual([]);
        expect(exclusiveBounds(tool.outputSchema, tool.name)).toEqual([]);
      }

      const crossed = await endpoints.full(new Request(URLS.full, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-session-id': assist.transport.sessionId!,
          'mcp-protocol-version': '2025-03-26',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }),
      }));
      expect(crossed.status).toBe(404);
    } finally {
      await full.close();
      await assist.close();
    }
  });

  it('keep a separate session limit per endpoint', async () => {
    const endpoints = createEndpoints(1);
    const full = await connect(endpoints, 'full');
    try {
      await expect(connect(endpoints, 'full')).rejects.toThrow(/Maximum MCP sessions reached/);
      const assist = await connect(endpoints, 'assist');
      await assist.close();
    } finally {
      await full.close();
    }
  });
});
