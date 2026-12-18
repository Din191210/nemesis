/**
 * Nemesis Omni-Receptor: Forensic Cross-Engine Service
 * Joins SPSE, Blacklist, and Packages data to surface anomalies.
 */

/**
 * Get SPSE directory entry for a given region key.
 * Returns { spse_url, agency_name } or null.
 */
export function getSpseDirectoryEntry(db, regionKey) {
  const flattened = (regionKey || '').replace(/-/g, '').toLowerCase();
  return (
    db
      .prepare("SELECT region_key, spse_url, agency_name, is_active FROM spse_directory WHERE ? LIKE '%' || REPLACE(region_key, '-', '') || '%'")
      .get(flattened) || null
  );
}

export function resolveShortRegionKey(db, regionKey) {
  if (!regionKey) return null;
  if (!regionKey.startsWith('region-')) return regionKey;
  const entry = getSpseDirectoryEntry(db, regionKey);
  return entry ? entry.region_key : null;
}

/**
 * Get all SPSE executions for a region, joined with blacklist flags.
 */
export function getSpseExecutions(db, regionKey, { executionType = null, page = 1, pageSize = 25 } = {}) {
  const shortKey = resolveShortRegionKey(db, regionKey) || regionKey;
  const offset = (page - 1) * pageSize;
  const conditions = ['e.region_key = ?'];
  const params = [shortKey];

  if (executionType) {
    conditions.push('e.execution_type = ?');
    params.push(executionType);
  }

  const where = conditions.join(' AND ');

  const total = db
    .prepare(`SELECT COUNT(*) AS cnt FROM spse_executions e WHERE ${where}`)
    .get(...params)?.cnt || 0;

  const items = db
    .prepare(`
      SELECT
        e.id,
        e.sirup_id,
        e.execution_type,
        e.package_name,
        e.nilai_pagu,
        e.nilai_hps,
        e.nilai_kontrak,
        e.pemenang_nama,
        e.pemenang_npwp,
        e.status_eksekusi,
        e.tahun_anggaran,
        e.satker_name,
        e.blacklist_hit,
        e.last_synced,
        b.company_name   AS blacklist_company,
        b.violation_rule AS blacklist_violation,
        b.end_date       AS blacklist_until
      FROM spse_executions e
      LEFT JOIN inaproc_blacklist b ON e.pemenang_npwp = b.npwp
      WHERE ${where}
      ORDER BY e.blacklist_hit DESC, e.nilai_pagu DESC
      LIMIT ? OFFSET ?
    `)
    .all(...params, pageSize, offset);

  return {
    items,
    pagination: {
      page,
      pageSize,
      totalItems: total,
      totalPages: Math.ceil(total / pageSize),
    },
  };
}

/**
 * Get all active blacklist entries (for a given NPWP list or all).
 */
export function getBlacklistHits(db, { page = 1, pageSize = 25 } = {}) {
  const offset = (page - 1) * pageSize;
  const today = new Date().toISOString().substring(0, 10);

  const total =
    db.prepare(`SELECT COUNT(*) AS cnt FROM inaproc_blacklist WHERE end_date >= ?`).get(today)?.cnt || 0;

  const items = db
    .prepare(`
      SELECT b.npwp, b.company_name, b.sk_number, b.violation_rule,
             b.violation_description, b.start_date, b.end_date,
             b.lpse_name, b.satker_name, COUNT(e.id) AS matched_tenders
      FROM inaproc_blacklist b
      LEFT JOIN spse_executions e ON b.npwp = e.pemenang_npwp
      WHERE b.end_date >= ?
      GROUP BY b.npwp
      ORDER BY matched_tenders DESC, b.start_date DESC
      LIMIT ? OFFSET ?
    `)
    .all(today, pageSize, offset);

  return {
    items,
    pagination: {
      page,
      pageSize,
      totalItems: total,
      totalPages: Math.ceil(total / pageSize),
    },
  };
}

/**
 * Detect split-purchasing anomaly per region.
 * Groups non-tender wins by NPWP — flags if single vendor wins >5 packages.
 */
export function detectSplitPurchasing(db, regionKey) {
  const shortKey = resolveShortRegionKey(db, regionKey) || regionKey;
  return db
    .prepare(`
      SELECT
        pemenang_npwp,
        pemenang_nama,
        COUNT(*) AS win_count,
        SUM(nilai_kontrak) AS total_value
      FROM spse_executions
      WHERE region_key = ?
        AND execution_type = 'nontender'
        AND pemenang_npwp IS NOT NULL
      GROUP BY pemenang_npwp
      HAVING win_count > 5
      ORDER BY win_count DESC
      LIMIT 50
    `)
    .all(shortKey);
}

/**
 * Get forensic summary stats for a region.
 */
export function getForensicSummary(db, regionKey) {
  const shortKey = resolveShortRegionKey(db, regionKey) || regionKey;
  const blacklistHits = db
    .prepare(`SELECT COUNT(*) AS cnt FROM spse_executions WHERE region_key = ? AND blacklist_hit = 1`)
    .get(shortKey)?.cnt || 0;

  const splitPurchasing = db
    .prepare(`
      SELECT COUNT(*) AS cnt FROM (
        SELECT pemenang_npwp, COUNT(*) AS c
        FROM spse_executions
        WHERE region_key = ? AND execution_type = 'nontender' AND pemenang_npwp IS NOT NULL
        GROUP BY pemenang_npwp HAVING c > 5
      )
    `)
    .get(shortKey)?.cnt || 0;

  const byType = db
    .prepare(`
      SELECT execution_type, COUNT(*) AS count, SUM(nilai_pagu) AS total_pagu
      FROM spse_executions WHERE region_key = ?
      GROUP BY execution_type
    `)
    .all(shortKey);

  const spseEntry = getSpseDirectoryEntry(db, regionKey);

  return {
    regionKey,
    spseUrl: spseEntry?.spse_url || null,
    blacklistHits,
    splitPurchasingFlags: splitPurchasing,
    byType,
  };
}
