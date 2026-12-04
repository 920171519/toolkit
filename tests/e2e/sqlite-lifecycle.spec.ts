import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { closeDatabaseAfterError, withImmediateTransaction } from "../../lib/sqlite-lifecycle";

function runDatabaseStartup(databasePath: string, seed = false) {
  return spawnSync(process.execPath, ["--import", "tsx", "scripts/seed-db.ts"], {
    env: { ...process.env, DATABASE_PATH: databasePath, TOOLKIT_SKIP_SEED: seed ? "0" : "1" },
    encoding: "utf8",
    timeout: 15_000,
  });
}

function startTestDatabase(databasePath: string, seed = false) {
  const startup = runDatabaseStartup(databasePath, seed);
  expect(startup.error).toBeUndefined();
  expect(startup.status, startup.stderr).toBe(0);
}

test("SQLite 写事务保留返回值，开启失败时保留已有事务", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("CREATE TABLE fixture (value INTEGER);");
    const result = { recorded: true };
    expect(withImmediateTransaction(database, () => {
      database.exec("INSERT INTO fixture VALUES (1);");
      expect(() => withImmediateTransaction(database, () => database.exec("INSERT INTO fixture VALUES (2);"))).toThrow();
      return result;
    })).toBe(result);
    expect(withImmediateTransaction(database, () => database.prepare("SELECT value FROM fixture").all()))
      .toEqual([{ value: 1 }]);
  } finally {
    database.close();
  }
});

test("SQLite 自动回滚或关闭连接失败后保留原始错误", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`
      CREATE TABLE fixture (value INTEGER);
      CREATE TRIGGER fail_fixture BEFORE INSERT ON fixture WHEN NEW.value = 2
      BEGIN SELECT RAISE(ROLLBACK, 'fixture write refused'); END;
    `);
    expect(() => withImmediateTransaction(database, () => {
      database.exec("INSERT INTO fixture VALUES (1), (2);");
    })).toThrow("fixture write refused");
    expect(withImmediateTransaction(database, () => database.prepare("SELECT value FROM fixture").all()))
      .toEqual([]);
  } finally {
    database.close();
  }

  const original = new Error("fixture failed before close");
  assert.throws(() => closeDatabaseAfterError(database, original), (error) => error === original);
});

test("旧库缺少软件经理列时首次启动补齐索引并保留项目", ({}, testInfo) => {
  const target = testInfo.outputPath("legacy-project.db");
  const legacy = new DatabaseSync(target);
  try {
    legacy.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE projects (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        code TEXT NOT NULL UNIQUE COLLATE NOCASE,
        description TEXT NOT NULL DEFAULT '',
        pm_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PAUSED','ARCHIVED')),
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      INSERT INTO projects (id, name, code, description, status, sort_order, created_at)
      VALUES (7, '旧版项目', 'LEGACY-P', '原始项目说明', 'ARCHIVED', 4, '2024-01-01');
    `);
  } finally {
    legacy.close();
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    startTestDatabase(target);

    const migrated = new DatabaseSync(target, { readOnly: true });
    try {
      expect(migrated.prepare("SELECT * FROM projects").all()).toEqual([{
        id: 7,
        name: "旧版项目",
        code: "LEGACY-P",
        description: "原始项目说明",
        pm_user_id: null,
        software_manager_id: null,
        status: "ARCHIVED",
        stage: "TR1",
        sort_order: 4,
        created_at: "2024-01-01",
      }]);
      expect(migrated.prepare("PRAGMA index_list(projects)").all()).toContainEqual(
        expect.objectContaining({ name: "idx_projects_manager", unique: 0, origin: "c", partial: 0 }),
      );
      expect(migrated.prepare("PRAGMA index_info(idx_projects_manager)").all()).toEqual([
        expect.objectContaining({ name: "software_manager_id" }),
      ]);
      expect(migrated.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      migrated.close();
    }
  }
});

test("旧库一次性归正软件包编码和名称，保留版本与批次引用", ({}, testInfo) => {
  const target = testInfo.outputPath("legacy-package-identity.db");
  startTestDatabase(target, true);
  const readPackages = (db: DatabaseSync) => db.prepare("SELECT id, name, code FROM packages ORDER BY id").all();
  const readReferences = (db: DatabaseSync) => ({
    versions: db.prepare("SELECT id, package_id FROM package_versions ORDER BY id").all(),
    batchItems: db.prepare("SELECT id, package_id, package_version_id FROM batch_items ORDER BY id").all(),
  });
  const legacy = new DatabaseSync(target);
  const packages = readPackages(legacy);
  const references = readReferences(legacy);
  try {
    expect(packages[0]).toEqual({ id: 1, name: "OTA", code: "1001OTA" });
    expect(references.versions.length).toBeGreaterThan(0);
    expect(references.batchItems.length).toBeGreaterThan(0);
    legacy.exec(`
      DROP TABLE schema_migrations;
      UPDATE packages SET name = code, code = name WHERE id = 1;
      INSERT INTO packages (id, name, code, created_at) VALUES (9, '05025VEQ', '1825加载包', '2026-01-01');
      PRAGMA user_version = 41;
    `);
  } finally {
    legacy.close();
  }

  startTestDatabase(target);
  const migrated = new DatabaseSync(target);
  try {
    expect(readPackages(migrated)).toEqual([...packages, { id: 9, name: "1825加载包", code: "05025VEQ" }]);
    expect(readReferences(migrated)).toEqual(references);
    expect(migrated.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(migrated.prepare("PRAGMA user_version").get()).toEqual({ user_version: 41 });
    migrated.exec("INSERT INTO packages (id, name, code, created_at) VALUES (10, '90210XYZ', '网关 v2', '2026-12-04')");
  } finally {
    migrated.close();
  }

  startTestDatabase(target);
  const restarted = new DatabaseSync(target, { readOnly: true });
  try {
    expect(restarted.prepare("SELECT name, code FROM packages WHERE id = 10").get()).toEqual({ name: "90210XYZ", code: "网关 v2" });
    expect(readReferences(restarted)).toEqual(references);
  } finally {
    restarted.close();
  }
});

test("旧库软件包编码迁移遇到重复时保留全部旧记录并报告冲突 ID", ({}, testInfo) => {
  for (const [name, code] of [["已归正的包", "1001ota"], ["1001ota", "另一个旧名"]]) {
    const target = testInfo.outputPath(`legacy-conflict-${code}.db`);
    startTestDatabase(target);
    const legacy = new DatabaseSync(target);
    try {
      legacy.exec("DROP TABLE schema_migrations");
      const insert = legacy.prepare("INSERT INTO packages (id, name, code, created_at) VALUES (?, ?, ?, '2026-01-01')");
      insert.run(1, "1002CFG", "其它旧名");
      insert.run(2, "1001OTA", "旧名");
      insert.run(3, name, code);
    } finally {
      legacy.close();
    }

    const startup = runDatabaseStartup(target);
    expect(startup.error).toBeUndefined();
    expect(startup.status).not.toBe(0);
    expect(startup.stderr).toMatch(/软件包编码迁移冲突：软件包 ID (2 与 3|3 与 2) 使用相同编码 1001ota/i);

    const unchanged = new DatabaseSync(target, { readOnly: true });
    try {
      expect(unchanged.prepare("SELECT id, name, code FROM packages ORDER BY id").all()).toEqual([
        { id: 1, name: "1002CFG", code: "其它旧名" },
        { id: 2, name: "1001OTA", code: "旧名" },
        { id: 3, name, code },
      ]);
      expect(unchanged.prepare("SELECT name FROM sqlite_schema WHERE name = 'schema_migrations'").get()).toBeUndefined();
    } finally {
      unchanged.close();
    }
  }
});

test("补派预览无法确认 SQLite 只读时在打开目标前退出", ({}, testInfo) => {
  const target = testInfo.outputPath("toolkit.db");
  const preloader = testInfo.outputPath("sqlite-ignores-read-only.cjs");
  writeFileSync(target, "");
  // Simulate a runtime that accepts the option without enforcing it.
  writeFileSync(preloader, `
    const sqlite = require("node:sqlite");
    const DatabaseSync = sqlite.DatabaseSync;
    sqlite.DatabaseSync = class extends DatabaseSync {
      constructor(path, options) {
        if (path !== ":memory:") throw new Error("fixture target opened");
        super(path, { ...options, readOnly: false });
      }
    };
    require("node:module").syncBuiltinESMExports();
  `);

  const preview = spawnSync(process.execPath, [
    "--require", preloader, "--import", "tsx",
    "scripts/backfill-trial-transfer-requests.ts", "--database", target,
  ], { encoding: "utf8", timeout: 15_000 });
  expect(preview.error).toBeUndefined();
  expect(preview.status).toBe(1);
  expect(preview.stdout).toBe("");
  expect(preview.stderr).toContain("无法确认 SQLite 只读模式");
  expect(preview.stderr).not.toContain("fixture target opened");
});

test("旧库启动补齐批次版本索引并保留配套快照", ({}, testInfo) => {
  const target = testInfo.outputPath("legacy-batch-history.db");
  startTestDatabase(target, true);
  const legacy = new DatabaseSync(target);
  let before: unknown[];
  try {
    legacy.exec("DROP INDEX IF EXISTS idx_batch_items_version");
    before = legacy.prepare("SELECT * FROM batch_items ORDER BY id").all();
    expect(before.length).toBeGreaterThan(0);
  } finally {
    legacy.close();
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    startTestDatabase(target);
    const migrated = new DatabaseSync(target, { readOnly: true });
    try {
      expect(migrated.prepare("PRAGMA index_info(idx_batch_items_version)").all()).toEqual([
        expect.objectContaining({ name: "package_version_id" }),
      ]);
      expect(migrated.prepare("SELECT * FROM batch_items ORDER BY id").all()).toEqual(before);
      expect(migrated.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      migrated.close();
    }
  }
});

test("旧电子流条码按原有分隔符补录并使用同一判定约束", ({}, testInfo) => {
  const target = testInfo.outputPath("legacy-barcode-review.db");
  startTestDatabase(target, true);
  const legacy = new DatabaseSync(target);
  let flow: { id: number; submittedAt: string };
  try {
    const first = legacy.prepare("SELECT id, submitted_at AS submittedAt FROM binding_flows ORDER BY id LIMIT 1").get() as typeof flow | undefined;
    assert.ok(first);
    flow = first;
    legacy.exec(`
      ALTER TABLE binding_flow_barcodes DROP COLUMN validation_result;
      ALTER TABLE binding_flow_barcodes DROP COLUMN validated_at;
      ALTER TABLE binding_flow_barcodes DROP COLUMN validated_by;
      ALTER TABLE binding_flow_barcodes DROP COLUMN failure_reason;
      ALTER TABLE binding_flow_barcodes DROP COLUMN failure_reason_at;
      ALTER TABLE binding_flow_barcodes DROP COLUMN failure_reason_by;
    `);
    legacy.prepare("DELETE FROM binding_flow_barcodes WHERE flow_id = ?").run(flow.id);
    legacy.prepare("UPDATE binding_flows SET device_barcode = ? WHERE id = ?")
      .run(" LEGACY-A,\r\n LEGACY-B；LEGACY-A;legacy-a ， ", flow.id);
  } finally {
    legacy.close();
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    startTestDatabase(target);
    const migrated = new DatabaseSync(target);
    try {
      expect(migrated.prepare(`
        SELECT barcode, validation_result, validated_at, validated_by,
               failure_reason, failure_reason_at, failure_reason_by, created_at
        FROM binding_flow_barcodes WHERE flow_id = ? ORDER BY id
      `).all(flow.id)).toEqual(["LEGACY-A", "LEGACY-B", "legacy-a"].map((barcode) => ({
        barcode,
        validation_result: "UNREVIEWED",
        validated_at: null,
        validated_by: null,
        failure_reason: null,
        failure_reason_at: null,
        failure_reason_by: null,
        created_at: flow.submittedAt,
      })));
      expect(() => migrated.prepare("UPDATE binding_flow_barcodes SET validation_result = 'OTHER' WHERE flow_id = ?")
        .run(flow.id)).toThrow(/CHECK constraint failed/);
      expect(migrated.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      migrated.close();
    }
  }
});

test("旧库只在补齐试制绑定字段时回填，重启保留已存在的办理状态", ({}, testInfo) => {
  const seedPath = testInfo.outputPath("binding-seed.db");
  startTestDatabase(seedPath, true);

  const fixtures = [
    { name: "current", hasPushedAt: true, hasBindingMode: true },
    { name: "legacy", hasPushedAt: false, hasBindingMode: false },
    { name: "missing-pushed-at", hasPushedAt: false, hasBindingMode: true },
    { name: "missing-binding-mode", hasPushedAt: true, hasBindingMode: false },
  ].map((fixture) => ({ ...fixture, path: testInfo.outputPath("binding-" + fixture.name + ".db") }));

  const seeded = new DatabaseSync(seedPath);
  let version: { versionId: number; requirementId: number; createdAt: string };
  try {
    const candidate = seeded.prepare(`
      SELECT pv.id AS versionId, br.id AS requirementId, br.created_at AS createdAt
      FROM binding_requirements br
      JOIN version_transfer_requests vtr ON vtr.id = br.request_id
      JOIN package_versions pv ON pv.id = br.package_version_id
      WHERE pv.status = 'TRIAL' AND vtr.status = 'TRIAL' AND br.status = 'PENDING'
      ORDER BY br.id LIMIT 1
    `).get() as typeof version | undefined;
    assert.ok(candidate);
    version = candidate;
    seeded.prepare("UPDATE binding_requirements SET pushed_at = NULL WHERE id = ?").run(version.requirementId);
    seeded.prepare("UPDATE package_versions SET binding_mode = 'PENDING' WHERE id = ?").run(version.versionId);
    const copy = seeded.prepare("VACUUM INTO ?");
    for (const fixture of fixtures) copy.run(fixture.path);
  } finally {
    seeded.close();
  }

  for (const fixture of fixtures) {
    const old = new DatabaseSync(fixture.path);
    try {
      if (!fixture.hasPushedAt) old.exec("ALTER TABLE binding_requirements DROP COLUMN pushed_at;");
      if (!fixture.hasBindingMode) old.exec("ALTER TABLE package_versions DROP COLUMN binding_mode;");
    } finally {
      old.close();
    }

    for (let startup = 0; startup < 2; startup += 1) {
      startTestDatabase(fixture.path);
      const migrated = new DatabaseSync(fixture.path, { readOnly: true });
      try {
        expect(migrated.prepare("SELECT pushed_at FROM binding_requirements WHERE id = ?").get(version.requirementId), fixture.name)
          .toEqual({ pushed_at: fixture.hasPushedAt ? null : version.createdAt });
        expect(migrated.prepare("SELECT binding_mode FROM package_versions WHERE id = ?").get(version.versionId), fixture.name)
          .toEqual({ binding_mode: fixture.hasBindingMode ? "PENDING" : "PUSHED" });
        expect(migrated.prepare("PRAGMA foreign_key_check").all(), fixture.name).toEqual([]);
      } finally {
        migrated.close();
      }
    }
  }
});

test("旧日志模式的写锁释放后，启动继续切换 WAL 并保留数据", async ({}, testInfo) => {
  const target = testInfo.outputPath("existing-rollback-journal.db");
  const preloader = testInfo.outputPath("observe-wal-start.cjs");
  writeFileSync(preloader, String.raw`
    const { DatabaseSync } = require("node:sqlite");
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      if (/^PRAGMA\s+journal_mode\s*=\s*WAL\b/i.test(sql)) {
        process.stdout.write("WAL configuration started\n");
      }
      return exec.call(this, sql);
    };
  `);

  const writer = new DatabaseSync(target);
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    writer.exec("CREATE TABLE existing (value TEXT); INSERT INTO existing VALUES ('keep');");
    writer.exec("BEGIN IMMEDIATE;");
    await new Promise<void>((resolve, reject) => {
      const startup = execFile(process.execPath, ["--require", preloader, "--import", "tsx", "scripts/seed-db.ts"], {
        env: { ...process.env, DATABASE_PATH: target, TOOLKIT_SKIP_SEED: "1" },
        encoding: "utf8",
        timeout: 15_000,
      }, (error, stdout, stderr) => {
        if (error) reject(new Error(stderr.trim(), { cause: error }));
        else if (!stdout.includes("WAL configuration started")) reject(new Error("Startup did not attempt WAL configuration."));
        else resolve();
      });
      let output = "";
      startup.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
        if (releaseTimer !== undefined) return;
        output += chunk;
        if (output.includes("WAL configuration started")) {
          releaseTimer = setTimeout(() => {
            try {
              // Release the temporary write reservation while the startup connection is reading.
              writer.exec("ROLLBACK;");
            } catch (error) {
              startup.kill();
              reject(error);
            }
          }, 300);
        }
      });
    });
  } finally {
    clearTimeout(releaseTimer);
    writer.close();
  }

  const initialized = new DatabaseSync(target, { readOnly: true });
  try {
    expect(initialized.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(initialized.prepare("SELECT value FROM existing").get()).toEqual({ value: "keep" });
    expect(initialized.prepare("SELECT COUNT(*) AS count FROM users").get()).toEqual({ count: 0 });
    expect(initialized.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    initialized.close();
  }
});
