import https from 'node:https';
import database from 'better-sqlite3';
import { resolveRuntimeDbPath } from '../backend/db.js';

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms + Math.random() * 200));
}

function fetchRss(vendorName) {
  return new Promise((resolve) => {
    // Search for vendor name + corruption-related keywords
    const query = `${vendorName} AND (korupsi OR suap OR kpk OR kasus)`;
    const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=id&gl=ID&ceid=ID:id`;

    https.get(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      }
    }, (res) => {
      let body = '';
      res.on('data', d => body += d);
      res.on('end', () => {
        if (res.statusCode !== 200) {
          resolve([]);
          return;
        }

        const items = [];
        const matches = body.matchAll(/<item>([\s\S]*?)<\/item>/g);
        for (const match of matches) {
          const itemContent = match[1];
          const rawTitle = (itemContent.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '';
          const link = (itemContent.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || '';
          const pubDate = (itemContent.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '';

          // Clean title (Google News appends publisher at the end like " - Detikcom")
          const title = rawTitle.replace(/\s+-\s+[^-\s]+$/, '').trim();

          items.push({ title, link, pubDate });
        }
        resolve(items);
      });
    }).on('error', () => {
      resolve([]);
    });
  });
}

async function run() {
  const dbPath = resolveRuntimeDbPath();
  console.log('[OSINT Crawler] Connecting to database:', dbPath);
  const db = new database(dbPath);

  try {
    // 1. Ensure table exists
    db.prepare(`
      CREATE TABLE IF NOT EXISTS adverse_media_hits (
        npwp TEXT PRIMARY KEY,
        company_name TEXT NOT NULL,
        hit_count INTEGER NOT NULL,
        news_json TEXT NOT NULL,
        last_updated TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `).run();

    // 2. Fetch all unique vendors from spse_executions
    const vendors = db.prepare(`
      SELECT DISTINCT pemenang_npwp AS npwp, pemenang_nama AS name
      FROM spse_executions
      WHERE pemenang_npwp IS NOT NULL AND pemenang_nama IS NOT NULL
    `).all();

    console.log(`[OSINT Crawler] Found ${vendors.length} vendors to check.`);

    // 3. For each vendor, fetch and parse Google News RSS
    let count = 0;
    for (const vendor of vendors) {
      console.log(`[OSINT Crawler] Checking: ${vendor.name} (${vendor.npwp})...`);
      
      // Safety delay to prevent Google rate limits
      await sleep(600);
      const news = await fetchRss(vendor.name);

      if (news.length > 0) {
        console.log(`  [+] MATCH: Found ${news.length} negative news articles!`);
        db.prepare(`
          INSERT OR REPLACE INTO adverse_media_hits (npwp, company_name, hit_count, news_json, last_updated)
          VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
        `).run(vendor.npwp, vendor.name, news.length, JSON.stringify(news));
        count++;
      } else {
        // Clear if no longer has news
        db.prepare(`DELETE FROM adverse_media_hits WHERE npwp = ?`).run(vendor.npwp);
      }
    }

    console.log(`[OSINT Crawler] Finished. ${count} vendors flagged with adverse media.`);
  } finally {
    db.close();
  }
}

run().catch(console.error);
