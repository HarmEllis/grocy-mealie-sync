import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { z } from 'zod';
import { createGrocyMealieSyncMcpServer } from '../server';
import { positiveIntSchema, positiveNumberSchema } from '../schemas';

/** JSON paths of every exclusive bound in a schema. */
function exclusiveBounds(value: unknown, path = ''): string[] {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => [
    ...(key === 'exclusiveMinimum' || key === 'exclusiveMaximum' ? [`${path}/${key}`] : []),
    ...exclusiveBounds(child, `${path}/${key}`),
  ]);
}

describe('published MCP tool schemas', () => {
  // Home Assistant re-renders schemas as OpenAPI 3.0 (`exclusiveMinimum: true`),
  // which strict-grammar backends such as vLLM/xgrammar reject for the whole request.
  it('contain no exclusive numeric bounds', async () => {
    const server = createGrocyMealieSyncMcpServer();
    const client = new Client({ name: 'schema-bounds-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(0);
      const offending = tools.flatMap(tool => [
        ...exclusiveBounds(tool.inputSchema, `${tool.name}:input`),
        ...exclusiveBounds(tool.outputSchema, `${tool.name}:output`),
      ]);
      expect(offending).toEqual([]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('positiveNumberSchema', () => {
  it('publishes an inclusive bound but still rejects zero', () => {
    expect(z.toJSONSchema(positiveNumberSchema())).toMatchObject({ type: 'number', minimum: 0 });
    expect(positiveNumberSchema().safeParse(0.5).success).toBe(true);
    const zero = positiveNumberSchema().safeParse(0);
    expect(zero.success).toBe(false);
    expect(zero.error?.issues[0]?.message).toBe('Too small: expected number to be >0');
    const negative = positiveNumberSchema().safeParse(-1);
    expect(negative.error?.issues.map(issue => issue.message)).toEqual(['Too small: expected number to be >0']);
  });
});

describe('positiveIntSchema', () => {
  it('publishes minimum 1 and keeps the .int().positive() error text', () => {
    expect(z.toJSONSchema(positiveIntSchema())).toMatchObject({ type: 'integer', minimum: 1 });
    expect(positiveIntSchema().safeParse(1).success).toBe(true);
    for (const value of [0, -3]) {
      const result = positiveIntSchema().safeParse(value);
      expect(result.error?.issues.map(issue => issue.message)).toEqual(['Too small: expected number to be >0']);
    }
    expect(positiveIntSchema().safeParse(1.5).success).toBe(false);
  });
});
