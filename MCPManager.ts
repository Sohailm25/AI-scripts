// ABOUTME: Loads and manages MCP servers so ChatSH can expose their tools to models.
// ABOUTME: Converts MCP tools into OpenAI function definitions and handles tool execution.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import type { ToolCallExecutor, ToolDefinition } from './GenAI';

interface MCPServerDefinition {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

interface MCPConfig {
  mcpServers: Record<string, MCPServerDefinition>;
}

interface ToolIndexEntry {
  client: MCPServerClient;
  originalName: string;
}

class MCPServerClient {
  private client: Client | null = null;
  private transport: StdioClientTransport | null = null;
  private tools: any[] = [];

  constructor(private readonly serverName: string, private readonly definition: MCPServerDefinition) {}

  async start(): Promise<void> {
    const transport = new StdioClientTransport({
      command: this.definition.command,
      args: this.definition.args,
      cwd: this.definition.cwd,
      env: this.buildEnv(),
      stderr: 'ignore',
    });
    const client = new Client({ name: 'chatsh', version: '1.0.0' });
    await client.connect(transport);
    let toolsResponse: any;
    try {
      toolsResponse = await client.listTools();
    } catch (err) {
      console.warn(`[chatsh] Standard tool listing failed for "${this.serverName}":`, (err as Error).message);
      toolsResponse = await (client as any).request(
        { method: 'tools/list' },
        ListToolsFallbackSchema,
        {},
      );
    }
    this.tools = toolsResponse?.tools ?? [];
    this.client = client;
    this.transport = transport;
  }

  private buildEnv(): Record<string, string> | undefined {
    const merged: Record<string, string> = {};
    const addEntries = (source?: Record<string, string | undefined>) => {
      if (!source) {
        return;
      }
      for (const [key, value] of Object.entries(source)) {
        if (typeof value === 'string') {
          merged[key] = value;
        }
      }
    };
    addEntries(process.env as Record<string, string | undefined>);
    addEntries(this.definition.env);
    return Object.keys(merged).length > 0 ? merged : undefined;
  }

  getServerName(): string {
    return this.serverName;
  }

  getTools(): any[] {
    return this.tools;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<any> {
    if (!this.client) {
      throw new Error('MCP client not connected');
    }
    const response: any = await this.client.callTool({ name, arguments: args });
    return response;
  }

  async shutdown(): Promise<void> {
    await this.transport?.close?.();
    this.transport = null;
    this.client = null;
  }
}

const verboseMCP = process.env.CHATSH_VERBOSE_STARTUP === '1';

const BUILT_IN_SERVERS: Record<string, MCPServerDefinition> = {
  wikipedia: { command: 'wikipedia-mcp' },
  'read-website-fast': { command: 'npx', args: ['-y', '@just-every/mcp-read-website-fast'] },
  arxiv: { command: 'uv', args: ['tool', 'run', 'arxiv-mcp-server'], env: { ARXIV_MAX_RESULTS: '20' } },
};

const ListToolsFallbackSchema = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string().optional(),
      inputSchema: z.any().optional(),
      outputSchema: z.any().optional(),
    }),
  ),
});

export function resolveMCPConfigPath(
  explicitPath?: string,
  homeDir: string = os.homedir(),
  cwd: string = process.cwd(),
  existsSync: (target: string) => boolean = fs.existsSync,
): string | null {
  const candidates = [explicitPath, path.join(homeDir, '.config', 'chatsh', 'mcp.json'), path.join(cwd, 'chatsh.mcp.json')];
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    try {
      if (existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // ignore fs errors
    }
  }
  return null;
}

export class MCPManager {
  private readonly toolIndex = new Map<string, ToolIndexEntry>();
  private readonly toolDefinitions: ToolDefinition[] = [];

  private constructor(private readonly clients: MCPServerClient[]) {}

  static async create(): Promise<MCPManager | null> {
    const configPath = resolveMCPConfigPath(process.env.CHATSH_MCP_CONFIG);
    let config: MCPConfig | null = null;
    if (configPath) {
      try {
        const raw = await fs.promises.readFile(configPath, 'utf8');
        config = JSON.parse(raw) as MCPConfig;
      } catch (err) {
        console.warn('[chatsh] Failed to read MCP config:', (err as Error).message);
      }
    }
    const servers = config?.mcpServers && Object.keys(config.mcpServers).length > 0 ? config.mcpServers : BUILT_IN_SERVERS;
    const clients: MCPServerClient[] = [];
    for (const [name, definition] of Object.entries(servers)) {
      try {
        const client = new MCPServerClient(name, definition);
        await client.start();
        clients.push(client);
        if (verboseMCP) {
          console.log('\x1b[90m%s\x1b[0m', `[chatsh] MCP server ready: ${name}`);
        }
      } catch (err) {
        console.warn(`[chatsh] Failed to start MCP server "${name}":`, (err as Error).message);
      }
    }
    if (clients.length === 0) {
      return null;
    }
    const manager = new MCPManager(clients);
    manager.buildToolIndex();
    return manager;
  }

  private buildToolIndex() {
    this.toolDefinitions.length = 0;
    this.toolIndex.clear();
    for (const client of this.clients) {
      for (const tool of client.getTools()) {
        const namespaced = `${client.getServerName()}.${tool.name}`;
        this.toolIndex.set(namespaced, { client, originalName: tool.name });
        const schema = this.normalizeSchema(tool.inputSchema);
        this.toolDefinitions.push({
          type: 'function',
          function: {
            name: namespaced,
            description: tool.description
              ? `[${client.getServerName()}] ${tool.description}`
              : `[${client.getServerName()}] tool ${tool.name}`,
            parameters: schema,
          },
        });
      }
    }
  }

  private normalizeSchema(schema: any): Record<string, unknown> {
    if (schema && typeof schema === 'object' && !Array.isArray(schema) && schema.type === 'object') {
      return schema;
    }
    return { type: 'object', properties: {} };
  }

  getToolDefinitions(): ToolDefinition[] {
    return this.toolDefinitions;
  }

  createExecutor(): ToolCallExecutor {
    return async (name, args) => this.runTool(name, args);
  }

  private async runTool(name: string, args: Record<string, unknown>): Promise<any> {
    const entry = this.toolIndex.get(name);
    if (!entry) {
      return { error: `Unknown tool: ${name}` };
    }
    try {
      const parsedArgs = typeof args === 'object' && args !== null ? (args as Record<string, unknown>) : {};
      const response = await entry.client.callTool(entry.originalName, parsedArgs);
      return response;
    } catch (err) {
      return { error: (err as Error).message || String(err) };
    }
  }

  async shutdown(): Promise<void> {
    for (const client of this.clients) {
      try {
        await client.shutdown();
      } catch (err) {
        console.warn('[chatsh] MCP shutdown error:', (err as Error).message);
      }
    }
  }
}
