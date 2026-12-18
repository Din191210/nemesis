import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import express from 'express';
import dotenv from 'dotenv';
import morgan from 'morgan';
import { createStream } from 'rotating-file-stream';
import { createApp } from './src/backend/app.js';
import { resolveRuntimeDbPath } from './src/backend/db.js';
import { runForensicEngine } from './src/backend/services/forensic-engine.service.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

const PORT = process.env.PORT;
const isProduction = process.env.NODE_ENV === 'production';

function compressionMiddleware(req, res, next) {
  const acceptEncoding = req.headers['accept-encoding'] || '';
  if (!acceptEncoding.includes('gzip')) return next();

  const originalJson = res.json.bind(res);
  res.json = (body) => {
    const jsonStr = JSON.stringify(body);
    if (jsonStr.length < 1024) {
      res.setHeader('Content-Length', Buffer.byteLength(jsonStr));
      return res.end(jsonStr);
    }
    zlib.gzip(jsonStr, { level: 6 }, (err, compressed) => {
      if (err) {
        res.setHeader('Content-Length', Buffer.byteLength(jsonStr));
        return res.end(jsonStr);
      }
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', compressed.length);
      res.setHeader('Vary', 'Accept-Encoding');
      res.end(compressed);
    });
  };
  next();
}

async function startServer() {
  const { db, app: apiApp } = await createApp();

  // ── Performance Indexes ──────────────────────────────────────────────────
  db.exec('CREATE INDEX IF NOT EXISTS idx_packages_owner_lookup ON packages(owner_type, owner_name);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_packages_severity_priority ON packages(severity, is_priority);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_packages_owner_name ON packages(owner_name);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_packages_budget ON packages(budget DESC);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_packages_owner_budget ON packages(owner_name, budget, is_priority);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_spse_executions_status ON spse_executions(status_eksekusi);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_blacklist_end_date ON inaproc_blacklist(end_date);');

  // ── FTS5 Full-Text Search ────────────────────────────────────────────────
  const hasFts = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='packages_fts'").get();
  if (!hasFts) {
    console.log('[Worker] Creating FTS5 index...');
    const t = performance.now();
    db.exec(`CREATE VIRTUAL TABLE packages_fts USING fts5(
      package_name, owner_name, satker,
      content='packages', content_rowid='rowid',
      tokenize='unicode61 remove_diacritics 2'
    )`);
    db.exec(`INSERT INTO packages_fts(rowid, package_name, owner_name, satker)
      SELECT rowid, package_name, owner_name, satker FROM packages`);
    console.log(`[Worker] FTS5 built in ${((performance.now() - t) / 1000).toFixed(1)}s`);
  }

  // ── Owner Type Metrics ───────────────────────────────────────────────────
  const hasOTM = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_type_metrics'").get();
  if (!hasOTM) {
    console.log('[Worker] Creating owner_type_metrics...');
    db.exec(`CREATE TABLE owner_type_metrics (
      owner_type TEXT PRIMARY KEY,
      total_packages INTEGER NOT NULL,
      total_priority_packages INTEGER NOT NULL,
      total_potential_waste REAL NOT NULL,
      total_budget INTEGER NOT NULL,
      med_severity_packages INTEGER NOT NULL DEFAULT 0,
      high_severity_packages INTEGER NOT NULL DEFAULT 0,
      absurd_severity_packages INTEGER NOT NULL DEFAULT 0
    )`);
    db.exec(`INSERT INTO owner_type_metrics
      SELECT owner_type, COUNT(*), COALESCE(SUM(is_priority), 0),
        COALESCE(ROUND(SUM(potential_waste), 2), 0),
        COALESCE(SUM(COALESCE(budget, 0)), 0),
        COALESCE(SUM(CASE WHEN severity = 'med' THEN 1 ELSE 0 END), 0),
        COALESCE(SUM(CASE WHEN severity = 'high' THEN 1 ELSE 0 END), 0),
        COALESCE(SUM(CASE WHEN severity = 'absurd' THEN 1 ELSE 0 END), 0)
      FROM packages GROUP BY owner_type`);
    console.log('[Worker] owner_type_metrics created');
  }

  const app = express();

  // Ensure logs directory exists
  const logDirectory = path.join(__dirname, 'logs');
  if (!fs.existsSync(logDirectory)) {
    fs.mkdirSync(logDirectory, { recursive: true });
  }

  // Filename generator for daily rotation: prefix-dd-mm-yyyy.log
  const createLogFilename = (prefix) => (time, index) => {
    const t = time || new Date();
    const d = String(t.getDate()).padStart(2, '0');
    const m = String(t.getMonth() + 1).padStart(2, '0');
    const y = t.getFullYear();
    const idx = index > 1 ? `-${index}` : '';
    return `${prefix}-${d}-${m}-${y}${idx}.log`;
  };

  // Create daily rotating write streams with GZIP compression
  const accessLogStream = createStream(createLogFilename('access'), {
    interval: '1d', // rotate daily
    size: '100M', // also rotate if file exceeds 100MB
    path: logDirectory,
    compress: 'gzip', // natively gzip archives (~90% compression)
    maxFiles: 14 // standard 2 weeks retention for access logs
  });

  const errorLogStream = createStream(createLogFilename('error'), {
    interval: '1d',
    size: '20M',
    path: logDirectory,
    compress: 'gzip',
    maxFiles: 30 // keep silent errors longer for debugging
  });

  // Use 'short' format to drastically save horizontal log size without losing crucial endpoint info
  app.use(morgan('short', { stream: accessLogStream }));

  // Log only errors (status >= 400) to error stream
  app.use(morgan('short', {
    stream: errorLogStream,
    skip: (req, res) => res.statusCode < 400
  }));

  // Cleaner, colorized format for the immediate console
  app.use(morgan('dev'));

  // Response compression for API payloads
  app.use(compressionMiddleware);

  // Mount the secure API under root (the routers inside already prefix /api)
  app.use('/', apiApp);

  // Also mount under /nemesis for Cloudflare tunnel prefix stripping
  app.use('/nemesis', apiApp);

  if (!isProduction) {
    // Development mode: use Vite's middleware
    const { createServer } = await import('vite');
    const vite = await createServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });

    app.use(vite.middlewares);
    console.log('[Worker] Vite development server attached.');
  } else {
    // Production mode: serve static files natively via Express
    const distPath = path.join(__dirname, 'dist');
    if (!fs.existsSync(distPath)) {
      console.warn('[Worker] WARNING: dist directory not found! Run `npm run build` for production.');
    } else {
      app.use(express.static(distPath, {
        maxAge: '1d',
        immutable: true,
        lastModified: true,
      }));
      // Serve static files under /nemesis prefix for Cloudflare tunnel
      app.use('/nemesis', express.static(distPath, {
        maxAge: '1d',
        immutable: true,
        lastModified: true,
      }));
      // Serve SPA under /nemesis prefix
      app.get('/nemesis', (req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
      app.get('/nemesis/', (req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
      app.get(/(.*)/, (req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
      console.log('[Worker] Static production files served from /dist');
    }
  }

  const server = app.listen(PORT, () => {
    console.log(`[Worker] Orchestrator listening on http://127.0.0.1:${PORT}`);
    console.log(`[Worker] Environment: ${isProduction ? 'Production' : 'Development'}`);
    console.log(`[Worker] SQLite Runtime Path: ${resolveRuntimeDbPath()}`);
  });

  // ── Forensic Engine Scheduler ───────────────────────────────────────────────
  // Jalankan mesin forensik otomatis:
  //   - 30 detik setelah server aktif (initial run)
  //   - Setiap 24 jam sekali (86400000 ms)
  const FORENSIC_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 jam

  async function runForensicCycle() {
    console.log('[Worker] [Forensic Scheduler] Memulai siklus analisis forensik otomatis...');
    try {
      const results = await runForensicEngine(db);
      const total = Object.values(results).reduce((a, b) => a + b, 0);
      console.log(`[Worker] [Forensic Scheduler] Selesai. ${total} alert diperbarui.`);
    } catch (err) {
      console.error('[Worker] [Forensic Scheduler] Error:', err.message);
    }
  }

  // Initial run setelah 5 detik (DB & index sudah siap di startup)
  const initialTimer = setTimeout(runForensicCycle, 5_000);
  // Recurring run setiap 24 jam
  const recurringTimer = setInterval(runForensicCycle, FORENSIC_INTERVAL_MS);

  function shutdown(signal) {
    clearTimeout(initialTimer);
    clearInterval(recurringTimer);
    console.log(`\n[Worker] ${signal} received, shutting down...`);
    server.close(() => {
      db.close();
      console.log('[Worker] DB closed. Exiting.');
      process.exit(0);
    });

    setTimeout(() => {
      console.error('[Worker] Force closing...');
      process.exit(1);
    }, 5000).unref();
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

startServer().catch(err => {
  console.error('[Worker] Fatal error starting server:', err);
  process.exit(1);
});
