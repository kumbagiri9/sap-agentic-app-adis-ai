import express from "express";
import http from "http";
import path from "path";
import fs from "fs";
import { createProxyMiddleware } from "http-proxy-middleware";
import { idocService } from "./services/idocService";
import { eccService } from "./services/eccService";
import { sapEccTableGateway } from "./services/eccTableGateway";
import { eccLiveTableReader } from "./services/eccLiveConnector";
import { loadSapSystems } from "./services/platform/sapSystemsConfig";
import { sapSystemMiddleware } from "./services/platform/sapContext";
import { sapGatewayHandler } from "./services/platform/sapGateway";
import { registerSystemRoutes } from "./services/platform/systemsApi";
import { registerAdminRoutes } from "./services/platform/adminApi";
import { applySettingsToEnv } from "./services/platform/appSettings";
import { activeSapSystem, activeEccSystem, sapOrigin, sapClient, sapBasicAuth, sapHostLabel, getSapSystem, defaultSapSystemId, isProductionProfile, listSapSystems } from "./services/platform/sapSystems";

async function startServer() {
  // Try to load any local env variables from .env if running standalone/dev mode
  try {
    const envPath = path.resolve(process.cwd(), '.env');
    if (fs.existsSync(envPath)) {
      const envContent = fs.readFileSync(envPath, 'utf-8');
      envContent.split('\n').forEach(line => {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
          const firstEquals = trimmed.indexOf('=');
          const key = trimmed.slice(0, firstEquals).trim();
          let val = trimmed.slice(firstEquals + 1).trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          if (key && !process.env[key]) {
            process.env[key] = val;
          }
        }
      });
      console.log("[ENV] Read raw configuration parameters securely.");
    }
  } catch (e) {
    console.warn("[ENV] Statically parsing local .env file failed. Handled by framework environment mapping.");
  }

  sapEccTableGateway.setLiveTableReader(eccLiveTableReader);
  applySettingsToEnv();
  (await import("./services/platform/pluginHub")).applyPluginsToEnv();
  (await import("./services/platform/localAgent")).startLocalAgent();
  const sapSystems = loadSapSystems();
  console.log(`[SAP SYSTEMS] ${sapSystems.map(s => `${s.id} (${s.type}, ${s.connectivity})`).join(', ') || 'none configured'}; default ${defaultSapSystemId() || '-'}`);
  import("./services/platform/mcpServers").then(async m => {
    await m.refreshAllMcpServers();
    const remote = m.listMcpServers().filter(s => !s.builtin && s.enabled);
    console.log(`[MCP] ${remote.length ? remote.map(s => `${s.id}: ${m.getMcpStatus(s.id).state} (${m.getMcpStatus(s.id).tools.length} tools)`).join(', ') : 'no external MCP servers configured'}`);
  }).catch(e => console.warn(`[MCP] startup check failed: ${e?.message || e}`));

  const { processSapQuery, isSimulatedTool } = await import("./services/geminiService");
  const { buildAnswerProvenance } = await import("./services/answerProvenance");

  // Persistent audit trail (one JSON line per answered question, one file per day).
  const auditDir = path.resolve(process.cwd(), 'logs', 'audit');
  const appendAudit = (entry: Record<string, unknown>) => {
    fs.promises.mkdir(auditDir, { recursive: true })
      .then(() => fs.promises.appendFile(path.join(auditDir, `audit-${String(entry.timestamp).slice(0, 10)}.jsonl`), JSON.stringify(entry) + '\n', 'utf-8'))
      .catch(err => console.error('[AUDIT LOG WRITE ERROR]', err));
  };
  (await import("./services/errorResolutionService")).setErrorResolutionAuditSink(appendAudit);

  // Self-signed SAP Gateway certificates are accepted outside the production profile; in production,
  // trust is configured via NODE_EXTRA_CA_CERTS unless SAP_TLS_INSECURE=true is set explicitly.
  if (!isProductionProfile() || /^(1|true|yes)$/i.test(process.env.SAP_TLS_INSECURE || '')) {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  }
  const app = express();
  const httpServer = http.createServer(app);
  const PORT = Number(process.env.PORT || 3000);

  // Dynamic Salesforce URL determination
  const salesforceRaw = process.env.SALESFORCE_INSTANCE_URL || 'https://login.salesforce.com';
  let salesforceUrl = salesforceRaw.trim().replace(/\/+$/, '');
  if (salesforceUrl.includes('.lightning.force.com')) {
    salesforceUrl = salesforceUrl.replace('.lightning.force.com', '.my.salesforce.com');
  }

  // Set up reverse proxies for Salesforce and SAP system APIs before any body-parsing middleware
  app.get('/healthz', (_req, res) => res.json({ status: 'ok' }));
  app.get('/readyz', (_req, res) => {
    const systems = listSapSystems();
    res.status(systems.length ? 200 : 503).json({ status: systems.length ? 'ready' : 'no SAP system configured', systems: systems.map(s => s.id) });
  });
  app.use(sapSystemMiddleware);
  app.use('/__sapgw', express.raw({ type: () => true, limit: '50mb' }), sapGatewayHandler);

  app.use(
    '/api/salesforce-proxy',
    createProxyMiddleware({
      target: salesforceUrl,
      changeOrigin: true,
      secure: false,
      pathRewrite: { '^/api/salesforce-proxy': '' },
    })
  );

  app.use(
    '/api/sap-s8h-proxy',
    createProxyMiddleware({
      target: activeSapSystem().url || 'http://127.0.0.1',
      router: (req) => {
        const id = String(req.headers['x-sap-system'] || '');
        return sapOrigin(getSapSystem(id) || activeSapSystem());
      },
      changeOrigin: true,
      secure: false,
      pathRewrite: { '^/api/sap-s8h-proxy': '' },
    })
  );

  // SAP ECC reverse proxy: the ECC named in x-sap-system, otherwise the default ECC of the registry.
  const eccForRequest = (req: any) => {
    const named = getSapSystem(String(req.headers['x-sap-system'] || ''));
    return named?.type === 'ECC' ? named : activeEccSystem();
  };

  app.use(
    '/api/sap-ecc-proxy',
    createProxyMiddleware({
      target: activeEccSystem()?.url || 'http://127.0.0.1',
      router: (req) => eccForRequest(req)?.url || 'http://127.0.0.1',
      changeOrigin: true,
      secure: false,
      on: {
        proxyReq: (proxyReq, req) => {
          const s = eccForRequest(req);
          if (s) proxyReq.setHeader('Authorization', 'Basic ' + Buffer.from(`${s.user || ''}:${s.password || ''}`).toString('base64'));
        }
      },
      pathRewrite: { '^/api/sap-ecc-proxy': '' },
    })
  );

  // Parse incoming JSON body payloads with safety limits for base64 screenshots and documents
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));

  // Handle payload too large errors gracefully from body-parser
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err && (err.status === 413 || err.type === 'entity.too.large')) {
      return res.status(413).json({ error: "Payload too large." });
    }
    next(err);
  });

  // Full-stack secure Gemini API route
  process.on('unhandledRejection', (reason: any) => {
    if (reason?.message === 'GENERATION_CANCELLED_BY_USER') return;
    throw reason;
  });

  // SAP Configuration Intelligence & Execution: plan state, governed approval/execution, transport creation.
  const cfgRole = async (req: express.Request) => {
    const role = String(req.get('x-user-role') || '');
    const { RBAC_PROFILES } = await import('./services/sapService');
    if (!role || !(role in RBAC_PROFILES)) throw Object.assign(new Error('A valid authenticated role (x-user-role) is required.'), { status: 403 });
    return role;
  };
  const cfgHandle = (fn: (req: express.Request) => Promise<unknown>) => async (req: express.Request, res: express.Response) => {
    try { res.json(await fn(req)); } catch (e: any) { res.status(e?.status || 400).json({ error: String(e?.message || e) }); }
  };
  app.get('/api/config-migration/:id', cfgHandle(async req => {
    const p = (await import('./services/configMigrationService')).getConfigPlan(String(req.params.id));
    if (!p) throw Object.assign(new Error('Plan not found.'), { status: 404 });
    return p;
  }));
  app.post('/api/config-migration/:id/update', cfgHandle(async req => (await import('./services/configMigrationService')).updateConfigPlan(String(req.params.id), req.body || {}, await cfgRole(req))));
  app.post('/api/config-migration/:id/execute', cfgHandle(async req => (await import('./services/configMigrationService')).executeConfigPlan(String(req.params.id), { itemIds: Array.isArray(req.body?.itemIds) ? req.body.itemIds.map(String) : undefined, dryRun: !!req.body?.dryRun, role: await cfgRole(req) })));
  app.post('/api/config-migration/:id/stop', cfgHandle(async req => (await import('./services/configMigrationService')).stopConfigPlan(String(req.params.id), await cfgRole(req))));
  app.post('/api/config-migration/:id/transport', cfgHandle(async req => (await import('./services/configMigrationService')).createCustomizingTransport(String(req.params.id), await cfgRole(req), String(req.body?.description || ''))));

  // Enterprise Planning & Intelligence (feature flag ENTERPRISE_PLANNING_ENABLED; routes answer 404 while it is off).
  (await import('./services/planning/planningApi')).registerPlanningRoutes(app, appendAudit);

  app.post("/api/gemini/query", async (req, res) => {
    const { query, userRole, history, images, backendTarget } = req.body;

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Transfer-Encoding', 'chunked');
    const startedAt = Date.now();
    let cancelled = false;
    res.on('close', () => { if (!res.writableEnded) cancelled = true; });
    const auditCancelled = () => appendAudit({
      timestamp: new Date().toISOString(),
      userRole,
      backendTarget,
      query: typeof query === 'string' ? query.slice(0, 300) : '',
      status: 'cancelled',
      durationMs: Date.now() - startedAt
    });

    try {
      const response = await processSapQuery(
        query,
        userRole,
        history,
        (name, action) => {
          // Stop the agent pipeline at its next step once the user pressed Stop.
          if (cancelled) throw new Error('GENERATION_CANCELLED_BY_USER');
          res.write(JSON.stringify({ type: 'agent_update', name, action }) + '\n');
        },
        images,
        backendTarget
      );

      if (cancelled) {
        auditCancelled();
        return;
      }

      // Final pipeline stage: Audit Log — record the completed query/response cycle
      const auditEntry = {
        timestamp: new Date().toISOString(),
        userRole,
        backendTarget,
        query: typeof query === 'string' ? query.slice(0, 300) : '',
        toolCount: Array.isArray(response.toolResults) ? response.toolResults.length : 0
      };
      console.log('[AUDIT LOG]', JSON.stringify(auditEntry));
      let provenance = null;
      try {
        provenance = buildAnswerProvenance(typeof query === 'string' ? query : '', response, Date.now() - startedAt, isSimulatedTool, backendTarget);
      } catch (provErr) {
        console.error('[ANSWER PROVENANCE ERROR]', provErr);
      }
      appendAudit({
        ...auditEntry,
        status: 'answered',
        durationMs: Date.now() - startedAt,
        answerKind: provenance?.kind,
        channel: provenance?.channel,
        records: provenance?.records,
        tools: Array.isArray(response.toolResults) ? [...new Set(response.toolResults.map((r: any) => r?.toolName).filter(Boolean))] : []
      });
      res.write(JSON.stringify({
        type: 'agent_update',
        name: 'Audit Log',
        action: `Recorded audit trail entry for this query/response cycle (role: ${userRole}, backend: ${backendTarget}, tool results: ${auditEntry.toolCount}).`
      }) + '\n');

      res.write(JSON.stringify({ 
        type: 'result', 
        text: response.text, 
        toolResults: response.toolResults,
        provenance
      }) + '\n');
      res.end();
    } catch (error) {
      if (cancelled) {
        auditCancelled();
        return;
      }
      console.error("Backend error in processSapQuery routing:", error);
      appendAudit({
        timestamp: new Date().toISOString(),
        userRole,
        backendTarget,
        query: typeof query === 'string' ? query.slice(0, 300) : '',
        status: 'failed',
        durationMs: Date.now() - startedAt,
        error: String((error as any)?.message || error).slice(0, 300)
      });
      res.write(JSON.stringify({
        type: 'result',
        text: "I encountered an error connecting to the SAP Core Gateway. Please verify the environment credentials.",
        toolResults: []
      }) + '\n');
      res.end();
    }
  });

  // Recent audit trail entries (newest first) for administrators.
  app.get("/api/audit/recent", async (req, res) => {
    if (req.get('x-user-role') !== 'Administrator') return res.status(403).json({ error: 'Administrator role required.' });
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 500);
    try {
      const files = (await fs.promises.readdir(auditDir).catch(() => [] as string[])).filter(f => /^audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().reverse();
      const entries: unknown[] = [];
      for (const f of files) {
        const lines = (await fs.promises.readFile(path.join(auditDir, f), 'utf-8')).split('\n').filter(Boolean).reverse();
        for (const line of lines) {
          try { entries.push(JSON.parse(line)); } catch { /* skip malformed line */ }
          if (entries.length >= limit) break;
        }
        if (entries.length >= limit) break;
      }
      res.json({ entries });
    } catch (err) {
      res.status(500).json({ error: 'Audit trail could not be read.' });
    }
  });

  // IDocs API routes to synchronize IDoc state between backend and frontend
  app.get("/api/idocs/state", (req, res) => {
    res.json(idocService.getState());
  });

  app.post("/api/idocs/update-status", async (req, res) => {
    const { idocId, newStatus } = req.body;
    const result = await idocService.updateIdocStatus(idocId, newStatus);
    res.json(result);
  });

  app.post("/api/idocs/update-field-data", async (req, res) => {
    const { idocId, segmentName, fieldsToUpdate, newStatus } = req.body;
    const result = await idocService.updateIdocFieldData(idocId, segmentName, fieldsToUpdate, newStatus);
    res.json(result);
  });

  app.post("/api/idocs/reprocess", async (req, res) => {
    const { idocId, currentUserEmail } = req.body;
    const result = await idocService.reprocessIdoc(idocId, currentUserEmail);
    res.json(result);
  });

  app.post("/api/idocs/create-rfc", (req, res) => {
    const { name } = req.body;
    idocService.createRfcDestination(name);
    res.json({ success: true });
  });

  app.post("/api/idocs/add-spro-mapping", (req, res) => {
    const { glAccount, costCenter } = req.body;
    idocService.addSproMapping(glAccount, costCenter);
    res.json({ success: true });
  });

  app.post("/api/idocs/audit-log", (req, res) => {
    const { log } = req.body;
    idocService.addAuditLog(log);
    res.json({ success: true });
  });

  // Cross-module live update agent — human approval decision on a proposed field change (audited).
  app.post("/api/live-update/decide", async (req, res) => {
    const { proposalId, decision } = req.body;
    const { decideLiveUpdateProposal } = await import("./services/liveUpdateService");
    const result = await decideLiveUpdateProposal(String(proposalId || ''), decision === 'approve' ? 'approve' : 'reject');
    appendAudit({ timestamp: new Date().toISOString(), event: 'live_update_decision', proposalId, decision, success: result.success, message: result.message.slice(0, 400) });
    res.json(result);
  });

  // Analyze & Fix — approve / reject / retry / rollback of a proposed error fix (audited inside the service).
  app.post("/api/error-resolution/decide", async (req, res) => {
    const { caseId, fixId, decision } = req.body || {};
    const allowed = ['approve', 'reject', 'retry', 'rollback'];
    if (!allowed.includes(decision)) return res.status(400).json({ success: false, message: 'decision must be approve, reject, retry or rollback.' });
    const { decideErrorResolution } = await import("./services/errorResolutionService");
    try {
      res.json(await decideErrorResolution(String(caseId || ''), String(fixId || ''), decision, String(req.get('x-user-role') || '')));
    } catch (e: any) {
      res.json({ success: false, message: `The fix could not be processed: ${e?.message || e}. Check the live state before trying again.`, state: 'unknown', canRetry: false, canRollback: false, log: [] });
    }
  });

  // SD Autonomous Actions — human approval decision on a live S/4HANA write proposal
  app.post("/api/sd-action/decide", async (req, res) => {
    const { proposalId, decision } = req.body;
    const { decideSdActionProposal } = await import("./services/sdAutonomousActionsService");
    const result = await decideSdActionProposal(proposalId, decision);
    res.json(result);
  });

  // VA01 Create Standard Order screen: live value helps, master-data checks and the live create (audited).
  app.get("/api/s4/va01/value-help", async (_req, res) => {
    try {
      const { getVa01ValueHelps } = await import("./services/va01Service");
      res.json({ success: true, ...(await getVa01ValueHelps()) });
    } catch (e: any) {
      res.json({ success: false, message: e?.message || String(e) });
    }
  });
  app.post("/api/s4/va01/check", async (req, res) => {
    try {
      const { kind, id, salesOrg, distChannel, division } = req.body || {};
      const { checkVa01Entity } = await import("./services/va01Service");
      res.json(await checkVa01Entity(String(kind || ''), String(id || ''), salesOrg, distChannel, division));
    } catch (e: any) {
      res.json({ found: false, message: e?.message || String(e) });
    }
  });
  app.post("/api/s4/va01/create", async (req, res) => {
    try {
      const { createVa01SalesOrder } = await import("./services/va01Service");
      const result = await createVa01SalesOrder(req.body || {});
      appendAudit({ timestamp: new Date().toISOString(), event: 'va01_create_sales_order', success: result.success, salesOrder: (result as any).salesOrder || null, soldTo: req.body?.soldTo, message: String(result.message || '').slice(0, 400) });
      res.json(result);
    } catch (e: any) {
      res.json({ success: false, message: e?.message || String(e) });
    }
  });

  // FICO Autonomous Actions — human approval decision on a live S/4HANA write proposal
  app.post("/api/fico-action/decide", async (req, res) => {
    const { proposalId, decision } = req.body;
    const { decideFicoActionProposal } = await import("./services/ficoAutonomousActionsService");
    const result = await decideFicoActionProposal(proposalId, decision);
    res.json(result);
  });

  // EWM/WM Autonomous Actions — human approval decision on a live embedded EWM write proposal
  app.post("/api/ewm-action/decide", async (req, res) => {
    const { proposalId, decision } = req.body;
    const { decideEwmActionProposal } = await import("./services/ewmAutonomousActionsService");
    const result = await decideEwmActionProposal(proposalId, decision);
    res.json(result);
  });

  // SAP TM Autonomous Actions — human approval decision on a live embedded TM write proposal
  app.post("/api/tm-action/decide", async (req, res) => {
    const { proposalId, decision } = req.body;
    const { decideTmActionProposal } = await import("./services/tmAutonomousActionsService");
    const result = await decideTmActionProposal(proposalId, decision);
    res.json(result);
  });

  // SAP PP Autonomous Actions — human approval decision on a live S/4HANA write proposal
  app.post("/api/pp-action/decide", async (req, res) => {
    const { proposalId, decision } = req.body;
    const { decidePpActionProposal } = await import("./services/ppAutonomousActionsService");
    const result = await decidePpActionProposal(proposalId, decision);
    res.json(result);
  });

  // SAP MM Autonomous Actions — human approval decision on a live S/4HANA write proposal
  app.post("/api/mm-action/decide", async (req, res) => {
    const { proposalId, decision } = req.body;
    const { decideMmActionProposal } = await import("./services/mmAutonomousActionsService");
    const result = await decideMmActionProposal(proposalId, decision);
    res.json(result);
  });

  // SAP QM Autonomous Actions — human approval decision on a live S/4HANA write proposal
  app.post("/api/qm-action/decide", async (req, res) => {
    const { proposalId, decision } = req.body;
    const { decideQmActionProposal } = await import("./services/qmAutonomousActionsService");
    const result = await decideQmActionProposal(proposalId, decision);
    res.json(result);
  });

  // SAP HR Autonomous Actions — human approval decision on a live S/4HANA write proposal
  app.post("/api/hr-action/decide", async (req, res) => {
    const { proposalId, decision } = req.body;
    const { decideHrActionProposal } = await import("./services/hrAutonomousActionsService");
    const result = await decideHrActionProposal(proposalId, decision);
    res.json(result);
  });

  // SAP ECC AI Agent API routes
  app.get("/api/ecc/status", async (req, res) => {
    const status: any = eccService.getSystemStatus();
    const { eccLiveSystemInfo } = await import("./services/eccLiveConnector");
    const info = await eccLiveSystemInfo();
    // Only values SAP reports itself; nothing estimated or defaulted.
    const live = info ? {
      systemId: info.RFCSYSID, release: `SAP_BASIS ${info.RFCSAPRL}`, database: info.RFCDBSYS, kernelRelease: info.RFCKERNRL,
      operatingSystem: info.RFCOPSYS, applicationServer: info.RFCDEST, isLive: true
    } : { release: '', database: '', kernelRelease: '', operatingSystem: '', isLive: false };
    res.json({
      ...status, ...live,
      host: status.host, port: status.port, client: status.client, user: status.user || '',
      instanceNo: status.instanceNo || (info?.RFCDEST?.match(/_(\d{2})$/) || [])[1] || '',
      pingLatencyMs: undefined, activeSessionsCount: undefined, workProcessesTotal: undefined, workProcessesActive: undefined, workProcessesIdle: undefined, queueDepth: undefined
    });
  });

  app.get("/api/ecc/ping", async (req, res) => {
    const result = await eccService.verifyLiveConnection();
    const { eccLogonState } = await import("./services/eccLiveConnector");
    const logon = eccLogonState();
    // A reachable server is not "connected" while SAP is rejecting the configured logon.
    if (logon.blocked) return res.json({ ...result, success: false, message: `ECC server reachable, but logon is failing: ${logon.reason}` });
    res.json(result);
  });

  // Real live S/4HANA (S8H) Gateway reachability check — credentials stay server-side only,
  // never sent to the browser (rules.md: no live credential exposure to the client bundle).
  app.get("/api/s8h/ping", async (req, res) => {
    const start = Date.now();
    try {
      const sys = activeSapSystem();
      const response = await fetch(`${sapOrigin()}/sap/opu/odata/IWFND/CATALOGSERVICE;v=2/ServiceCollection?$top=1&$format=json&sap-client=${sapClient()}`, {
        method: 'GET',
        headers: { 'Authorization': sapBasicAuth(), 'Accept': 'application/json' }
      });
      const latencyMs = Date.now() - start;
      res.json({ success: response.ok, status: response.status, latencyMs, systemId: sys.id, message: response.ok ? `Live connection to SAP S/4HANA (${sys.id}, Client ${sys.client}) verified in ${latencyMs}ms.` : `Live probe returned HTTP ${response.status} \u2014 connection not verified.` });
    } catch (err: any) {
      res.json({ success: false, status: 0, latencyMs: Date.now() - start, message: `Live probe failed: ${err?.message || String(err)}.` });
    }
  });

  // These ECC endpoints are backed by static/simulated content, not live ECC reads, so they are
  // refused instead of returning data that did not come from the ECC system.
  app.use([
    '/api/ecc/report', '/api/ecc/sd/customizing-audit', '/api/ecc/sd/otc-360', '/api/ecc/sd/customer-360',
    '/api/ecc/sd/analytics', '/api/ecc/sd/returns', '/api/ecc/sd/action', '/api/ecc/sd/explain-delay',
    '/api/ecc/sd/explain-pricing', '/api/ecc/agent/discover-metadata', '/api/ecc/agent/bapi-schema',
    '/api/ecc/agent/execute-bapi', '/api/ecc/agent/read-abap-code', '/api/ecc/agent/write-abap-code'
  ], (req, res) => {
    res.status(501).json({ error: `${req.baseUrl} is not available: it does not read live SAP ECC data. Use the live ECC chat agent or the table reader instead.` });
  });

  app.get("/api/ecc/report", (req, res) => {
    const report = eccService.getAutonomousReport();
    res.json(report);
  });

  // Live status metrics for the Copilot welcome dashboard (measured evidence only).
  (await import("./services/dashboardMetricsService")).registerDashboardMetricsRoute(app, auditDir);

  registerSystemRoutes(app);
  registerAdminRoutes(app);
  (await import("./services/platform/localAgentApi")).registerLocalAgentRoutes(app);

  app.get("/api/ecc/transactions", (req, res) => {
    const module = (req.query.module as string) || 'ALL';
    try {
      res.json(eccService.getLiveTransactions(module));
    } catch (err: any) {
      res.status(502).json({ error: String(err?.message || err).replace(/^\[LIVE SAP REQUIRED\]\s*/, '') });
    }
  });

  app.get("/api/ecc/tcode-url", (req, res) => {
    const tcode = (req.query.tcode as string) || 'VA03';
    const client = (req.query.client as string) || '800';
    const url = eccService.generateTcodeUrl(tcode, client);
    res.json({ tcode, client, url });
  });

  // SAP ECC SD (Sales & Distribution) Specialized API Routes
  app.get("/api/ecc/sd/dashboard-report", (req, res) => {
    const report = eccService.getSdAgentDashboardReport();
    res.json(report);
  });

  app.get("/api/ecc/sd/sales-orders", (req, res) => {
    const customer = req.query.customer as string;
    const salesOrg = req.query.salesOrg as string;
    const docType = req.query.docType as string;
    const status = req.query.status as string;
    const search = req.query.search as string;
    const orders = eccService.getSalesOrders({ customer, salesOrg, docType, status, search });
    res.json(orders);
  });

  app.get("/api/ecc/sd/sales-order/:orderId", (req, res) => {
    const order = eccService.getSalesOrderDetail(req.params.orderId);
    if (!order) {
      return res.status(404).json({ error: `Sales Order ${req.params.orderId} not found in SAP ECC (${eccService.config.sysId}, Client ${eccService.config.client})` });
    }
    res.json(order);
  });

  app.get("/api/ecc/sd/deliveries", (req, res) => {
    const shippingPoint = req.query.shippingPoint as string;
    const customer = req.query.customer as string;
    const status = req.query.status as string;
    const deliveries = eccService.getDeliveries({ shippingPoint, customer, status });
    res.json(deliveries);
  });

  app.get("/api/ecc/sd/delivery/:deliveryNo", (req, res) => {
    const delivery = eccService.getDeliveryDetail(req.params.deliveryNo);
    if (!delivery) {
      return res.status(404).json({ error: `Outbound Delivery ${req.params.deliveryNo} not found in SAP ECC (${eccService.config.sysId}, Client ${eccService.config.client})` });
    }
    res.json(delivery);
  });

  app.get("/api/ecc/sd/billing-docs", (req, res) => {
    const payer = req.query.payer as string;
    const status = req.query.status as string;
    const billingDocs = eccService.getBillingDocuments({ payer, status });
    res.json(billingDocs);
  });

  app.get("/api/ecc/sd/billing-doc/:docNo", (req, res) => {
    const doc = eccService.getBillingDocumentDetail(req.params.docNo);
    if (!doc) {
      return res.status(404).json({ error: `Billing Document ${req.params.docNo} not found in SAP ECC (${eccService.config.sysId}, Client ${eccService.config.client})` });
    }
    res.json(doc);
  });

  app.get("/api/ecc/sd/customer/:customerNo", (req, res) => {
    const customer = eccService.getCustomerMaster(req.params.customerNo);
    if (!customer) {
      return res.status(404).json({ error: `Customer ${req.params.customerNo} not found in SAP ECC (${eccService.config.sysId}, Client ${eccService.config.client})` });
    }
    res.json(customer);
  });

  app.get("/api/ecc/sd/customers", (req, res) => {
    const search = req.query.search as string;
    const customers = eccService.getCustomersList(search);
    res.json(customers);
  });

  app.get("/api/ecc/sd/atp-check", (req, res) => {
    const material = String(req.query.material || '').trim();
    if (!material) return res.status(400).json({ error: 'A material number is required.' });
    try {
      const atpResult = eccService.checkAtpAvailability(material, (req.query.plant as string) || undefined, req.query.qty ? parseFloat(req.query.qty as string) : undefined, req.query.date as string);
      res.json(atpResult);
    } catch (err: any) {
      res.status(400).json({ error: String(err?.message || err).replace(/^\[LIVE SAP REQUIRED\]\s*/, '') });
    }
  });

  app.get("/api/ecc/sd/document-flow/:docNo", (req, res) => {
    const flow = eccService.getDocumentFlow(req.params.docNo);
    res.json(flow);
  });

  app.get("/api/ecc/sd/customizing-audit", (req, res) => {
    const topic = req.query.topic as string;
    const config = eccService.getSdCustomizing(topic);
    res.json(config);
  });

  app.get("/api/ecc/sd/otc-360/:orderId", (req, res) => {
    const otc = eccService.getOtc360View(req.params.orderId);
    res.json(otc);
  });

  app.get("/api/ecc/sd/customer-360/:customerNo", (req, res) => {
    const c360 = eccService.getCustomer360View(req.params.customerNo);
    res.json(c360);
  });

  app.get("/api/ecc/sd/analytics", (req, res) => {
    const timeframe = req.query.timeframe as string;
    const salesOrg = req.query.salesOrg as string;
    const analytics = eccService.getSdAnalytics({ timeframe, salesOrg });
    res.json(analytics);
  });

  app.get("/api/ecc/sd/returns", (req, res) => {
    const customerNo = req.query.customerNo as string;
    const status = req.query.status as string;
    const returns = eccService.queryReturnOrders({ customerNo, status });
    res.json(returns);
  });

  app.post("/api/ecc/sd/action/propose", (req, res) => {
    const proposal = eccService.proposeSdAction(req.body);
    res.json(proposal);
  });

  app.post("/api/ecc/sd/action/execute", (req, res) => {
    const { proposalId, approvalToken } = req.body;
    try {
      const result = eccService.executeSdAction(proposalId, approvalToken);
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get("/api/ecc/sd/explain-delay/:orderId", (req, res) => {
    const explanation = eccService.explainOrderBlockOrDelay(req.params.orderId);
    res.json(explanation);
  });

  app.get("/api/ecc/sd/explain-pricing/:orderId", (req, res) => {
    const itemNo = req.query.itemNo ? parseInt(req.query.itemNo as string, 10) : undefined;
    const pricing = eccService.explainPricingConditions(req.params.orderId, itemNo);
    res.json(pricing);
  });

  // =========================================================================
  // SAP ECC 6.0 Autonomous Metadata-Driven Agentic Engine API Routes
  // =========================================================================

  // Step 1: Dynamic Discovery (The Explorer) - DD02T, DD03L, TFDIR
  app.all("/api/ecc/agent/discover-metadata", (req, res) => {
    const query = (req.method === 'POST' ? req.body.query : req.query.query) || '';
    const module = (req.method === 'POST' ? req.body.module : req.query.module) as string;
    const objectType = (req.method === 'POST' ? req.body.objectType : req.query.objectType) || 'ALL';
    const result = eccService.discoverMetadata(query, module, objectType);
    res.json(result);
  });

  // Step 1: BAPI Schema Inspector (The Inspector) - FUPARAREF, DESO
  app.all("/api/ecc/agent/bapi-schema", (req, res) => {
    const bapiName = (req.method === 'POST' ? req.body.bapiName : req.query.bapiName) || 'BAPI_SALESORDER_CREATEFROMDAT2';
    const result = eccService.getBapiSchema(bapiName);
    res.json(result);
  });

  // Step 1 & 2: Universal Table Reader (RFC_READ_TABLE with Safety Interceptor)
  app.post("/api/ecc/agent/read-table", (req, res) => {
    const { tableName, fields, options, rowCount, rowSkip } = req.body;
    try {
      const result = eccService.readTable(tableName, fields, options, rowCount, rowSkip);
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // ECC IDoc agent actions for the ECC card (read-only, live EDIDC/EDIDS/EDID4 via RFC).
  app.post("/api/ecc/agent/idoc", (req, res) => {
    const { action, idocNumber = '', messageType = '' } = req.body || {};
    const criteria = { searchIdocNumber: String(idocNumber || ''), messageType: messageType && messageType !== 'ALL' ? String(messageType) : undefined };
    try {
      switch (action) {
        case 'FIND_FAILED': return res.json(eccService.findFailedIdocs(criteria));
        case 'STATUS_51': return res.json(eccService.getStatus51Idocs(criteria));
        case 'EXPLAIN_ERROR': return res.json(eccService.explainIdocError(String(idocNumber)));
        case 'RELATE_DOCUMENT': return res.json(eccService.relateIdocToBusinessDocument(String(idocNumber)));
        case 'DETERMINE_ROOT_CAUSE': return res.json(eccService.determineIdocRootCause(String(idocNumber)));
        case 'REPROCESS_WORKFLOW':
          return res.status(400).json({ error: 'IDoc reprocessing is not executed from this app: the ECC connection is read-only. Reprocess the IDoc in SAP with BD87 (or program RBDMANI2), then ask again to see its new live status.' });
        default: return res.status(400).json({ error: `Unknown IDoc action '${action}'.` });
      }
    } catch (err: any) {
      res.status(400).json({ error: String(err?.message || err).replace(/^\[LIVE SAP REQUIRED\]\s*/, '') });
    }
  });

  // Step 2: Transactional BAPI Executor (State Manager with COMMIT/ROLLBACK)
  app.post("/api/ecc/agent/execute-bapi", (req, res) => {
    const { bapiName, importParams, tableParams, autoCommit } = req.body;
    try {
      const result = eccService.executeBapi(bapiName, importParams, tableParams, autoCommit !== false);
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // Step 3: ABAP Engine - Read Program / User Exit Source (RPY_PROGRAM_READ)
  app.all("/api/ecc/agent/read-abap-code", (req, res) => {
    const programName = (req.method === 'POST' ? req.body.programName : req.query.programName) || 'MV45AFZZ';
    const includeName = (req.method === 'POST' ? req.body.includeName : req.query.includeName) as string;
    const result = eccService.readAbapCode(programName, includeName);
    res.json(result);
  });

  // Step 3: ABAP Engine - Write & Activate ABAP Code (TR_FOREIGN_LOCK -> RPY_PROGRAM_UPDATE -> RS_WORKING_OBJECTS_ACTIVATE)
  app.post("/api/ecc/agent/write-abap-code", (req, res) => {
    const { programName, sourceCode, transportRequest, autoActivate } = req.body;
    try {
      const result = eccService.writeAbapCode(programName, sourceCode, transportRequest, autoActivate !== false);
      res.json(result);
    } catch (err: any) {
      res.status(400).json({ error: err.message });
    }
  });

  // Serve the frontend application
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { 
        middlewareMode: true,
        hmr: false
      },
      appType: "spa",
    });
    app.use(vite.middlewares);

    app.use('*all', async (req, res, next) => {
      const url = req.originalUrl;
      try {
        let template = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf-8');
        template = await vite.transformIndexHtml(url, template);
        res.status(200).set({ 'Content-Type': 'text/html' }).end(template);
      } catch (e: any) {
        if (vite && vite.ssrFixStacktrace) {
          vite.ssrFixStacktrace(e);
        }
        next(e);
      }
    });
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*all', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`Server is running on port ${PORT} with S/4HANA OData & Salesforce Proxies active.`);
  });
}

startServer();
