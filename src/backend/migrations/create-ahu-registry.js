import database from 'better-sqlite3';
import { resolveRuntimeDbPath } from '../db.js';

async function run() {
  const dbPath = resolveRuntimeDbPath();
  console.log('[Migration] Connecting to SQLite:', dbPath);
  const db = new database(dbPath);

  // 1. Create table if not exists
  db.prepare(`
    CREATE TABLE IF NOT EXISTS ahu_company_registry (
      npwp TEXT PRIMARY KEY,
      company_name TEXT NOT NULL,
      director_name TEXT NOT NULL,
      shareholders TEXT NOT NULL, -- JSON string
      address TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  console.log('[Migration] Table ahu_company_registry created.');

  // 2. Populate mock shareholder data for kartel linkage
  const registryData = [
    {
      npwp: '01.234.567.8-523.000',
      company_name: 'PT Anomali Konstruksi Nusantara',
      director_name: 'Budi Santoso',
      shareholders: JSON.stringify(['Budi Santoso', 'Siti Aminah']),
      address: 'Jl. Pemuda No. 12, Meulaboh, Aceh Barat'
    },
    {
      npwp: '03.777.888.9-523.000',
      company_name: 'CV Mega Informatika',
      director_name: 'Hendra Wijaya',
      shareholders: JSON.stringify(['Hendra Wijaya', 'Siti Aminah']), // Siti Aminah is a shared owner!
      address: 'Jl. Merdeka No. 45, Meulaboh, Aceh Barat'
    },
    {
      npwp: '02.444.666.8-523.000',
      company_name: 'PT Jaya Mandiri Barat',
      director_name: 'Anton Wijaya',
      shareholders: JSON.stringify(['Anton Wijaya', 'Lilis Setiawati']),
      address: 'Jl. Gajah Mada No. 89, Meulaboh, Aceh Barat'
    },
    {
      npwp: '05.111.222.3-523.000',
      company_name: 'CV Multi Cemerlang',
      director_name: 'Budi Santoso', // Budi Santoso is also director/owner of PT Anomali!
      shareholders: JSON.stringify(['Budi Santoso', 'Lilis Setiawati']),
      address: 'Jl. Teuku Umar No. 104, Meulaboh, Aceh Barat'
    }
  ];

  const stmt = db.prepare(`
    INSERT OR REPLACE INTO ahu_company_registry (
      npwp, company_name, director_name, shareholders, address
    ) VALUES (
      @npwp, @company_name, @director_name, @shareholders, @address
    )
  `);

  const trans = db.transaction((rows) => {
    for (const row of rows) stmt.run(row);
  });

  trans(registryData);
  console.log('[Migration] Populated 4 registry records successfully.');
  db.close();
}

run().catch((err) => {
  console.error('[Migration] Failed:', err);
  process.exit(1);
});
