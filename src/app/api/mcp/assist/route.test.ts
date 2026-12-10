import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  mcpEnabled: false,
  handleMcpRequest: vi.fn(async () => new Response('ok', { status: 200 })),
  createMcpHttpHandler: vi.fn(),
}));

vi.mock('@/lib/config', () => ({
  config: {
    get mcpEnabled() {
      return mockState.mcpEnabled;
    },
  },
}));

vi.mock('@/mcp/http', () => ({
  createMcpHttpHandler: mockState.createMcpHttpHandler.mockImplementation(() => mockState.handleMcpRequest),
}));

import { DELETE, GET, POST } from './route';

describe('assist mcp route', () => {
  beforeEach(() => {
    mockState.mcpEnabled = false;
    mockState.handleMcpRequest.mockClear();
  });

  it('serves the assist profile', () => {
    expect(mockState.createMcpHttpHandler).toHaveBeenCalledWith({}, { profile: 'assist' });
  });

  it('returns 503 when mcp is disabled', async () => {
    for (const handler of [GET, POST, DELETE]) {
      const response = await handler(new Request('http://localhost/api/mcp/assist', { method: 'POST', body: '{}' }));
      expect(response.status).toBe(503);
      expect(await response.text()).toBe('MCP server is disabled. Set MCP_ENABLED=true to enable /api/mcp/assist.');
    }
    expect(mockState.handleMcpRequest).not.toHaveBeenCalled();
  });

  it('delegates to the assist handler when mcp is enabled', async () => {
    mockState.mcpEnabled = true;
    const request = new Request('http://localhost/api/mcp/assist', { method: 'POST', body: '{}' });
    const response = await POST(request);
    expect(mockState.handleMcpRequest).toHaveBeenCalledWith(request);
    expect(response.status).toBe(200);
  });
});
