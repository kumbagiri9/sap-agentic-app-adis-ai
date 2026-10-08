import { Type } from '@google/genai';
import { MCPTool, MCPPlugin, MCPExecutionTrace, UserRole } from '../types';
import { enterpriseConfig } from './enterpriseConfigService';
import { sapEccTableGateway } from './eccTableGateway';
import { executeLiveEccFunction } from './eccNativeRfcFunctionExecutor';
import { discoverHanaMetadata, executeReadOnlySelect } from './hanaDbIntelligenceService';
import { listMcpServers, getMcpServer, getMcpStatus, checkMcpServer, callMcpTool, toolAllowed, roleAllowed, toGeminiSchema } from './platform/mcpServers';

const STALE_MS = 5 * 60_000;

// Remote tool names are namespaced by server id so two servers can offer a tool with the same name.
const exposedName = (serverId: string, tool: string) => `${serverId}__${tool}`.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64);

export class MCPHubService {
  private localTools: MCPTool[] = [];
  private traces: MCPExecutionTrace[] = [];
  private refreshing = new Set<string>();

  constructor() {
    // Built-in (local transport) tools keep their explicit schemas; their capabilities come from the connector catalogue.
    const configs = enterpriseConfig.getAllConnectors();
    Object.entries(configs).forEach(([name, cfg]) => {
      if (cfg.type === 'MCP Plugin' && cfg.transport === 'local') this.registerLocalTools(name, cfg.capabilities || []);
    });
  }

  /** Refresh remote servers whose live status is missing or stale, without blocking the caller. */
  private refreshStale() {
    for (const s of listMcpServers()) {
      if (s.builtin || !s.enabled || this.refreshing.has(s.id)) continue;
      const st = getMcpStatus(s.id);
      if (st.checkedAt && Date.now() - Date.parse(st.checkedAt) < STALE_MS) continue;
      this.refreshing.add(s.id);
      checkMcpServer(s.id).catch(() => {}).finally(() => this.refreshing.delete(s.id));
    }
  }

  public async refreshAll() {
    await Promise.all(listMcpServers().filter(s => !s.builtin && s.enabled).map(s => checkMcpServer(s.id)));
  }

  private remoteTools(): (MCPTool & { serverId: string; remoteName: string })[] {
    return listMcpServers().filter(s => !s.builtin && s.enabled).flatMap(s => {
      const st = getMcpStatus(s.id);
      if (st.state !== 'connected') return [];
      return st.tools.filter(t => toolAllowed(s, t.name)).map(t => ({
        name: exposedName(s.id, t.name),
        description: `[MCP server: ${s.name}] ${t.description}`.slice(0, 1024),
        parameters: toGeminiSchema(t.inputSchema),
        pluginName: s.id,
        category: 'Resource Tool',
        serverId: s.id,
        remoteName: t.name
      } as any));
    });
  }

  private plugins(): MCPPlugin[] {
    return listMcpServers().map(s => {
      const st = getMcpStatus(s.id);
      const status = s.builtin ? (s.enabled ? 'Healthy' : 'Offline') : !s.enabled ? 'Offline' : st.state === 'connected' ? 'Healthy' : st.state === 'error' ? 'Offline' : 'Degraded';
      return {
        name: s.id,
        displayName: s.name,
        enabled: s.enabled,
        builtin: s.builtin,
        transport: s.transport,
        endpoint: s.transport === 'stdio' ? [s.command, ...s.args].join(' ') : s.url,
        authType: s.auth,
        capabilities: s.builtin ? this.localTools.filter(t => t.pluginName === s.id).map(t => t.name) : st.tools.map(t => t.name),
        status,
        statusMessage: s.builtin ? 'Built-in live connector' : st.message,
        version: st.serverInfo || '',
        lastSync: st.checkedAt || '',
        owner: s.builtin ? 'Built-in' : 'Administrator'
      } as any;
    });
  }

  // Local transport tools call a live connector directly — no simulated data/latency is permitted.
  private registerLocalTools(pluginName: string, capabilities: string[]) {
    if (capabilities.includes('rfc_read_table')) {
      this.localTools.push({
        name: 'ecc_rfc_read_table',
        description: 'Live SAP ECC 6.0 RFC_READ_TABLE gateway (native RFC via SAP GUI Automation). ' +
          'Reads any authorized ECC table (e.g. EDIDC, EDIDS, EDID4, MARA, VBAK, KNA1) directly from the live backend. ' +
          'Use this for any ECC table lookup that is not already covered by a dedicated IDoc tool. Never returns mock data — ' +
          'fails honestly with a [LIVE SAP REQUIRED] error if the live RFC connection cannot be established.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            table: { type: Type.STRING, description: 'ECC table name, e.g. EDIDC, EDIDS, EDID4, MARA, VBAK, KNA1.' },
            fields: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'Field names to project (optional, defaults to the table schema).' },
            filters: { type: Type.ARRAY, items: { type: Type.STRING }, description: "ABAP WHERE-clause fragments, e.g. \"STATUS = '51'\"." },
            rowCount: { type: Type.NUMBER, description: 'Maximum rows to return (default 50, hard cap 1000).' },
            rowSkip: { type: Type.NUMBER, description: 'Rows to skip for pagination (default 0).' },
            client: { type: Type.STRING, description: 'SAP client/mandant, e.g. 800.' }
          },
          required: ['table']
        },
        pluginName,
        category: 'Resource Tool'
      });
    }

    if (capabilities.includes('rfc_execute_function')) {
      this.localTools.push({
        name: 'ecc_rfc_execute_function',
        description: 'UNVERIFIED-AGAINST-LIVE-ECC (blocked pending S_RFC authorization for the configured technical user, ' +
          'not yet exercised end-to-end): Generic live RFC/BAPI function-module executor via native ' +
          'RFC (SAP GUI Automation). Calls any RFC-enabled function module with named import parameters ' +
          'and table rows, and reads back only the explicitly named export parameters/output tables ' +
          '(no blind enumeration). Never returns mock data — fails honestly with [LIVE SAP REQUIRED] if ' +
          'the live RFC connection cannot be established or the call fails.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            functionName: { type: Type.STRING, description: 'RFC-enabled function module/BAPI name, e.g. BAPI_SALESORDER_CREATEFROMDAT2.' },
            importParams: { type: Type.OBJECT, description: 'Key-value import parameters, e.g. { "ORDER_TYPE": "TA" }.' },
            tableParams: { type: Type.OBJECT, description: 'Key = table parameter name, value = array of row objects to upload.' },
            exportParamNames: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'Names of export parameters to read back after the call.' },
            outputTableNames: { type: Type.ARRAY, items: { type: Type.STRING }, description: 'Names of table parameters to read back after the call.' },
            client: { type: Type.STRING, description: 'SAP client/mandant, e.g. 800.' }
          },
          required: ['functionName']
        },
        pluginName,
        category: 'Resource Tool'
      });
    }

    if (capabilities.includes('hana_metadata_discovery')) {
      this.localTools.push({
        name: 'hana_metadata_discovery',
        description: 'Live SAP HANA DB (BTP-connected S/4HANA HANA database) schema discovery. Dynamically discovers real schemas, tables, views, and columns matching a search term via SYS.SCHEMAS/SYS.TABLES/SYS.VIEWS/SYS.TABLE_COLUMNS catalog queries — never a hardcoded object list. Use this BEFORE hana_sql_query to confirm real table/column names. Never returns mock data — fails honestly with the real connection error if the live HANA database cannot be reached.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            searchTerm: { type: Type.STRING, description: 'Business keyword to search for in table/view names or comments, e.g. "sales", "customer", "material".' }
          },
          required: ['searchTerm']
        },
        pluginName,
        category: 'Resource Tool'
      });
    }

    if (capabilities.includes('hana_sql_query')) {
      this.localTools.push({
        name: 'hana_sql_query',
        description: 'Live SAP HANA DB (BTP-connected S/4HANA HANA database) read-only SQL execution. Executes exactly ONE validated read-only SELECT (or WITH ... SELECT) statement directly against the live HANA database and returns the real result rows. Only ever use table/column names already confirmed live via hana_metadata_discovery — never invent names. INSERT/UPDATE/DELETE/DDL/multi-statement SQL is rejected before execution. Never returns mock data — fails honestly with the real connection/validation error if the query cannot be run.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            sql: { type: Type.STRING, description: 'A single read-only SELECT (or WITH ... SELECT) statement using only real, already-discovered schema/table/column names.' },
            maxRows: { type: Type.NUMBER, description: 'Maximum rows to return (default 500).' }
          },
          required: ['sql']
        },
        pluginName,
        category: 'Resource Tool'
      });
    }
  }

  /** Tools offered to the LLM: enabled built-in tools plus the live tool lists of connected remote servers. */
  public getRegistry(userRole?: UserRole) {
    this.refreshStale();
    const local = this.localTools.filter(t => {
      const s = getMcpServer(t.pluginName);
      return !s || (s.enabled && toolAllowed(s, t.name) && (userRole === undefined || roleAllowed(s, userRole)));
    });
    const remote = this.remoteTools().filter(t => userRole === undefined || roleAllowed(getMcpServer(t.serverId)!, userRole));
    return {
      plugins: this.plugins(),
      tools: [...local, ...remote.map(({ serverId, remoteName, ...t }) => t)]
    };
  }

  public async executeTool(toolName: string, args: any, userRole: UserRole): Promise<any> {
    const start = Date.now();
    const tool = this.localTools.find(t => t.name === toolName);

    if (!tool) {
      const remote = this.remoteTools().find(t => t.name === toolName);
      if (!remote) return { error: `MCP Tool ${toolName} not found in registry.` };
      const server = getMcpServer(remote.serverId)!;
      if (!roleAllowed(server, userRole)) return { error: `Role '${userRole}' is not allowed to use MCP server ${server.name}.` };
      console.log(`[MCP Hub] Calling ${remote.remoteName} on MCP server ${server.id} (${server.transport})...`);
      try {
        const result = await callMcpTool(server.id, remote.remoteName, args);
        this.addTrace(toolName, server.id, 'Success', args, result, Date.now() - start);
        return result;
      } catch (err: any) {
        const error = err?.message || 'Unknown MCP error';
        this.addTrace(toolName, server.id, 'Failure', args, null, Date.now() - start, error);
        return { error };
      }
    }

    const plugin = getMcpServer(tool.pluginName);
    if (plugin && (!plugin.enabled || !toolAllowed(plugin, toolName))) {
      return { error: `MCP Plugin ${tool.pluginName} is disabled or unreachable.` };
    }
    if (plugin && !roleAllowed(plugin, userRole)) {
      return { error: `Role '${userRole}' is not allowed to use MCP server ${plugin.name}.` };
    }

    console.log(`[MCP Hub] Orchestrating execution of ${toolName} via local...`);

    let result: any;
    try {
      // Live connector call — no simulated latency/data; failures surface the real backend error.
      result = this.executeLocalTool(toolName, args);

      this.addTrace(toolName, tool.pluginName, 'Success', args, result, Date.now() - start);
      return result;
    } catch (err) {
      const error = err instanceof Error ? err.message : 'Unknown MCP error';
      this.addTrace(toolName, tool.pluginName, 'Failure', args, null, Date.now() - start, error);
      return { error };
    }
  }

  // Live-only dispatch: no fallback, no fabricated data. Errors propagate to the caller as-is.
  private executeLocalTool(toolName: string, args: any): any {
    if (toolName === 'ecc_rfc_read_table') {
      return sapEccTableGateway.readTable({
        table: args?.table,
        fields: Array.isArray(args?.fields) ? args.fields : undefined,
        filters: Array.isArray(args?.filters) ? args.filters : (typeof args?.filters === 'string' ? args.filters : undefined),
        row_limit: typeof args?.rowCount === 'number' ? args.rowCount : undefined,
        offset: typeof args?.rowSkip === 'number' ? args.rowSkip : undefined,
        client: args?.client
      });
    }
    if (toolName === 'ecc_rfc_execute_function') {
      return executeLiveEccFunction({
        functionName: args?.functionName,
        importParams: args?.importParams,
        tableParams: args?.tableParams,
        exportParamNames: Array.isArray(args?.exportParamNames) ? args.exportParamNames : undefined,
        outputTableNames: Array.isArray(args?.outputTableNames) ? args.outputTableNames : undefined,
        client: args?.client
      });
    }
    if (toolName === 'hana_metadata_discovery') {
      return discoverHanaMetadata(args?.searchTerm);
    }
    if (toolName === 'hana_sql_query') {
      return executeReadOnlySelect(args?.sql, typeof args?.maxRows === 'number' ? args.maxRows : undefined);
    }
    throw new Error(`No live local handler is registered for MCP tool '${toolName}'.`);
  }

  private addTrace(toolName: string, pluginName: string, status: any, input: any, output: any, latency: number, error?: string) {
    const trace: MCPExecutionTrace = {
      id: `trace_${Math.random().toString(36).substring(7)}`,
      toolName,
      pluginName,
      status,
      timestamp: new Date().toISOString(),
      latency,
      input,
      output,
      error
    };
    this.traces.unshift(trace);
    if (this.traces.length > 50) this.traces.pop();
  }

  public getTraces(): MCPExecutionTrace[] {
    return this.traces;
  }

}

export const mcpHub = new MCPHubService();
