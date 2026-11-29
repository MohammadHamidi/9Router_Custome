// Provisioning API: consumers, audit log and ownership columns on apiKeys.
//
// Idempotent on purpose. On a fresh database migration 001 already created every table from
// TABLES, so these columns exist; on an existing database they are added here. Re-running after a
// partial failure must not die on "duplicate column".
import { TABLES, buildCreateTableSql } from "../schema.js";

const APIKEY_COLUMNS = ["externalId", "label", "createdBy", "revokedAt", "revokeReason"];

export default {
  version: 2,
  name: "provisioning",
  up(db) {
    for (const name of ["consumers", "provisioningAudit"]) {
      db.exec(buildCreateTableSql(name, TABLES[name]));
      for (const idx of TABLES[name].indexes || []) db.exec(idx);
    }

    const have = new Set(db.all(`PRAGMA table_info(apiKeys)`).map((r) => r.name));
    for (const col of APIKEY_COLUMNS) {
      if (!have.has(col)) db.exec(`ALTER TABLE apiKeys ADD COLUMN ${col} ${TABLES.apiKeys.columns[col]}`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_ak_external ON apiKeys(externalId)`);
  },
};
