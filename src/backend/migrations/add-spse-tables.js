/**
 * Migration: Add SPSE Omni-Receptor tables to existing Nemesis database.
 * Run once: node src/backend/migrations/add-spse-tables.js
 */
import { openDatabase } from '../db.js';

const db = openDatabase();

console.log('Running migration: add-spse-tables...');

db.exec(`
  CREATE TABLE IF NOT EXISTS spse_directory (
    region_key TEXT PRIMARY KEY,
    spse_url TEXT NOT NULL,
    agency_name TEXT,
    is_active INTEGER NOT NULL DEFAULT 1,
    last_verified TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS spse_executions (
    id TEXT PRIMARY KEY,
    sirup_id INTEGER,
    region_key TEXT,
    execution_type TEXT NOT NULL,
    package_name TEXT,
    nilai_pagu REAL,
    nilai_hps REAL,
    nilai_kontrak REAL,
    pemenang_nama TEXT,
    pemenang_npwp TEXT,
    status_eksekusi TEXT,
    tahun_anggaran INTEGER,
    satker_name TEXT,
    blacklist_hit INTEGER NOT NULL DEFAULT 0,
    last_synced TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS inaproc_blacklist (
    npwp TEXT PRIMARY KEY,
    company_name TEXT NOT NULL,
    sk_number TEXT,
    violation_rule TEXT,
    violation_description TEXT,
    start_date TEXT,
    end_date TEXT,
    lpse_name TEXT,
    satker_name TEXT,
    last_synced TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS katalog_price_index (
    product_id TEXT PRIMARY KEY,
    product_name TEXT NOT NULL,
    category TEXT,
    tkdn_value REAL,
    provider_name TEXT,
    provider_npwp TEXT,
    listed_price REAL,
    avg_national_price REAL,
    price_deviation_pct REAL,
    last_scraped TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_spse_ex_region ON spse_executions(region_key);
  CREATE INDEX IF NOT EXISTS idx_spse_ex_sirup ON spse_executions(sirup_id);
  CREATE INDEX IF NOT EXISTS idx_spse_ex_npwp ON spse_executions(pemenang_npwp);
  CREATE INDEX IF NOT EXISTS idx_blacklist_npwp ON inaproc_blacklist(npwp);
`);

db.close();
console.log('Migration complete. SPSE tables created successfully.');
