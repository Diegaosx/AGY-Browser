#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { AGY_TOOLS } from '@agy-browser/shared';
import { getOrCreatePairingToken } from './token-store.js';
import { ExtensionWsBridge } from './ws-bridge.js';

const args = new Set(process.argv.slice(2));
const pairingToken = getOrCreatePairingToken();
const port = Number(process.env.AGY_BROWSER_PORT || 17345);

if (args.has('--show-token')) {
  console.log(pairingToken);
  process.exit(0);
}

const bridge = new ExtensionWsBridge(port, pairingToken);
await bridge.start();
console.error(`[AGY Browser MCP] WebSocket bridge em ws://127.0.0.1:${port}`);
console.error(`[AGY Browser MCP] Pairing token: ${pairingToken}`);

if (args.has('--daemon-only')) {
  process.on('SIGINT', async () => {
    await bridge.stop();
    process.exit(0);
  });
} else {
  const server = new Server(
    { name: 'agy-browser-mcp', version: '0.1.0' },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: AGY_TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema
      }))
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    const toolArgs = (request.params.arguments || {}) as Record<string, unknown>;

    try {
      const result = await bridge.callTool(toolName, toolArgs);
      return {
        content: [
          {
            type: 'text',
            text: typeof result === 'string' ? result : JSON.stringify(result, null, 2)
          }
        ]
      };
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: err instanceof Error ? err.message : String(err)
          }
        ]
      };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
