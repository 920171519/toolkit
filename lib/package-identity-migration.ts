import type { DatabaseSync } from "node:sqlite";

const migration = "canonical-package-identity";
const legacyCode = /^[0-9]{4,5}[A-Za-z]{3}$/;

function hasSwappedIdentity({ name, code }: { name: string; code: string }) {
  return legacyCode.test(name) && !legacyCode.test(code);
}

export function getLegacyPackageCode(name: string, code: string) {
  return hasSwappedIdentity({ name, code }) ? name : code;
}

export function hasPackageIdentityMigration(database: DatabaseSync) {
  const ledger = database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'");
  return Boolean(ledger.get() && database.prepare("SELECT 1 FROM schema_migrations WHERE name = ?").get(migration));
}

// The application calls this after schema creation, inside its startup transaction.
export function migratePackageIdentity(database: DatabaseSync) {
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE name = ?").get(migration)) return;

  // Apply the old display rule once. Afterward, both fields are authoritative.
  const packages = database.prepare("SELECT id, name, code FROM packages ORDER BY id").all() as
    Array<{ id: number; name: string; code: string }>;
  const swaps = packages.filter(hasSwappedIdentity);
  const storedCode = database.prepare("SELECT id FROM packages WHERE code = ? AND id != ?");
  const plannedCodes = new Map<string, number>();
  for (const { id, name } of swaps) {
    const key = name.toUpperCase(); // Legacy identifiers use only ASCII characters.
    const otherId = plannedCodes.get(key) ?? storedCode.get(name, id)?.id;
    if (otherId !== undefined) {
      throw new Error(`软件包编码迁移冲突：软件包 ID ${id} 与 ${otherId} 使用相同编码 ${name}。请核对这两条记录后重试。`);
    }
    plannedCodes.set(key, id);
  }

  const swapIdentity = database.prepare("UPDATE packages SET name = ?, code = ? WHERE id = ?");
  for (const { id, name, code } of swaps) swapIdentity.run(code, name, id);
  database.prepare("INSERT INTO schema_migrations (name) VALUES (?)").run(migration);
}
