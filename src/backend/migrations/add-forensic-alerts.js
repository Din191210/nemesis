/**
 * Migration: Add forensic_alerts table to Nemesis database.
 * Tabel ini menampung semua hasil deteksi anomali dari mesin forensik otomatis.
 *
 * Run: node src/backend/migrations/add-forensic-alerts.js
 */
import { openDatabase } from '../db.js';

const db = openDatabase();

console.log('Running migration: add-forensic-alerts...');

db.exec(`
  CREATE TABLE IF NOT EXISTS forensic_alerts (
    id              TEXT PRIMARY KEY,
    alert_type      TEXT NOT NULL,
    severity        TEXT NOT NULL DEFAULT 'MEDIUM',
    region_key      TEXT,
    package_id      TEXT,
    execution_id    TEXT,
    entity_name     TEXT,
    entity_npwp     TEXT,
    title           TEXT NOT NULL,
    description     TEXT,
    evidence        TEXT,
    nilai_potensi   REAL,
    package_count   INTEGER DEFAULT 0,
    is_active       INTEGER NOT NULL DEFAULT 1,
    created_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at      TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  );

  CREATE INDEX IF NOT EXISTS idx_fa_region_key   ON forensic_alerts(region_key);
  CREATE INDEX IF NOT EXISTS idx_fa_alert_type   ON forensic_alerts(alert_type);
  CREATE INDEX IF NOT EXISTS idx_fa_package_id   ON forensic_alerts(package_id);
  CREATE INDEX IF NOT EXISTS idx_fa_severity     ON forensic_alerts(severity);
  CREATE INDEX IF NOT EXISTS idx_fa_is_active    ON forensic_alerts(is_active);
  CREATE INDEX IF NOT EXISTS idx_fa_entity_npwp  ON forensic_alerts(entity_npwp);
`);

db.close();
console.log('Migration add-forensic-alerts complete.');
