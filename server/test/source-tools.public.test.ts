import { describe, expect, it } from 'vitest';
import { hostedMcpTools } from '../src/mcp-gateway';
import { SOURCE_TOOLS, sourceToolDescriptors } from '../../contract/source-tools.mjs';

describe('hosted MCP source tools', () => {
  it('are exactly the contract source tools with the applicationId selector and their scope', () => {
    const app = { applicationId: { type: 'string', pattern: '^[a-f0-9]{64}$' } };
    // `source_check` is an in-log sandbox CI tool (`contract/sandbox-mcp.mjs`), verified separately.
    const hosted = hostedMcpTools.filter(tool => tool.name.startsWith('source_') && tool.name !== 'source_check');
    expect(hostedMcpTools.some(tool => tool.name === 'source_check')).toBe(true);
    expect(hosted.map(tool => tool.name)).toEqual(SOURCE_TOOLS.map(tool => tool.name));
    for (const [index, descriptor] of sourceToolDescriptors(app).entries()) {
      const tool = hosted[index]!;
      expect({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }).toEqual(descriptor);
      const write = SOURCE_TOOLS[index]!.scope === 'write';
      expect(tool.scope).toBe(write ? 'applications:write' : 'applications:read');
      expect(tool.annotations.readOnlyHint).toBe(!write);
    }
  });
});
