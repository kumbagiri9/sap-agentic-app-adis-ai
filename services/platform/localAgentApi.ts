// Server-only REST API for the Local AI Agent (admin configuration + question answering).
import express, { type Express } from 'express';
import { requireAdmin } from './adminAuth';
import { getLocalAgentConfig, saveLocalAgentConfig, testFolderAccess, reindex, getIndexStatus, listDocuments, folderStats, inventory, SUPPORTED_EXTENSIONS } from './localAgent';

export function registerLocalAgentRoutes(app: Express) {
  const json = express.json({ limit: '1mb' });

  app.get('/api/admin/local-agent', requireAdmin, (_req, res) => {
    res.json({ config: getLocalAgentConfig(), status: getIndexStatus(), stats: folderStats(), inventory: inventory(), supportedExtensions: SUPPORTED_EXTENSIONS });
  });

  app.put('/api/admin/local-agent', requireAdmin, json, (req, res) => {
    try { res.json({ ok: true, config: saveLocalAgentConfig(req.body || {}) }); } catch (e: any) { res.status(400).json({ error: e.message }); }
  });

  app.post('/api/admin/local-agent/test-folder', requireAdmin, json, async (req, res) => {
    res.json(await testFolderAccess(String(req.body?.path || ''), req.body?.recursive !== false));
  });

  app.post('/api/admin/local-agent/reindex', requireAdmin, json, (req, res) => {
    reindex(!!req.body?.full).catch(() => {});
    res.json({ ok: true, status: getIndexStatus() });
  });

  app.get('/api/admin/local-agent/status', requireAdmin, (_req, res) => {
    res.json({ status: getIndexStatus(), stats: folderStats(), inventory: inventory() });
  });

  app.get('/api/admin/local-agent/documents', requireAdmin, (req, res) => {
    res.json({ documents: listDocuments({ folderId: req.query.folder ? String(req.query.folder) : undefined, q: req.query.q ? String(req.query.q) : undefined }) });
  });

  // Folder role restrictions use the caller's role, as the chat endpoint does.
  app.post('/api/local-agent/ask', json, async (req, res) => {
    const question = String(req.body?.question || '').trim();
    if (!question) return res.status(400).json({ error: 'Ask a question.' });
    const { answerFromLocalFiles } = await import('../geminiService');
    res.json(await answerFromLocalFiles(question, String(req.body?.userRole || 'Business User') as any));
  });
}
