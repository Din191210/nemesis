import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import hpp from 'hpp';
import crypto from 'node:crypto';
import { CORS_ORIGIN, NODE_ENV } from './config.js';
import {
  getBootstrapPayload,
  getOwnerPackages,
  getRegionPackages,
  getProvincePackages,
} from './services/dashboard.service.js';
import {
  getSpseExecutions,
  getBlacklistHits,
  detectSplitPurchasing,
  getForensicSummary,
  resolveShortRegionKey,
} from './services/forensic.service.js';
import { runCrawler } from '../crawler/spse-crawler.js';
import { runForensicEngine } from './services/forensic-engine.service.js';

const activeCrawls = new Map();
const sessionTokens = new Map();
const isProduction = NODE_ENV === 'production';
const SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Periodic cleanup of expired session tokens (every 1 hour)
setInterval(() => {
  const now = Date.now();
  for (const [token, data] of sessionTokens) {
    if (now - data.createdAt > SESSION_MAX_AGE_MS) {
      sessionTokens.delete(token);
    }
  }
}, 60 * 60 * 1000).unref();

function safeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function resolveCorsOrigin() {
  if (CORS_ORIGIN === '*') {
    return '*';
  }

  return CORS_ORIGIN.split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export async function createApp(existingDb) {
  let db;
  if (existingDb) {
    db = existingDb;
  } else {
    const { openDatabase } = await import('./db.js');
    db = openDatabase();
  }
  const app = express();

  // Security Middlewares
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https://*.tile.openstreetmap.org', 'https://api.maptiler.com', 'https://*.cartocdn.com'],
        fontSrc: ["'self'"],
        connectSrc: ["'self'", 'https://*.cartocdn.com', 'https://api.maptiler.com', 'https://*.tile.openstreetmap.org'],
        workerSrc: ["'self'", 'blob:'],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  }));
  app.use(
    cors({
      origin: resolveCorsOrigin(),
      credentials: CORS_ORIGIN !== '*',
    })
  );
  app.use(express.json({ limit: '1mb' }));
  app.use(hpp());

  // Cookie parser middleware
  app.use((req, res, next) => {
    const cookieHeader = req.headers.cookie;
    const cookies = {};
    if (cookieHeader) {
      cookieHeader.split(';').forEach((cookie) => {
        const parts = cookie.split('=');
        if (parts.length >= 2) {
          const name = parts[0].trim();
          const value = parts.slice(1).join('=').trim();
          try {
            cookies[name] = decodeURIComponent(value);
          } catch {
            cookies[name] = value;
          }
        }
      });
    }
    req.cookies = cookies;
    next();
  });

  // Rate Limiting — MUST be applied BEFORE auth routes
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
  });
  app.use('/api', limiter);

  // Stricter rate limit for auth endpoints
  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Terlalu banyak percobaan login. Coba lagi dalam 15 menit.' },
  });

  // Auth routes — placed AFTER general rate limiter
  app.post('/api/auth/login', authLimiter, (req, res) => {
    try {
      const { username, password } = req.body;

      if (typeof username !== 'string' || typeof password !== 'string') {
        return res.status(400).json({ error: 'Username dan password harus berupa string.' });
      }

      const expectedUsername = process.env.ADMIN_USERNAME;
      const expectedPassword = process.env.ADMIN_PASSWORD;

      if (!expectedUsername || !expectedPassword) {
        console.error('[Auth] ADMIN_USERNAME atau ADMIN_PASSWORD belum diset di environment!');
        return res.status(500).json({ error: 'Konfigurasi autentikasi belum siap.' });
      }

      const usernameMatch = safeCompare(username, expectedUsername);
      const passwordMatch = safeCompare(password, expectedPassword);
      const clientIP = req.headers['x-forwarded-for'] || req.socket.remoteAddress;

      if (usernameMatch && passwordMatch) {
        const token = crypto.randomUUID();
        sessionTokens.set(token, { createdAt: Date.now(), ip: clientIP });
        console.log(`[Auth] Login berhasil: user="${username}" ip=${clientIP}`);

        const secureFlag = isProduction ? '; Secure' : '';
        res.setHeader(
          'Set-Cookie',
          `nemesis_auth=${token}; HttpOnly; Path=/; SameSite=Strict; Max-Age=86400${secureFlag}`
        );
        return res.json({ success: true });
      }

      console.warn(`[Auth] Login gagal: user="${username}" ip=${clientIP}`);
      return res.status(401).json({ error: 'Username atau Password salah!' });
    } catch (err) {
      console.error('[Auth] Error pada login:', err);
      return res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = req.cookies['nemesis_auth'];
    if (token) {
      sessionTokens.delete(token);
    }
    const secureFlag = isProduction ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `nemesis_auth=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${secureFlag}`
    );
    return res.json({ success: true });
  });

  // Protect all subsequent api routes under /api
  app.use('/api', (req, res, next) => {
    if (req.path === '/health') {
      return next();
    }
    const token = req.cookies['nemesis_auth'];
    if (token && sessionTokens.has(token)) {
      return next();
    }
    return res.status(401).json({ error: 'Unauthorized' });
  });

  // ── API Routes ─────────────────────────────────────────────────────────────

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.get('/api/bootstrap', (_req, res) => {
    try {
      res.json(getBootstrapPayload(db));
    } catch (err) {
      console.error('[API] Error pada bootstrap:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.get('/api/regions/:regionKey/packages', (req, res) => {
    try {
      const { regionKey } = req.params;
      if (!regionKey || !/^[a-z0-9_-]+$/i.test(regionKey)) {
        return res.status(400).json({ error: 'regionKey tidak valid' });
      }
      const payload = getRegionPackages(db, regionKey, req.query);
      if (!payload) {
        return res.status(404).json({ error: 'Region not found' });
      }
      res.json(payload);
    } catch (err) {
      console.error('[API] Error pada region packages:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.get('/api/provinces/:provinceKey/packages', (req, res) => {
    try {
      const { provinceKey } = req.params;
      if (!provinceKey || !/^[a-z0-9_-]+$/i.test(provinceKey)) {
        return res.status(400).json({ error: 'provinceKey tidak valid' });
      }
      const payload = getProvincePackages(db, provinceKey, req.query);
      if (!payload) {
        return res.status(404).json({ error: 'Province not found' });
      }
      res.json(payload);
    } catch (err) {
      console.error('[API] Error pada province packages:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.get('/api/owners/packages', (req, res) => {
    try {
      const ownerType = String(req.query.ownerType || '').trim();
      const ownerName = String(req.query.ownerName || '').trim();

      if (!ownerType || !ownerName) {
        return res.status(400).json({ error: 'ownerType and ownerName are required' });
      }

      const payload = getOwnerPackages(db, req.query);
      if (!payload) {
        return res.status(404).json({ error: 'Owner not found' });
      }
      res.json(payload);
    } catch (err) {
      console.error('[API] Error pada owner packages:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // ── Forensic API Routes ────────────────────────────────────────────────────

  app.get('/api/forensic/alerts', (req, res) => {
    try {
      const alertType  = String(req.query.alertType  || '').trim() || null;
      const severity   = String(req.query.severity   || '').trim() || null;
      const regionKey  = String(req.query.regionKey  || '').trim() || null;
      const page       = Math.max(1, (parseInt(req.query.page, 10) || 1));
      const pageSize   = Math.min(100, Math.max(1, (parseInt(req.query.pageSize, 10) || 25)));
      const offset     = (page - 1) * pageSize;

      const conditions = ['is_active = 1'];
      const params     = [];

      if (alertType) { conditions.push('alert_type = ?'); params.push(alertType); }
      if (severity)  { conditions.push('severity = ?');   params.push(severity);  }
      if (regionKey) {
        const shortKey = resolveShortRegionKey(db, regionKey) || regionKey;
        conditions.push('region_key = ?');
        params.push(shortKey);
      }

      const where = conditions.join(' AND ');

      const total = db.prepare(
        `SELECT COUNT(*) AS cnt FROM forensic_alerts WHERE ${where}`
      ).get(...params)?.cnt || 0;

      const items = db.prepare(`
        SELECT id, alert_type, severity, region_key, entity_name, entity_npwp,
               title, description, nilai_potensi, package_count, created_at, updated_at
        FROM forensic_alerts
        WHERE ${where}
        ORDER BY
          CASE severity WHEN 'CRITICAL' THEN 1 WHEN 'HIGH' THEN 2 WHEN 'MEDIUM' THEN 3 ELSE 4 END,
          nilai_potensi DESC
        LIMIT ? OFFSET ?
      `).all(...params, pageSize, offset);

      res.json({
        items,
        pagination: { page, pageSize, totalItems: total, totalPages: Math.ceil(total / pageSize) },
      });
    } catch (err) {
      console.error('[API] Error pada forensic alerts:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.get('/api/forensic/stats', (_req, res) => {
    try {
      const byType = db.prepare(`
        SELECT alert_type, severity, COUNT(*) AS count, SUM(nilai_potensi) AS total_potensi
        FROM forensic_alerts
        WHERE is_active = 1
        GROUP BY alert_type, severity
        ORDER BY count DESC
      `).all();

      const totals = db.prepare(`
        SELECT
          COUNT(*) AS total_alerts,
          SUM(nilai_potensi) AS total_potensi,
          SUM(CASE WHEN severity = 'CRITICAL' THEN 1 ELSE 0 END) AS critical_count,
          SUM(CASE WHEN severity = 'HIGH'     THEN 1 ELSE 0 END) AS high_count,
          SUM(CASE WHEN severity = 'MEDIUM'   THEN 1 ELSE 0 END) AS medium_count,
          SUM(CASE WHEN severity = 'LOW'      THEN 1 ELSE 0 END) AS low_count,
          MAX(updated_at) AS last_run
        FROM forensic_alerts
        WHERE is_active = 1
      `).get();

      res.json({ totals, byType });
    } catch (err) {
      console.error('[API] Error pada forensic stats:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.get('/api/forensic/region/:regionKey', (req, res) => {
    try {
      const { regionKey } = req.params;
      if (!regionKey || !/^[a-z0-9_-]+$/i.test(regionKey)) {
        return res.status(400).json({ error: 'regionKey tidak valid' });
      }
      const summary = getForensicSummary(db, regionKey);
      const splitPurchasing = detectSplitPurchasing(db, regionKey);
      res.json({ ...summary, splitPurchasingDetails: splitPurchasing });
    } catch (err) {
      console.error('[API] Error pada forensic region:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.get('/api/forensic/region/:regionKey/executions', (req, res) => {
    try {
      const { regionKey } = req.params;
      if (!regionKey || !/^[a-z0-9_-]+$/i.test(regionKey)) {
        return res.status(400).json({ error: 'regionKey tidak valid' });
      }
      const page          = Math.max(1, (parseInt(req.query.page, 10) || 1));
      const pageSize      = Math.min(100, Math.max(1, (parseInt(req.query.pageSize, 10) || 25)));
      const executionType = String(req.query.executionType || '').trim() || null;

      const shortKey = resolveShortRegionKey(db, regionKey);
      if (shortKey && !activeCrawls.has(shortKey)) {
        const hasData = db.prepare('SELECT 1 FROM spse_executions WHERE region_key = ? LIMIT 1').get(shortKey);
        if (!hasData) {
          activeCrawls.set(shortKey, { progress: 0, status: 'Menghubungkan ke server LPSE...' });
          console.log(`[JIT Crawling] Triggering background SPSE crawl for: ${shortKey}`);
          runCrawler(shortKey, null, 2026, (progress, status) => {
            activeCrawls.set(shortKey, { progress, status });
          })
            .then(async () => {
              console.log(`[JIT Crawling] Crawl complete for ${shortKey}. Running forensic analysis...`);
              activeCrawls.set(shortKey, { progress: 92, status: 'Menjalankan audit forensik...' });
              await runForensicEngine(db);
              console.log(`[JIT Crawling] Forensic analysis complete for ${shortKey}.`);
            })
            .catch((err) => {
              console.error(`[JIT Crawling] Error crawling ${shortKey}:`, err);
            })
            .finally(() => {
              activeCrawls.delete(shortKey);
            });
        }
      }

      const payload = getSpseExecutions(db, regionKey, { executionType, page, pageSize });
      const active = shortKey ? activeCrawls.get(shortKey) : null;
      payload.crawlingInProgress = !!active;
      payload.crawlingProgress = active ? active.progress : 100;
      payload.crawlingStatus = active ? active.status : 'Selesai';
      res.json(payload);
    } catch (err) {
      console.error('[API] Error pada forensic executions:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.get('/api/forensic/blacklist', (req, res) => {
    try {
      const page     = Math.max(1, (parseInt(req.query.page, 10) || 1));
      const pageSize = Math.min(100, Math.max(1, (parseInt(req.query.pageSize, 10) || 25)));
      const payload  = getBlacklistHits(db, { page, pageSize });
      res.json(payload);
    } catch (err) {
      console.error('[API] Error pada forensic blacklist:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // ── Export API Routes ──────────────────────────────────────────────────────

  app.get('/api/export/region/:regionKey/csv', (req, res) => {
    try {
      const { regionKey } = req.params;
      if (!regionKey || !/^[a-z0-9_-]+$/i.test(regionKey)) {
        return res.status(400).json({ error: 'regionKey tidak valid' });
      }
      const payload = getRegionPackages(db, regionKey, { page: 1, pageSize: 10000, search: '', severity: '', priorityOnly: false });
      if (!payload) return res.status(404).json({ error: 'Region not found' });

      const rows = payload.rows || [];
      const headers = ['Nama Paket', 'Satker', 'Pagu (Rp)', 'Potensi Pemborosan', 'Severity', 'Priority', 'Owner'];
      const csvRows = rows.map(r => [
        `"${(r.packageName || '').replace(/"/g, '""')}"`,
        `"${(r.satker || '').replace(/"/g, '""')}"`,
        r.budget || 0,
        r.potentialWaste || 0,
        r.severity || '',
        r.isPriority ? 'Ya' : 'Tidak',
        `"${(r.ownerName || '').replace(/"/g, '""')}"`,
      ].join(','));

      const csv = [headers.join(','), ...csvRows].join('\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="nemesis-${regionKey}-export.csv"`);
      res.send('\uFEFF' + csv);
    } catch (err) {
      console.error('[API] Error export CSV:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.get('/api/export/forensic/csv', (req, res) => {
    try {
      const alertType = String(req.query.alertType || '').trim() || null;
      const severity = String(req.query.severity || '').trim() || null;

      const conditions = ['is_active = 1'];
      const params = [];
      if (alertType) { conditions.push('alert_type = ?'); params.push(alertType); }
      if (severity) { conditions.push('severity = ?'); params.push(severity); }

      const items = db.prepare(`
        SELECT alert_type, severity, region_key, entity_name, entity_npwp,
               title, description, nilai_potensi, package_count, created_at
        FROM forensic_alerts
        WHERE ${conditions.join(' AND ')}
        ORDER BY CASE severity WHEN 'CRITICAL' THEN 1 WHEN 'HIGH' THEN 2 WHEN 'MEDIUM' THEN 3 ELSE 4 END,
                 nilai_potensi DESC
      `).all(...params);

      const headers = ['Tipe Alert', 'Severity', 'Wilayah', 'Nama Entitas', 'NPWP', 'Judul', 'Potensi (Rp)', 'Jumlah Paket', 'Tanggal'];
      const csvRows = items.map(r => [
        r.alert_type,
        r.severity,
        r.region_key,
        `"${(r.entity_name || '').replace(/"/g, '""')}"`,
        r.entity_npwp || '',
        `"${(r.title || '').replace(/"/g, '""')}"`,
        r.nilai_potensi || 0,
        r.package_count || 0,
        r.created_at || '',
      ].join(','));

      const csv = [headers.join(','), ...csvRows].join('\n');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="nemesis-forensic-alerts.csv"');
      res.send('\uFEFF' + csv);
    } catch (err) {
      console.error('[API] Error export forensic CSV:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // ── SiRUP Sync Status ─────────────────────────────────────────────────────

  app.get('/api/sync/status', (_req, res) => {
    try {
      const lastSync = db.prepare(
        "SELECT MAX(last_synced) AS last_sync FROM spse_executions"
      ).get();
      const totalRecords = db.prepare(
        'SELECT COUNT(*) AS total FROM spse_executions'
      ).get();
      const activeCrawlKeys = Array.from(activeCrawls.entries()).map(([key, val]) => ({
        regionKey: key, ...val,
      }));

      res.json({
        lastSync: lastSync?.last_sync || null,
        totalRecords: totalRecords?.total || 0,
        activeCrawls: activeCrawlKeys,
      });
    } catch (err) {
      console.error('[API] Error sync status:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  app.post('/api/sync/trigger', (req, res) => {
    try {
      const regionKey = String(req.body?.regionKey || '').trim() || null;
      if (regionKey && !/^[a-z0-9_-]+$/i.test(regionKey)) {
        return res.status(400).json({ error: 'regionKey tidak valid' });
      }

      const targetRegion = regionKey || null;
      if (targetRegion && activeCrawls.has(targetRegion)) {
        return res.json({ message: 'Crawl sudah berjalan untuk wilayah ini', inProgress: true });
      }

      const crawlKey = targetRegion || '__national__';
      activeCrawls.set(crawlKey, { progress: 0, status: 'Memulai sinkronisasi...' });

      runCrawler(targetRegion, null, 2026, (progress, status) => {
        activeCrawls.set(crawlKey, { progress, status });
      })
        .then(async () => {
          console.log('[Sync] Crawl selesai. Menjalankan forensic engine...');
          activeCrawls.set(crawlKey, { progress: 92, status: 'Analisis forensik...' });
          await runForensicEngine(db);
        })
        .catch((err) => {
          console.error('[Sync] Error:', err);
        })
        .finally(() => {
          activeCrawls.delete(crawlKey);
        });

      res.json({ message: 'Sinkronisasi dimulai', inProgress: true, regionKey: targetRegion });
    } catch (err) {
      console.error('[API] Error trigger sync:', err);
      res.status(500).json({ error: 'Internal server error' });
    }
  });

  // Global error boundary
  app.use((err, _req, res, _next) => {
    console.error('[API] Unhandled error:', err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return { app, db };
}
