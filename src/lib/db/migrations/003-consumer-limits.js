// Per-consumer queue limits on consumers, and an index for the per-consumer usage report.
//
// Idempotent like 002: on a fresh database migration 001 already created these from TABLES, and a
// re-run after a partial failure must not die on "duplicate column".
import { TABLES } from "../schema.js";

const CONSUMER_COLUMNS = ["maxConcurrentRequests", "maxQueuedRequests"];

export default {
  version: 3,
  name: "consumer-limits",
  up(db) {
    // A table that does not exist yet is created later, complete, by the TABLES auto-sync.
    const have = new Set(db.all(`PRAGMA table_info(consumers)`).map((r) => r.name));
    if (have.size) {
      for (const col of CONSUMER_COLUMNS) {
        if (!have.has(col)) db.exec(`ALTER TABLE consumers ADD COLUMN ${col} ${TABLES.consumers.columns[col]}`);
      }
    }
    if (db.all(`PRAGMA table_info(usageHistory)`).length) {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_uh_apikey ON usageHistory(apiKey)`);
    }
  },
};
