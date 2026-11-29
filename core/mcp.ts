import path from 'node:path';
// Autonomous Dynamic MCP Stdio Engine for Reason.
// Allows seats or extensions to register and execute tools via stdio MCP child processes,
// without requiring static mcp_config.json files.

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { ToolCall, ToolResult } from './tools.ts';

export interface McpServerConfig {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
}

export interface McpToolSchema {
  name: string;
  description?: string;
  inputSchema?: Record<string, any>;
}

interface PendingRpc {
  resolve: (value: any) => void;
  reject: (reason: any) => void;
  timer: NodeJS.Timeout;
}

const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

export class DynamicMcpClient {
  public readonly name: string;
  private config: McpServerConfig;
  private proc: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private buffer = '';
  private toolsCache: McpToolSchema[] = [];
  private ready = false;

  constructor(config: McpServerConfig) {
    this.name = config.name;
    this.config = config;
  }

  async start(): Promise<void> {
    if (this.proc) return;

    const env = { ...process.env, ...(this.config.env || {}) };
    this.proc = spawn(this.config.command, this.config.args || [], {
      env,
      cwd: this.config.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.proc.stdout?.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      this.processBuffer();
    });

    this.proc.stderr?.on('data', (chunk: Buffer) => {
      // Keep stderr quiet or log if needed
    });

    this.proc.on('close', () => {
      this.proc = null;
      this.ready = false;
      for (const [id, rpc] of this.pending.entries()) {
        clearTimeout(rpc.timer);
        rpc.reject(new Error(`MCP server "${this.name}" process closed`));
      }
      this.pending.clear();
    });

    // Initialize MCP handshake
    try {
      await this.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        clientInfo: { name: 'reason-kernel', version: '0.1.0' },
      });
      await this.notify('notifications/initialized', {});
      this.ready = true;
      await this.refreshTools();
    } catch (err) {
      this.stop();
      throw err;
    }
  }

  async refreshTools(): Promise<McpToolSchema[]> {
    const res = await this.request('tools/list', {});
    this.toolsCache = res?.tools || [];
    return this.toolsCache;
  }

  getTools(): McpToolSchema[] {
    return this.toolsCache;
  }

  async callTool(name: string, args: Record<string, any>): Promise<ToolResult> {
    const argStr = JSON.stringify(args);
    try {
      if (!this.proc || !this.ready) {
        await this.start();
      }
      const res = await this.request('tools/call', { name, arguments: args });
      const content = res?.content;
      let text = '';
      if (Array.isArray(content)) {
        text = content
          .map((c: any) => (c.type === 'text' ? c.text : JSON.stringify(c)))
          .join('\n');
      } else if (typeof content === 'string') {
        text = content;
      } else {
        text = JSON.stringify(res);
      }
      return {
        ok: !res?.isError,
        arg: `${this.name}.${name}(${argStr.slice(0, 80)})`,
        text: text || '(empty response)',
        note: `mcp:${this.name}`,
        origin: 'measured',
        sha256: sha(text),
      };
    } catch (err: any) {
      return {
        ok: false,
        arg: `${this.name}.${name}`,
        text: `MCP tool error: ${err.message}`,
        note: `failed on ${this.name}`,
        origin: 'measured',
        sha256: null,
      };
    }
  }

  stop(): void {
    if (this.proc) {
      this.proc.kill();
      this.proc = null;
    }
    this.ready = false;
  }

  private request(method: string, params: any): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.proc || !this.proc.stdin) {
        return reject(new Error(`MCP server "${this.name}" is not running`));
      }
      const id = this.nextId++;
      const payload = { jsonrpc: '2.0', id, method, params };
      const timeoutMs = this.config.timeoutMs || 15000;

      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request "${method}" to "${this.name}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify(payload) + '\n');
    });
  }

  private notify(method: string, params: any): Promise<void> {
    return new Promise((resolve) => {
      if (this.proc && this.proc.stdin) {
        const payload = { jsonrpc: '2.0', method, params };
        this.proc.stdin.write(JSON.stringify(payload) + '\n');
      }
      resolve();
    });
  }

  private processBuffer(): void {
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject, timer } = this.pending.get(msg.id)!;
          clearTimeout(timer);
          this.pending.delete(msg.id);
          if (msg.error) {
            reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          } else {
            resolve(msg.result);
          }
        }
      } catch {
        // Skip unparseable lines
      }
    }
  }
}

/** Registry of active in-memory dynamic MCP clients */
export class DynamicMcpRegistry {
  private static instance: DynamicMcpRegistry;
  private clients = new Map<string, DynamicMcpClient>();

  static get(): DynamicMcpRegistry {
    if (!DynamicMcpRegistry.instance) {
      DynamicMcpRegistry.instance = new DynamicMcpRegistry();
    }
    return DynamicMcpRegistry.instance;
  }

  register(config: McpServerConfig): DynamicMcpClient {
    if (this.clients.has(config.name)) {
      this.clients.get(config.name)!.stop();
    }
    const client = new DynamicMcpClient(config);
    this.clients.set(config.name, client);
    return client;
  }

  unregister(name: string): boolean {
    const client = this.clients.get(name);
    if (client) {
      client.stop();
      return this.clients.delete(name);
    }
    return false;
  }

  getClient(name: string): DynamicMcpClient | undefined {
    return this.clients.get(name);
  }

  listServers(): string[] {
    return Array.from(this.clients.keys());
  }

  describeAllTools(): string[] {
    const out: string[] = [];
    for (const [serverName, client] of this.clients.entries()) {
      for (const t of client.getTools()) {
        out.push(`<use tool="mcp.${serverName}.${t.name}" .../>  (${t.description || 'Dynamic MCP tool'})`);
      }
    }
    return out;
  }

  async execute(toolFullName: string, args: Record<string, any>): Promise<ToolResult | null> {
    if (!toolFullName.startsWith('mcp.')) return null;
    const parts = toolFullName.slice(4).split('.');
    if (parts.length < 2) return null;
    const serverName = parts[0];
    const toolName = parts.slice(1).join('.');
    const client = this.clients.get(serverName);
    if (!client) {
      return {
        ok: false,
        arg: toolFullName,
        text: `MCP server "${serverName}" is not registered`,
        note: 'server not found',
        origin: 'measured',
        sha256: null,
      };
    }
    return client.callTool(toolName, args);
  }
}

import { existsSync, readFileSync } from 'node:fs';

export interface McpRegistrySummary {
  bundledCount: number;
  userCount: number;
  activeServers: string[];
}

/**
 * Two-tier Cascading MCP Loader:
 * 1. Bundled MCPs (Layer 1A): Shipped upstream in templates/mcps/bundled.json (Read-Only)
 * 2. User MCPs (Layer 1B): Local overrides in ~/.reason/mcp.json (Sovereign Override)
 * User configurations override bundled configurations with identical names,
 * while new upstream bundled tools populate seamlessly without clobbering user keys.
 */
export function loadCascadingMcpConfig(opts: {
  repoDir?: string;
  homeDir?: string;
} = {}): McpRegistrySummary {
  const repoDir = opts.repoDir || path.resolve(import.meta.dirname, '..');
  const homeDir = opts.homeDir || '/Users/daoming/.reason';

  const reg = DynamicMcpRegistry.get();
  let bundledCount = 0;
  let userCount = 0;

  // 1. Layer 1A: Bundled Upstream Defaults
  const bundledFile = path.join(repoDir, 'templates', 'mcps', 'bundled.json');
  if (existsSync(bundledFile)) {
    try {
      const raw = JSON.parse(readFileSync(bundledFile, 'utf8'));
      const servers = raw.mcpServers || {};
      for (const [name, cfg] of Object.entries(servers) as [string, any][]) {
        reg.register({
          name,
          command: cfg.command,
          args: cfg.args,
          env: cfg.env,
          cwd: cfg.cwd || repoDir,
        });
        bundledCount++;
      }
    } catch (_) {}
  }

  // 2. Layer 1B: User-Space Sovereign Overrides
  const userFile = path.join(homeDir, 'mcp.json');
  if (existsSync(userFile)) {
    try {
      const raw = JSON.parse(readFileSync(userFile, 'utf8'));
      const servers = raw.mcpServers || {};
      for (const [name, cfg] of Object.entries(servers) as [string, any][]) {
        // User config overrides bundled config of the same name
        reg.register({
          name,
          command: cfg.command,
          args: cfg.args,
          env: cfg.env,
          cwd: cfg.cwd,
        });
        userCount++;
      }
    } catch (_) {}
  }

  return {
    bundledCount,
    userCount,
    activeServers: reg.listServers(),
  };
}

export function loadDefaultMcpConfig(homeDir?: string): void {
  loadCascadingMcpConfig({ homeDir });
}
