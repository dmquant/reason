import test from 'node:test';
import assert from 'node:assert/strict';
import { DynamicMcpClient, DynamicMcpRegistry } from '../core/mcp.ts';

test('Dynamic MCP: handles mock echo stdio server', async () => {
  // Spawn a minimal Node script acting as an MCP stdio server
  const serverScript = `
    const readline = require('readline');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });

    rl.on('line', (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'mock-mcp', version: '1.0' } } }));
        } else if (msg.method === 'tools/list') {
          console.log(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              tools: [
                { name: 'echo', description: 'Echo input text', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }
              ]
            }
          }));
        } else if (msg.method === 'tools/call') {
          const text = msg.params.arguments?.text || '';
          console.log(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { content: [{ type: 'text', text: 'ECHO: ' + text }] }
          }));
        }
      } catch (e) {}
    });
  `;

  const registry = DynamicMcpRegistry.get();
  const client = registry.register({
    name: 'test-echo',
    command: 'node',
    args: ['-e', serverScript],
  });

  await client.start();
  const tools = client.getTools();
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'echo');

  const res = await registry.execute('mcp.test-echo.echo', { text: 'ArchonOS Sovereign Reason' });
  assert.ok(res);
  assert.equal(res.ok, true);
  assert.equal(res.text, 'ECHO: ArchonOS Sovereign Reason');
  assert.ok(res.sha256);

  client.stop();
  registry.unregister('test-echo');
});
