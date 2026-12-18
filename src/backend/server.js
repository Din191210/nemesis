import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, DB_PATH, PORT } from './config.js';
import {
  hasApplicationSchema,
  listExistingSqliteFiles,
  openDatabase,
  resolveRuntimeDbPath,
} from './db.js';
import { isImportableDatabaseFile } from './db-transfer.js';
import { ensureOwnerMetricsCompatibility, ensureRegionMetricsCompatibility } from './seed.js';
import { createApp } from './app.js';

const runtimeDbPath = resolveRuntimeDbPath();
const runtimeDbExisted = fs.existsSync(runtimeDbPath);
const db = openDatabase();

function findLatestSqliteFile(filePaths) {
  return filePaths
    .map((filePath) => {
      try {
        return {
          filePath,
          modifiedAt: fs.statSync(filePath).mtimeMs,
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((left, right) => right.modifiedAt - left.modifiedAt)[0]?.filePath;
}

function listTransferFiles(directoryPath) {
  try {
    if (!fs.existsSync(directoryPath)) {
      return [];
    }
    return fs
      .readdirSync(directoryPath, { withFileTypes: true })
      .filter((entry) => entry.isFile() && isImportableDatabaseFile(entry.name))
      .map((entry) => path.resolve(directoryPath, entry.name));
  } catch {
    return [];
  }
}

const hasSchema = db
  .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'regions'")
  .get();

if (!hasSchema) {
  const siblingDatabases = listExistingSqliteFiles(DATA_DIR).filter(
    (filePath) => path.resolve(filePath) !== path.resolve(runtimeDbPath)
  );
  const usableSiblingDatabases = siblingDatabases.filter(hasApplicationSchema);
  const exportDir = path.join(DATA_DIR, 'exports');
  const exportCandidates = listTransferFiles(exportDir);
  const latestExport = findLatestSqliteFile(exportCandidates);

  console.error(`Audit dashboard schema was not found at ${runtimeDbPath}.`);

  if (!runtimeDbExisted && path.resolve(runtimeDbPath) === path.resolve(DB_PATH)) {
    console.error(
      `Startup created an empty SQLite file at ${runtimeDbPath} because the configured DB was missing.`
    );
  }

  if (usableSiblingDatabases.length) {
    console.error(`Found other SQLite files with the expected schema in ${DATA_DIR}:`);
    usableSiblingDatabases.forEach((filePath) => console.error(`- ${filePath}`));
    console.error(
      `Rename the desired file to ${path.basename(DB_PATH)} or set SQLITE_PATH to point to it.`
    );
  }

  if (latestExport) {
    console.error(`Database dump files inside ${exportDir} are not loaded automatically.`);
    console.error(`Import the latest export with: npm run db:import -- --in "${latestExport}"`);
  }

  console.error(
    `Run "npm run db:reset" inside backend/ if you want to rebuild the database from seed data.`
  );
  db.close();
  process.exit(1);
}

if (ensureRegionMetricsCompatibility(db)) {
  console.log('Region metrics schema was outdated. Rebuilt owner-scoped aggregates.');
}

if (ensureOwnerMetricsCompatibility(db)) {
  console.log('Owner metrics table was missing or outdated. Rebuilt national owner aggregates.');
}

db.exec(
  'CREATE INDEX IF NOT EXISTS idx_packages_owner_lookup ON packages(owner_type, owner_name);'
);
db.exec(
  'CREATE INDEX IF NOT EXISTS idx_packages_severity_priority ON packages(severity, is_priority);'
);
db.exec(
  'CREATE INDEX IF NOT EXISTS idx_packages_owner_name ON packages(owner_name);'
);
db.exec(
  'CREATE INDEX IF NOT EXISTS idx_packages_budget ON packages(budget DESC);'
);
db.exec(
  'CREATE INDEX IF NOT EXISTS idx_packages_owner_budget ON packages(owner_name, budget, is_priority);'
);
db.exec(
  'CREATE INDEX IF NOT EXISTS idx_spse_executions_status ON spse_executions(status_eksekusi);'
);
db.exec(
  'CREATE INDEX IF NOT EXISTS idx_blacklist_end_date ON inaproc_blacklist(end_date);'
);

// ── FTS5 Full-Text Search Index ────────────────────────────────────────────
const hasFts5 = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='packages_fts'").get();
if (!hasFts5) {
  console.log('Creating FTS5 full-text search index...');
  const ftsStart = performance.now();
  db.exec(`
    CREATE VIRTUAL TABLE packages_fts USING fts5(
      package_name, owner_name, satker,
      content='packages', content_rowid='rowid',
      tokenize='unicode61 remove_diacritics 2'
    )
  `);
  db.exec(`
    INSERT INTO packages_fts(rowid, package_name, owner_name, satker)
    SELECT rowid, package_name, owner_name, satker FROM packages
  `);
  console.log(`FTS5 index built in ${((performance.now() - ftsStart) / 1000).toFixed(1)}s`);
} else {
  console.log('FTS5 index already exists, rebuilding...');
  const ftsStart = performance.now();
  db.exec('DELETE FROM packages_fts');
  db.exec(`
    INSERT INTO packages_fts(rowid, package_name, owner_name, satker)
    SELECT rowid, package_name, owner_name, satker FROM packages
  `);
  console.log(`FTS5 rebuilt in ${((performance.now() - ftsStart) / 1000).toFixed(1)}s`);
}

// ── Owner Type Metrics (materialized) ──────────────────────────────────────
const hasOwnerTypeMetrics = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='owner_type_metrics'").get();
if (!hasOwnerTypeMetrics) {
  console.log('Creating owner_type_metrics materialized table...');
  db.exec(`
    CREATE TABLE owner_type_metrics (
      owner_type TEXT PRIMARY KEY,
      total_packages INTEGER NOT NULL,
      total_priority_packages INTEGER NOT NULL,
      total_potential_waste REAL NOT NULL,
      total_budget INTEGER NOT NULL,
      med_severity_packages INTEGER NOT NULL DEFAULT 0,
      high_severity_packages INTEGER NOT NULL DEFAULT 0,
      absurd_severity_packages INTEGER NOT NULL DEFAULT 0
    )
  `);
  db.exec(`
    INSERT INTO owner_type_metrics
    SELECT
      owner_type,
      COUNT(*),
      COALESCE(SUM(is_priority), 0),
      COALESCE(ROUND(SUM(potential_waste), 2), 0),
      COALESCE(SUM(COALESCE(budget, 0)), 0),
      COALESCE(SUM(CASE WHEN severity = 'med' THEN 1 ELSE 0 END), 0),
      COALESCE(SUM(CASE WHEN severity = 'high' THEN 1 ELSE 0 END), 0),
      COALESCE(SUM(CASE WHEN severity = 'absurd' THEN 1 ELSE 0 END), 0)
    FROM packages GROUP BY owner_type
  `);
  console.log('owner_type_metrics created');
}

const { app } = await createApp(db);
const server = app.listen(PORT, () => {
  console.log(`Dashboard backend listening on http://127.0.0.1:${PORT}`);
  console.log(`SQLite database: ${runtimeDbPath}`);
});

function shutdown(signal) {
  console.log(`${signal} received, shutting down...`);
  server.close(() => {
    db.close();
    process.exit(0);
  });

  setTimeout(() => {
    process.exit(1);
  }, 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
