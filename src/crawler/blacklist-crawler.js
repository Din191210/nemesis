/**
 * Nemesis Omni-Receptor: Blacklist Crawler v3.0
 *
 * PERUBAHAN v3.0:
 * - Endpoint REST API /api/blacklist sudah tidak tersedia (HTTP 404).
 * - Menggunakan pendekatan HTML scraping + ekstraksi payload Next.js RSC
 *   (self.__next_f.push) yang disematkan langsung ke dalam HTML halaman.
 * - Paginasi melalui query string: https://daftar-hitam.inaproc.id/?p=N
 * - Struktur data JSON tersarang: blacklistData.blacklists.blacklists[]
 *
 * Usage: node src/crawler/blacklist-crawler.js [--limit <pages>]
 */
import https from 'node:https';
import { openDatabase } from '../backend/db.js';

const BLACKLIST_HOST      = 'daftar-hitam.inaproc.id';
const RATE_LIMIT_DELAY_MS = 800;
const DEFAULT_MAX_PAGES   = 600;

// Cookie sesi Cloudflare disimpan di sini setelah preflight request
let sessionCookies = '';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms + Math.random() * 400));
}

/**
 * Melakukan HTTP GET ke daftar-hitam.inaproc.id dan mengembalikan body HTML.
 */
function httpGet(path) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: BLACKLIST_HOST,
      path,
      method: 'GET',
      headers: {
        'User-Agent'     : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept'         : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8',
        'Cookie'         : sessionCookies,
      },
      timeout: 25000,
    };

    let body = '';
    const req = https.request(options, (res) => {
      const rawCookies = res.headers['set-cookie'] || [];
      if (rawCookies.length > 0) {
        sessionCookies = rawCookies.map((c) => c.split(';')[0]).join('; ');
      }
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve(body));
    });

    req.on('error', reject);
    req.setTimeout(25000, () => { req.destroy(); reject(new Error('Request timeout')); });
    req.end();
  });
}

/**
 * Mengekstrak payload data blacklist dari HTML Next.js RSC.
 *
 * Next.js App Router menyematkan data server dalam tag:
 *   <script>self.__next_f.push([1,"...string..."])</script>
 *
 * Di dalam string tersebut, JSON tersimpan dalam format double-JSON-encoded
 * sehingga tanda kutip menggunakan \" (satu lapis JS escape).
 * Kita perlu mengganti semua \" dalam decoded string menjadi " agar
 * regex pattern dapat menemukan kunci JSON seperti "blacklists".
 *
 * Struktur JSON yang dicari:
 *   "blacklists": { "blacklists": [...items...], "pagination": {...} }
 */
function extractBlacklistData(html) {
  // Kumpulkan semua potongan RSC dari script tags
  const pushPattern = /self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g;
  let match;
  const chunks = [];

  while ((match = pushPattern.exec(html)) !== null) {
    chunks.push(match[1]);
  }

  if (chunks.length === 0) return null;

  const combined = chunks.join('');

  // Unescape: regex match[1] dalam Node.js sudah mendapat satu lapisan JS decode
  // sehingga \\\" dalam HTML source menjadi \" di sini.
  // Ganti \" → " dan \\\\ → \\ untuk mendapatkan JSON yang parseable.
  const decoded = combined.replace(/\\"/g, '"').replace(/\\\\/g, '\\');

  // Ekstrak dengan regex — Pattern berdasarkan struktur aktual dari server:
  // "blacklists":{"blacklists":[{...}],"pagination":{"pageNumber":N,...}}
  const matchData = decoded.match(
    /"blacklists"\s*:\s*\{"blacklists"\s*:\s*(\[[\s\S]*?\])\s*,\s*"pagination"\s*:\s*(\{[^}]+\})/
  );

  if (!matchData) return null;

  try {
    return {
      items      : JSON.parse(matchData[1]),
      pagination : JSON.parse(matchData[2]),
    };
  } catch {
    return null;
  }
}

/**
 * Mengambil satu halaman dari daftar-hitam.inaproc.id/?p=N
 */
async function fetchBlacklistPage(pageNumber) {
  try {
    const html = await httpGet(`/?p=${pageNumber}`);
    return extractBlacklistData(html);
  } catch (err) {
    console.warn(`  [Halaman ${pageNumber}] Gagal: ${err.message}`);
    return null;
  }
}

/**
 * Normalisasi satu entri dari RSC payload ke format kolom tabel inaproc_blacklist.
 * Struktur entri:
 *   { id, skNumber, startDate, expiredDate, status,
 *     tender: { id, name, packageId, pagu, hps, budgetYear, category },
 *     provider: { id, name, npwp, address },
 *     document: { id, name },
 *     correspondence: { lpse: { id, name }, kldi: { name, id }, satker: { id, name } },
 *     violation: { id, name, description, month, year } }
 */
function normalizeEntry(entry) {
  return {
    npwp                 : String(entry?.provider?.npwp || '').trim().slice(0, 50),
    company_name         : String(entry?.provider?.name || 'Unknown').trim().slice(0, 300),
    sk_number            : String(entry?.skNumber || '').trim().slice(0, 100),
    violation_rule       : String(entry?.violation?.name || '').trim().slice(0, 300),
    violation_description: String(entry?.violation?.description || '').trim().slice(0, 600),
    start_date           : String(entry?.startDate || '').substring(0, 10),
    end_date             : String(entry?.expiredDate || '').substring(0, 10),
    lpse_name            : String(entry?.correspondence?.lpse?.name || '').trim().slice(0, 200),
    satker_name          : String(entry?.correspondence?.satker?.name || '').trim().slice(0, 200),
    last_synced          : new Date().toISOString(),
  };
}

async function runBlacklistCrawler() {
  const limitArg  = process.argv.indexOf('--limit');
  const maxPages  = limitArg !== -1 ? parseInt(process.argv[limitArg + 1], 10) : DEFAULT_MAX_PAGES;

  const db = openDatabase();

  const upsertBlacklist = db.prepare(`
    INSERT OR REPLACE INTO inaproc_blacklist
      (npwp, company_name, sk_number, violation_rule, violation_description,
       start_date, end_date, lpse_name, satker_name, last_synced)
    VALUES
      (@npwp, @company_name, @sk_number, @violation_rule, @violation_description,
       @start_date, @end_date, @lpse_name, @satker_name, @last_synced)
  `);

  const insertBatch = db.transaction((entries) => {
    let inserted = 0;
    for (const entry of entries) {
      if (!entry.npwp) continue;
      upsertBlacklist.run(entry);
      inserted++;
    }
    return inserted;
  });

  console.log('[Nemesis Blacklist Crawler v3.0] Starting...');
  console.log(`  Maks halaman: ${maxPages}`);

  console.log('  [Halaman 1] Fetching...');
  const page1 = await fetchBlacklistPage(1);

  if (!page1 || !Array.isArray(page1.items)) {
    console.error('  [ERROR] Gagal mengekstrak data dari halaman 1.');
    console.error('  Kemungkinan struktur HTML dari server berubah.');
    db.close();
    process.exit(1);
  }

  const totalPages  = Math.min(page1.pagination?.totalPage || 1, maxPages);
  const totalData   = page1.pagination?.totalData || 0;
  console.log(`  Total data di server: ${totalData}`);
  console.log(`  Halaman: ${page1.pagination?.totalPage || '?'} (akan diproses: ${totalPages})`);

  const firstBatch    = page1.items.map(normalizeEntry);
  const firstInserted = insertBatch(firstBatch);
  let totalInserted   = firstInserted;
  console.log(`  [Halaman 1] ${firstInserted} entitas tersimpan`);

  for (let page = 2; page <= totalPages; page++) {
    await sleep(RATE_LIMIT_DELAY_MS);
    process.stdout.write(`  [Halaman ${page}/${totalPages}] Fetching...`);

    const result = await fetchBlacklistPage(page);

    if (!result || !Array.isArray(result.items) || result.items.length === 0) {
      process.stdout.write(` kosong atau gagal\n`);
      continue;
    }

    const normalized = result.items.map(normalizeEntry);
    const batchCount = insertBatch(normalized);
    totalInserted += batchCount;
    process.stdout.write(` ${batchCount} tersimpan\n`);
  }

  // Update blacklist_hit flag
  console.log('\n  Memperbarui flag blacklist_hit pada spse_executions...');
  const updateResult = db.prepare(`
    UPDATE spse_executions
    SET blacklist_hit = 1
    WHERE pemenang_npwp IN (
      SELECT npwp FROM inaproc_blacklist WHERE end_date >= date('now')
    )
  `).run();
  console.log(`  ${updateResult.changes} baris ditandai blacklist_hit=1`);

  db.close();
  console.log(`\n[Nemesis Blacklist Crawler v3.0] Selesai. Total: ${totalInserted} entitas blacklist.`);
}

runBlacklistCrawler().catch((err) => {
  console.error('[Nemesis Blacklist Crawler v3.0] Fatal error:', err);
  process.exit(1);
});
