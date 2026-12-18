/**
 * Nemesis Forensic Engine Service
 *
 * Mesin analisis forensik otomatis yang menjalankan 5 algoritma deteksi fraud
 * terhadap data paket pengadaan (SiRUP) dan data pelaksanaan tender (SPSE).
 *
 * Algoritma yang diimplementasikan:
 *   1. blacklist_hit        — Pemenang tender terdaftar di daftar hitam aktif
 *   2. split_purchasing     — Pemecahan paket untuk menghindari lelang wajib
 *   3. markup_harga         — Nilai kontrak melebihi pagu anggaran secara signifikan
 *   4. monopoli_vendor      — Satu vendor mendominasi tender di suatu wilayah
 *   5. hps_melebihi_pagu    — HPS pengadaan melebihi pagu yang ditetapkan (anomali perencanaan)
 *
 * Dijalankan oleh: node src/backend/services/forensic-engine.service.js
 * Atau dijadwalkan via cron melalui worker.js
 */
import { openDatabase } from '../db.js';
import { createHash } from 'node:crypto';

// ── Threshold & Konfigurasi ─────────────────────────────────────────────────
const SPLIT_PURCHASING_MIN_WINS   = 5;      // Minimum win count untuk deteksi pemecahan paket
const MONOPOLI_MIN_WIN_RATIO      = 0.60;   // 60%+ dari total tender di wilayah = monopoli
const MONOPOLI_MIN_TENDER_COUNT   = 5;      // Minimum total tender agar monopoli dievaluasi
const MARKUP_MIN_RATIO            = 1.05;   // Kontrak > 105% pagu = anomali markup
const HPS_EXCEED_PAGU_BUFFER      = 1.02;   // HPS > 102% pagu = anomali perencanaan

// ── Helper: Pembuatan ID Deterministik ──────────────────────────────────────
function makeAlertId(alertType, ...parts) {
  const hash = createHash('sha256')
    .update(parts.map(String).join('|'))
    .digest('hex')
    .slice(0, 16);
  return `${alertType}_${hash}`;
}

// ── Helper: Format Rupiah Ringkas ────────────────────────────────────────────
function formatRp(value) {
  const v = Number(value) || 0;
  if (v >= 1_000_000_000_000) return `Rp ${(v / 1_000_000_000_000).toFixed(2)} Triliun`;
  if (v >= 1_000_000_000)     return `Rp ${(v / 1_000_000_000).toFixed(2)} Miliar`;
  if (v >= 1_000_000)         return `Rp ${(v / 1_000_000).toFixed(1)} Juta`;
  return `Rp ${Math.round(v).toLocaleString('id-ID')}`;
}

// ── Algoritma 1: Deteksi Blacklist Hit ──────────────────────────────────────
/**
 * Mendeteksi pemenang tender yang NPWP-nya terdaftar dalam daftar hitam aktif
 * (end_date >= hari ini). Setiap pasangan (vendor_npwp, region_key) jadi satu alert.
 */
function detectBlacklistHits(db) {
  const today = new Date().toISOString().substring(0, 10);

  const rows = db.prepare(`
    SELECT
      e.pemenang_npwp   AS npwp,
      e.pemenang_nama   AS vendor_name,
      e.region_key,
      COUNT(e.id)       AS tender_count,
      SUM(e.nilai_kontrak) AS total_kontrak,
      b.company_name,
      b.violation_rule,
      b.violation_description,
      b.start_date,
      b.end_date,
      b.sk_number
    FROM spse_executions e
    INNER JOIN inaproc_blacklist b ON e.pemenang_npwp = b.npwp
    WHERE b.end_date >= ?
      AND e.pemenang_npwp IS NOT NULL
    GROUP BY e.pemenang_npwp, e.region_key
    ORDER BY total_kontrak DESC
  `).all(today);

  return rows.map((row) => ({
    id          : makeAlertId('blacklist_hit', row.npwp, row.region_key),
    alert_type  : 'blacklist_hit',
    severity    : 'CRITICAL',
    region_key  : row.region_key,
    package_id  : null,
    execution_id: null,
    entity_name : row.vendor_name || row.company_name,
    entity_npwp : row.npwp,
    title       : `🚨 Vendor Blacklist Aktif Memenangkan Tender: ${row.vendor_name || row.company_name}`,
    description : `Vendor dengan NPWP ${row.npwp} terdaftar dalam daftar hitam aktif LKPP ` +
                  `(SK: ${row.sk_number}, berlaku s/d ${row.end_date}) namun memenangkan ` +
                  `${row.tender_count} tender di wilayah ${row.region_key}. ` +
                  `Pelanggaran: ${row.violation_rule}. ${row.violation_description}`,
    evidence    : JSON.stringify({
      npwp: row.npwp, vendor_name: row.vendor_name,
      sk_number: row.sk_number, blacklist_until: row.end_date,
      tender_count: row.tender_count, total_kontrak: row.total_kontrak,
      violation_rule: row.violation_rule,
    }),
    nilai_potensi : row.total_kontrak,
    package_count : row.tender_count,
    is_active     : 1,
  }));
}

// ── Algoritma 2: Deteksi Pemecahan Paket (Split Purchasing) ─────────────────
/**
 * Mendeteksi vendor yang memenangkan terlalu banyak paket swakelola kecil
 * di satu wilayah — indikasi pemecahan kontrak untuk menghindari batas lelang.
 * Menggunakan execution_type 'swakelola' yang sesuai dengan data aktual di database.
 */
function detectSplitPurchasing(db) {
  const rows = db.prepare(`
    SELECT
      pemenang_npwp   AS npwp,
      pemenang_nama   AS vendor_name,
      region_key,
      COUNT(*)        AS win_count,
      SUM(nilai_kontrak) AS total_nilai,
      AVG(nilai_kontrak) AS avg_nilai,
      MAX(nilai_kontrak) AS max_nilai
    FROM spse_executions
    WHERE LOWER(execution_type) IN ('nontender', 'swakelola')
      AND pemenang_npwp IS NOT NULL
      AND nilai_kontrak > 0
    GROUP BY pemenang_npwp, region_key
    HAVING win_count >= ?
    ORDER BY win_count DESC
    LIMIT 500
  `).all(SPLIT_PURCHASING_MIN_WINS);

  return rows.map((row) => ({
    id          : makeAlertId('split_purchasing', row.npwp, row.region_key),
    alert_type  : 'split_purchasing',
    severity    : row.win_count >= 15 ? 'HIGH' : 'MEDIUM',
    region_key  : row.region_key,
    package_id  : null,
    execution_id: null,
    entity_name : row.vendor_name,
    entity_npwp : row.npwp,
    title       : `⚠️ Indikasi Pemecahan Paket: ${row.vendor_name} (${row.win_count} paket)`,
    description : `Vendor "${row.vendor_name}" (NPWP: ${row.npwp}) memenangkan ${row.win_count} paket ` +
                  `swakelola/nontender di wilayah ${row.region_key} dengan total nilai ${formatRp(row.total_nilai)}. ` +
                  `Nilai rata-rata per paket: ${formatRp(row.avg_nilai)}. ` +
                  `Indikasi pemecahan paket untuk menghindari kewajiban lelang terbuka.`,
    evidence    : JSON.stringify({
      npwp: row.npwp, vendor_name: row.vendor_name,
      win_count: row.win_count, total_nilai: row.total_nilai,
      avg_nilai: row.avg_nilai, max_nilai: row.max_nilai,
    }),
    nilai_potensi : row.total_nilai,
    package_count : row.win_count,
    is_active     : 1,
  }));
}

// ── Algoritma 3: Deteksi Markup Harga (Kontrak > Pagu) ──────────────────────
/**
 * Mendeteksi paket pengadaan dimana nilai kontrak realisasi melebihi
 * nilai pagu yang telah ditetapkan dalam perencanaan anggaran.
 * Ini merupakan pelanggaran administratif yang seharusnya tidak terjadi.
 */
function detectMarkupHarga(db) {
  const rows = db.prepare(`
    SELECT
      e.id            AS exec_id,
      e.package_name,
      e.region_key,
      e.pemenang_nama AS vendor_name,
      e.pemenang_npwp AS npwp,
      e.nilai_pagu,
      e.nilai_kontrak,
      ROUND((e.nilai_kontrak / e.nilai_pagu - 1.0) * 100, 2) AS markup_pct,
      e.nilai_kontrak - e.nilai_pagu AS selisih
    FROM spse_executions e
    WHERE e.nilai_pagu > 0
      AND e.nilai_kontrak > 0
      AND e.nilai_kontrak > e.nilai_pagu * ?
    ORDER BY selisih DESC
    LIMIT 500
  `).all(MARKUP_MIN_RATIO);

  return rows.map((row) => ({
    id          : makeAlertId('markup_harga', row.exec_id),
    alert_type  : 'markup_harga',
    severity    : row.markup_pct >= 15 ? 'HIGH' : 'MEDIUM',
    region_key  : row.region_key,
    package_id  : null,
    execution_id: row.exec_id,
    entity_name : row.vendor_name,
    entity_npwp : row.npwp,
    title       : `💸 Kontrak Melebihi Pagu ${row.markup_pct}%: ${row.package_name}`,
    description : `Paket "${row.package_name}" di wilayah ${row.region_key} memiliki nilai kontrak ` +
                  `${formatRp(row.nilai_kontrak)} yang melebihi pagu anggaran ${formatRp(row.nilai_pagu)} ` +
                  `sebesar ${formatRp(row.selisih)} (${row.markup_pct}%). ` +
                  `Pemenang: ${row.vendor_name} (NPWP: ${row.npwp}).`,
    evidence    : JSON.stringify({
      exec_id: row.exec_id, package_name: row.package_name,
      nilai_pagu: row.nilai_pagu, nilai_kontrak: row.nilai_kontrak,
      selisih: row.selisih, markup_pct: row.markup_pct,
    }),
    nilai_potensi : row.selisih,
    package_count : 1,
    is_active     : 1,
  }));
}

// ── Algoritma 4: Deteksi Monopoli Vendor ────────────────────────────────────
/**
 * Mendeteksi vendor yang memenangkan porsi yang sangat besar dari total
 * tender di satu wilayah — indikasi kartel, persaingan tidak sehat, atau
 * penunjukan langsung berulang.
 */
function detectMonopoliVendor(db) {
  const rows = db.prepare(`
    WITH region_totals AS (
      SELECT region_key, COUNT(*) AS total
      FROM spse_executions
      WHERE pemenang_npwp IS NOT NULL
      GROUP BY region_key
    )
    SELECT
      e.pemenang_npwp   AS npwp,
      e.pemenang_nama   AS vendor_name,
      e.region_key,
      COUNT(e.id)       AS vendor_wins,
      SUM(e.nilai_kontrak) AS total_nilai,
      rt.total AS total_tenders_in_region,
      ROUND(CAST(COUNT(e.id) AS REAL) / rt.total * 100, 2) AS dominance_pct
    FROM spse_executions e
    INNER JOIN region_totals rt ON rt.region_key = e.region_key
    WHERE e.pemenang_npwp IS NOT NULL
    GROUP BY e.pemenang_npwp, e.region_key
    HAVING
      rt.total >= ?
      AND dominance_pct >= ?
    ORDER BY dominance_pct DESC
    LIMIT 200
  `).all(MONOPOLI_MIN_TENDER_COUNT, MONOPOLI_MIN_WIN_RATIO * 100);

  return rows.map((row) => ({
    id          : makeAlertId('monopoli_vendor', row.npwp, row.region_key),
    alert_type  : 'monopoli_vendor',
    severity    : row.dominance_pct >= 80 ? 'HIGH' : 'MEDIUM',
    region_key  : row.region_key,
    package_id  : null,
    execution_id: null,
    entity_name : row.vendor_name,
    entity_npwp : row.npwp,
    title       : `🔍 Dominasi Vendor ${row.dominance_pct}%: ${row.vendor_name}`,
    description : `Vendor "${row.vendor_name}" (NPWP: ${row.npwp}) memenangkan ${row.vendor_wins} ` +
                  `dari ${row.total_tenders_in_region} tender (${row.dominance_pct}%) di wilayah ` +
                  `${row.region_key} dengan total nilai ${formatRp(row.total_nilai)}. ` +
                  `Indikasi monopoli atau persaingan tidak sehat.`,
    evidence    : JSON.stringify({
      npwp: row.npwp, vendor_name: row.vendor_name,
      vendor_wins: row.vendor_wins, total_tenders: row.total_tenders_in_region,
      dominance_pct: row.dominance_pct, total_nilai: row.total_nilai,
    }),
    nilai_potensi : row.total_nilai,
    package_count : row.vendor_wins,
    is_active     : 1,
  }));
}

// ── Algoritma 5: Deteksi HPS Melebihi Pagu ──────────────────────────────────
/**
 * Mendeteksi paket pengadaan dimana Harga Perkiraan Sendiri (HPS) telah
 * ditetapkan melebihi pagu anggaran yang tersedia. Ini merupakan anomali
 * dalam perencanaan yang dapat mengakibatkan mark-up sistematis.
 */
function detectHpsMelebihiPagu(db) {
  const rows = db.prepare(`
    SELECT
      e.id            AS exec_id,
      e.package_name,
      e.region_key,
      e.pemenang_nama AS vendor_name,
      e.pemenang_npwp AS npwp,
      e.nilai_pagu,
      e.nilai_hps,
      ROUND((e.nilai_hps / e.nilai_pagu - 1.0) * 100, 2) AS hps_exceed_pct,
      e.nilai_hps - e.nilai_pagu AS selisih
    FROM spse_executions e
    WHERE e.nilai_pagu > 0
      AND e.nilai_hps > 0
      AND e.nilai_hps > e.nilai_pagu * ?
    ORDER BY selisih DESC
    LIMIT 300
  `).all(HPS_EXCEED_PAGU_BUFFER);

  return rows.map((row) => ({
    id          : makeAlertId('hps_melebihi_pagu', row.exec_id),
    alert_type  : 'hps_melebihi_pagu',
    severity    : row.hps_exceed_pct >= 20 ? 'HIGH' : 'LOW',
    region_key  : row.region_key,
    package_id  : null,
    execution_id: row.exec_id,
    entity_name : row.vendor_name,
    entity_npwp : row.npwp,
    title       : `📋 HPS Melebihi Pagu ${row.hps_exceed_pct}%: ${row.package_name}`,
    description : `Pada paket "${row.package_name}" di wilayah ${row.region_key}, HPS ditetapkan ` +
                  `${formatRp(row.nilai_hps)} melebihi pagu anggaran ${formatRp(row.nilai_pagu)} ` +
                  `sebesar ${formatRp(row.selisih)} (${row.hps_exceed_pct}%). ` +
                  `Indikasi ketidakwajaran dalam perencanaan anggaran.`,
    evidence    : JSON.stringify({
      exec_id: row.exec_id, package_name: row.package_name,
      nilai_pagu: row.nilai_pagu, nilai_hps: row.nilai_hps,
      selisih: row.selisih, hps_exceed_pct: row.hps_exceed_pct,
    }),
    nilai_potensi : row.selisih,
    package_count : 1,
    is_active     : 1,
  }));
}

// ── Algoritma 6: Deteksi Afiliasi / Kartel (AHU) ──────────────────────────────
function detectCartelAfiliasi(db) {
  const rows = db.prepare(`
    SELECT a1.npwp AS npwp1, a1.company_name AS name1,
           a2.npwp AS npwp2, a2.company_name AS name2,
           a1.director_name AS dir1, a2.director_name AS dir2,
           a1.shareholders AS sh1, a2.shareholders AS sh2,
           e.region_key, COUNT(e.id) AS count
    FROM spse_executions e
    INNER JOIN ahu_company_registry a1 ON e.pemenang_npwp = a1.npwp
    INNER JOIN ahu_company_registry a2 ON a1.npwp < a2.npwp
      AND (a1.director_name = a2.director_name OR a1.shareholders = a2.shareholders)
    WHERE e.region_key IS NOT NULL
    GROUP BY e.region_key, a1.npwp, a2.npwp
    HAVING count >= 1
    ORDER BY count DESC
    LIMIT 500
  `).all();

  const alerts = [];
  for (const row of rows) {
    let shList1 = [];
    let shList2 = [];
    try { shList1 = JSON.parse(row.sh1); } catch (e) { console.warn('[Forensic] Gagal parse shareholders sh1:', e.message); }
    try { shList2 = JSON.parse(row.sh2); } catch (e) { console.warn('[Forensic] Gagal parse shareholders sh2:', e.message); }
    
    // Check overlapping shareholders
    const overlap = shList1.filter(s => shList2.includes(s));
    const sameDirector = row.dir1 === row.dir2;

    if (overlap.length > 0 || sameDirector) {
      const reason = sameDirector 
        ? `memiliki Direktur yang sama (${row.dir1})` 
        : `memiliki Pemegang Saham pengendali yang sama (${overlap.join(', ')})`;

      alerts.push({
        id: makeAlertId('cartel_afiliasi', row.npwp1, row.npwp2, row.region_key),
        alert_type: 'cartel_afiliasi',
        severity: 'HIGH',
        region_key: row.region_key,
        package_id: null,
        execution_id: null,
        entity_name: `${row.name1} & ${row.name2}`,
        entity_npwp: `${row.npwp1} / ${row.npwp2}`,
        title: `👥 Indikasi Kartel / Kolusi Tender: ${row.name1} & ${row.name2}`,
        description: `Dua vendor ini terdeteksi ${reason} berdasarkan data registrasi korporasi (AHU), namun keduanya aktif memenangkan proyek pengadaan di wilayah ${row.region_key}. Hal ini mengindikasikan praktek persaingan usaha tidak sehat / pinjam bendera.`,
        evidence: JSON.stringify({
          vendor_1: row.name1, npwp_1: row.npwp1, director_1: row.dir1, shareholders_1: shList1,
          vendor_2: row.name2, npwp_2: row.npwp2, director_2: row.dir2, shareholders_2: shList2,
          common_links: sameDirector ? { director: row.dir1 } : { shareholders: overlap },
          region: row.region_key
        }),
        nilai_potensi: null,
        package_count: row.count,
        is_active: 1
      });
    }
  }
  return alerts;
}

// ── Algoritma 7: Deteksi Adverse Media (Berita Negatif) ──────────────────────
function detectAdverseMediaAlerts(db) {
  const rows = db.prepare(`
    SELECT h.npwp, h.company_name, h.hit_count, h.news_json, e.region_key, COUNT(e.id) AS package_count, SUM(e.nilai_kontrak) AS total_val
    FROM adverse_media_hits h
    INNER JOIN spse_executions e ON h.npwp = e.pemenang_npwp
    GROUP BY h.npwp, e.region_key
    ORDER BY total_val DESC
    LIMIT 500
  `).all();

  return rows.map((row) => {
    let news = [];
    try { news = JSON.parse(row.news_json); } catch (e) { console.warn('[Forensic] Gagal parse news_json:', e.message); }
    const topNewsTitle = news[0]?.title || '';
    const topNewsLink = news[0]?.link || '';
    return {
      id: makeAlertId('adverse_media', row.npwp, row.region_key),
      alert_type: 'adverse_media',
      severity: 'HIGH',
      region_key: row.region_key,
      package_id: null,
      execution_id: null,
      entity_name: row.company_name,
      entity_npwp: row.npwp,
      title: `📰 Temuan Adverse Media Korupsi: ${row.company_name}`,
      description: `Vendor ini terdeteksi memiliki ${row.hit_count} berita terkait kasus hukum/korupsi di media massa. Proyek terbaru: "${topNewsTitle}" (${topNewsLink}). Evaluasi mendalam atas kelayakan teknis vendor direkomendasikan.`,
      evidence: JSON.stringify({
        vendor: row.company_name,
        npwp: row.npwp,
        hit_count: row.hit_count,
        top_articles: news.slice(0, 3)
      }),
      nilai_potensi: row.total_val,
      package_count: row.package_count,
      is_active: 1
    };
  });
}

// ── Runner Utama ─────────────────────────────────────────────────────────────
export async function runForensicEngine(db) {
  const start = Date.now();
  console.log('[Forensic Engine] Memulai analisis forensik otomatis...');

  const upsertAlert = db.prepare(`
    INSERT OR REPLACE INTO forensic_alerts
      (id, alert_type, severity, region_key, package_id, execution_id,
       entity_name, entity_npwp, title, description, evidence,
       nilai_potensi, package_count, is_active, updated_at)
    VALUES
      (@id, @alert_type, @severity, @region_key, @package_id, @execution_id,
       @entity_name, @entity_npwp, @title, @description, @evidence,
       @nilai_potensi, @package_count, @is_active, CURRENT_TIMESTAMP)
  `);

  const insertBatch = db.transaction((alerts) => {
    for (const alert of alerts) {
      upsertAlert.run(alert);
    }
    return alerts.length;
  });

  const results = {};

  // Jalankan semua algoritma
  const algorithms = [
    { key: 'blacklist_hit',     name: 'Blacklist Hit',        fn: detectBlacklistHits     },
    { key: 'split_purchasing',  name: 'Pemecahan Paket',      fn: detectSplitPurchasing   },
    { key: 'markup_harga',      name: 'Markup Harga',         fn: detectMarkupHarga       },
    { key: 'monopoli_vendor',   name: 'Monopoli Vendor',      fn: detectMonopoliVendor    },
    { key: 'hps_melebihi_pagu', name: 'HPS Melebihi Pagu',   fn: detectHpsMelebihiPagu   },
    { key: 'cartel_afiliasi',   name: 'Kolusi Kartel AHU',    fn: detectCartelAfiliasi    },
    { key: 'adverse_media',     name: 'Adverse Media News',   fn: detectAdverseMediaAlerts },
  ];

  for (const algo of algorithms) {
    try {
      process.stdout.write(`  [${algo.name}] Menganalisis...`);
      const alerts = algo.fn(db);
      const count  = insertBatch(alerts);
      results[algo.key] = count;
      process.stdout.write(` ${count} alert ditemukan\n`);
    } catch (err) {
      console.error(`  [${algo.name}] Error: ${err.message}`);
      results[algo.key] = 0;
    }
  }

  // Refresh search & materialized indexes
  refreshSearchIndexes(db);

  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  const total   = Object.values(results).reduce((a, b) => a + b, 0);
  console.log(`[Forensic Engine] Selesai dalam ${elapsed}s. Total ${total} alert disimpan ke forensic_alerts.`);

  return results;
}

// ── Refresh FTS5 + Materialized Tables ───────────────────────────────────────
export function refreshSearchIndexes(db) {
  const t0 = performance.now();

  // 1. Rebuild FTS5 full-text search index
  try {
    const hasFts = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='packages_fts'").get();
    if (hasFts) {
      db.exec("INSERT INTO packages_fts(packages_fts) VALUES('rebuild')");
      console.log('[FTS5] Index rebuilt');
    }
  } catch (err) {
    console.warn('[FTS5] Rebuild failed:', err.message);
  }

  // 2. Rebuild owner_type_metrics
  try {
    const hasOTM = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_type_metrics'").get();
    if (hasOTM) {
      db.exec('DELETE FROM owner_type_metrics');
      db.exec(`
        INSERT INTO owner_type_metrics
        SELECT
          owner_type, COUNT(*), COALESCE(SUM(is_priority), 0),
          COALESCE(ROUND(SUM(potential_waste), 2), 0),
          COALESCE(SUM(COALESCE(budget, 0)), 0),
          COALESCE(SUM(CASE WHEN severity = 'med' THEN 1 ELSE 0 END), 0),
          COALESCE(SUM(CASE WHEN severity = 'high' THEN 1 ELSE 0 END), 0),
          COALESCE(SUM(CASE WHEN severity = 'absurd' THEN 1 ELSE 0 END), 0)
        FROM packages GROUP BY owner_type
      `);
      console.log('[owner_type_metrics] Rebuilt');
    }
  } catch (err) {
    console.warn('[owner_type_metrics] Rebuild failed:', err.message);
  }

  const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
  console.log(`[Search Indexes] Refreshed in ${elapsed}s`);
}

// ── Entry Point bila dijalankan langsung ─────────────────────────────────────
// Deteksi apakah file ini dijalankan langsung (bukan diimport)
const isMain = process.argv[1]?.endsWith('forensic-engine.service.js');
if (isMain) {
  const db = openDatabase();
  runForensicEngine(db)
    .then((results) => {
      console.log('Hasil per kategori:', results);
      db.close();
    })
    .catch((err) => {
      console.error('[Forensic Engine] Fatal:', err);
      db.close();
      process.exit(1);
    });
}
