// HTTP の MCP を使えないエージェントのための橋渡し。
// エージェントには標準入出力の MCP サーバーとして見え、中身は iris の道具（HTTP の MCP）へそのまま渡す。
//   node mcp-bridge.mjs <iris の道具の URL>

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const url = process.argv[2];
if (!url) {
  console.error('使い方: node mcp-bridge.mjs <URL>');
  process.exit(2);
}

const client = new Client({ name: 'iris-bridge', version: '1.0.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(url)));

const server = new Server({ name: 'iris', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, (req) => client.listTools(req.params));
server.setRequestHandler(CallToolRequestSchema, (req) => client.callTool(req.params));
await server.connect(new StdioServerTransport());
