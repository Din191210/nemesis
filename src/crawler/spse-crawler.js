/**
 * Nemesis Omni-Receptor: SPSE Execution Crawler v3.0
 * 
 * PERUBAHAN KRITIS v3.0 (berdasarkan reverse engineering nyata):
 * - URL endpoint yang BENAR: https://spse.inaproc.id/[kode]/dt/[kanal]?tahun=2026
 *   (BUKAN /eproc4/dt/[kanal] — itu 404)
 * - authenticityToken WAJIB disertakan (diambil dari HTML halaman lelang)
 * - SPSE_SESSION cookie WAJIB (ambil dari GET homepage dulu)
 * - Tahun anggaran bisa diparameterkan (?tahun=2025, ?tahun=2026)
 *
 * Usage:
 *   node src/crawler/spse-crawler.js                        (semua, tahun berjalan)
 *   node src/crawler/spse-crawler.js --region cilacap       (per wilayah)
 *   node src/crawler/spse-crawler.js --region cilacap --type nontender
 *   node src/crawler/spse-crawler.js --region cilacap --tahun 2025
 */
import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../backend/db.js';

const __dirname   = path.dirname(fileURLToPath(import.meta.url));
const DIR_PATH    = path.resolve(__dirname, '../backend/data/spse-directory.json');

const EXECUTION_TYPES    = ['lelang', 'nontender', 'pencatatan', 'swakelola', 'darurat'];
const BATCH_SIZE         = 100;
const DELAY_MS           = 900;
const MAX_RETRIES        = 3;

// Cookie & token store per domain
const domainSession = new Map(); // hostname -> { cookie, token }

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms + Math.random() * 400));
}

/**
 * HTTP/HTTPS request helper — mengembalikan { status, body, headers }
 */
function rawRequest(urlStr, method = 'GET', postData = null, extraHeaders = {}) {
  return new Promise((resolve) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;
    const buf = postData ? Buffer.from(postData) : null;
    const session = domainSession.get(u.hostname) || {};

    const headers = {
      'User-Agent'     : UA,
      'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
      ...(session.cookie ? { 'Cookie': session.cookie } : {}),
      ...extraHeaders,
      ...(buf ? {
        'Content-Type'   : 'application/x-www-form-urlencoded; charset=UTF-8',
        'Content-Length' : buf.length,
        'X-Requested-With': 'XMLHttpRequest',
        'Referer'        : `${u.protocol}//${u.hostname}/`,
      } : { 'Accept': 'text/html,application/xhtml+xml,*/*' }),
    };

    let body = '';
    const req = lib.request({ hostname: u.hostname, path: u.pathname + u.search, method, headers, timeout: 25000 }, (res) => {
      const cookies = (res.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
      if (cookies) {
        const existing = domainSession.get(u.hostname) || {};
        domainSession.set(u.hostname, { ...existing, cookie: cookies });
      }
      res.on('data', d => body += d);
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on('error', e => resolve({ status: 0, body: e.message, headers: {} }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 408, body: 'timeout', headers: {} }); });
    if (buf) req.write(buf);
    req.end();
  });
}

/**
 * LANGKAH 1: Ambil SPSE_SESSION cookie + authenticityToken dari halaman HTML
 */
async function acquireSessionAndToken(spseUrl, execType) {
  // GET homepage dulu untuk cookie awal
  await rawRequest(`${spseUrl}/`);
  await sleep(400);

  // GET halaman listing untuk ambil authenticityToken
  const pageUrl = `${spseUrl}/${execType}`;
  const res = await rawRequest(pageUrl);

  if (res.status !== 200) {
    console.warn(`    [!] Gagal GET ${pageUrl} — status ${res.status}`);
    return null;
  }

  // Cari authenticityToken di script inline
  const tokenMatch = res.body.match(/authenticityToken\s*=\s*['"]([a-f0-9]{40,})['"]/)
                  || res.body.match(/authenticity_token['"]\s*content=['"]([a-f0-9]{40,})['"]/);
  const token = tokenMatch ? tokenMatch[1] : null;

  if (token) {
    const existing = domainSession.get(new URL(spseUrl).hostname) || {};
    domainSession.set(new URL(spseUrl).hostname, { ...existing, token });
  }

  return token;
}

/**
 * POST ke endpoint DataTables yang benar: /[kode]/dt/[kanal]?tahun=YYYY
 */
async function fetchDataTablePage(spseUrl, execType, start, tahun, attempt = 0) {
  const u = new URL(spseUrl);
  const session = domainSession.get(u.hostname) || {};
  const token = session.token || '';

  const endpointPath = `${u.pathname}/dt/${execType}?tahun=${tahun}`;
  const fullUrl = `${u.protocol}//${u.hostname}${endpointPath}`;

  const postData = new URLSearchParams({
    draw                    : '1',
    'columns[0][data]'      : '0',
    'columns[0][name]'      : '',
    'columns[0][searchable]': 'true',
    'columns[0][orderable]' : 'false',
    'order[0][column]'      : '0',
    'order[0][dir]'         : 'desc',
    start                   : String(start),
    length                  : String(BATCH_SIZE),
    'search[value]'         : '',
    'search[regex]'         : 'false',
    ...(token ? { authenticityToken: token } : {}),
  }).toString();

  const res = await rawRequest(fullUrl, 'POST', postData);

  if (res.status === 429 || res.status === 503) {
    if (attempt < MAX_RETRIES) {
      const delay = 5000 * (attempt + 1);
      console.warn(`    [Retry ${attempt+1}] Status ${res.status}, tunggu ${delay/1000}s...`);
      await sleep(delay);
      return fetchDataTablePage(spseUrl, execType, start, tahun, attempt + 1);
    }
    return null;
  }

  if (res.status !== 200) return null;

  try {
    return JSON.parse(res.body);
  } catch {
    return null;
  }
}

function normalizeRow(row, regionKey, executionType) {
  // SPSE mengirim data sebagai array numerik: [kodeRUP, namaPaket, pagu, ...]
  // Tapi kadang juga objek. Handle keduanya.
  if (Array.isArray(row)) {
    return {
      id              : `${regionKey}_${executionType}_${row[0] || Math.random().toString(36).slice(2)}`,
      sirup_id        : parseInt(String(row[0]), 10) || null,
      region_key      : regionKey,
      execution_type  : executionType,
      package_name    : String(row[1] || '').trim().slice(0, 500),
      nilai_pagu      : parseFloat(String(row[2]).replace(/[^0-9.]/g, '')) || null,
      nilai_hps       : null,
      nilai_kontrak   : null,
      pemenang_nama   : String(row[4] || '').trim().slice(0, 300) || null,
      pemenang_npwp   : null,
      status_eksekusi : String(row[5] || '').trim() || null,
      tahun_anggaran  : new Date().getFullYear(),
      satker_name     : String(row[3] || '').trim().slice(0, 300) || null,
      blacklist_hit   : 0,
      last_synced     : new Date().toISOString(),
    };
  }
  // Format objek
  const rupId = row.kodeRUP || row.id || row.idPaket || null;
  return {
    id              : `${regionKey}_${executionType}_${rupId || Math.random().toString(36).slice(2)}`,
    sirup_id        : rupId ? parseInt(String(rupId), 10) || null : null,
    region_key      : regionKey,
    execution_type  : executionType,
    package_name    : String(row.namaPaket || row.nama || '').trim().slice(0, 500),
    nilai_pagu      : parseFloat(row.pagu || row.nilaiPagu || 0) || null,
    nilai_hps       : parseFloat(row.hps || row.nilaiHps || 0) || null,
    nilai_kontrak   : parseFloat(row.nilaiKontrak || row.nilaiSpdp || 0) || null,
    pemenang_nama   : String(row.namaPemenang || row.namaPenyedia || '').trim().slice(0, 300) || null,
    pemenang_npwp   : String(row.npwpPemenang || row.npwp || '').trim().replace(/\s/g, '') || null,
    status_eksekusi : String(row.statusPaket || row.status || '').trim() || null,
    tahun_anggaran  : parseInt(row.tahunAnggaran || row.ta || new Date().getFullYear(), 10) || null,
    satker_name     : String(row.namaSatker || row.satker || '').trim().slice(0, 300) || null,
    blacklist_hit   : 0,
    last_synced     : new Date().toISOString(),
  };
}

async function crawlRegionType(db, regionKey, spseUrl, execType, tahun) {
  const upsert = db.prepare(`
    INSERT OR REPLACE INTO spse_executions
      (id, sirup_id, region_key, execution_type, package_name, nilai_pagu, nilai_hps,
       nilai_kontrak, pemenang_nama, pemenang_npwp, status_eksekusi, tahun_anggaran,
       satker_name, blacklist_hit, last_synced)
    VALUES
      (@id, @sirup_id, @region_key, @execution_type, @package_name, @nilai_pagu, @nilai_hps,
       @nilai_kontrak, @pemenang_nama, @pemenang_npwp, @status_eksekusi, @tahun_anggaran,
       @satker_name, @blacklist_hit, @last_synced)
  `);
  const batchInsert = db.transaction(rows => { for (const r of rows) upsert.run(r); });

  // Acquire session + token untuk kanal ini
  await acquireSessionAndToken(spseUrl, execType);
  await sleep(500);

  let total = 0, start = 0;

  while (true) {
    const result = await fetchDataTablePage(spseUrl, execType, start, tahun);

    if (!result) break;

    const raw = result.data || [];
    if (!Array.isArray(raw) || raw.length === 0) break;

    const normalized = raw.map(row => normalizeRow(row, regionKey, execType));
    batchInsert(normalized);
    total += normalized.length;

    // Cross-check blacklist
    db.prepare(`
      UPDATE spse_executions SET blacklist_hit = 1
      WHERE pemenang_npwp IN (SELECT npwp FROM inaproc_blacklist)
        AND region_key = ? AND execution_type = ?
    `).run(regionKey, execType);

    const recordsTotal = result.recordsTotal || result.recordsFiltered || 0;
    if (start + BATCH_SIZE >= recordsTotal) break;
    start += BATCH_SIZE;
    await sleep(DELAY_MS);
  }

  return total;
}

export async function runCrawler(targetRegion, targetType, tahun, onProgress) {
  const db = openDatabase();
  const directory = JSON.parse(fs.readFileSync(DIR_PATH, 'utf-8'));

  const regions = targetRegion
    ? directory.filter(r => r.region_key === targetRegion)
    : directory.filter(r => r.is_active !== false);

  const types = targetType ? [targetType] : EXECUTION_TYPES;

  if (typeof onProgress === 'function') {
    onProgress(5, 'Menghubungkan ke server LPSE...');
  }

  // Seed direktori
  const upsertDir = db.prepare(`INSERT OR REPLACE INTO spse_directory (region_key, spse_url, agency_name, is_active) VALUES (@region_key, @spse_url, @agency_name, 1)`);
  db.transaction(() => { for (const r of directory) upsertDir.run(r); })();

  console.log(`\n[Nemesis SPSE Crawler v3.0] ${regions.length} wilayah × ${types.length} tipe × tahun ${tahun}`);
  let grandTotal = 0;

  for (const region of regions) {
    console.log(`\n▶ [${region.region_key}] ${region.agency_name}`);
    for (let i = 0; i < types.length; i++) {
      const t = types[i];
      const stepPct = Math.round(10 + (i / types.length) * 75);
      if (typeof onProgress === 'function') {
        onProgress(stepPct, `Menarik data lelang: metode ${t} (${i + 1}/${types.length})...`);
      }

      process.stdout.write(`  ${t.padEnd(15)} → `);
      try {
        const count = await crawlRegionType(db, region.region_key, region.spse_url, t, tahun);
        process.stdout.write(`${count} records\n`);
        grandTotal += count;
      } catch (err) {
        process.stdout.write(`ERROR: ${err.message}\n`);
      }
      await sleep(DELAY_MS);
    }
  }

  if (typeof onProgress === 'function') {
    onProgress(88, 'Menulis hasil ke database...');
  }

  db.close();
  console.log(`\n[SELESAI] Grand total: ${grandTotal} execution records.`);
  if (typeof onProgress === 'function') {
    onProgress(90, 'Selesai sinkronisasi lelang.');
  }
  return grandTotal;
}

// CLI
const isMain = process.argv[1]?.endsWith('spse-crawler.js');
if (isMain) {
  const args       = process.argv.slice(2);
  const regionArg  = args.includes('--region') ? args[args.indexOf('--region') + 1] : null;
  const typeArg    = args.includes('--type')   ? args[args.indexOf('--type')   + 1] : null;
  const tahunArg   = args.includes('--tahun')  ? args[args.indexOf('--tahun')  + 1] : String(new Date().getFullYear());

  runCrawler(regionArg, typeArg, tahunArg).catch(err => {
    console.error('[FATAL]', err);
    process.exit(1);
  });
}
