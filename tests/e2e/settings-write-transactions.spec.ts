import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { expect, test, type TestInfo } from "@playwright/test";
import ts from "typescript";
import type { SessionUser } from "../../lib/types";
import { verifyPassword } from "../../lib/password";

function loadCommands(connection: DatabaseSync) {
  // Each command module needs its own application DB cache for the two real SQLite connections.
  const modules = new Map<string, { exports: unknown }>();
  function load(filename: string): unknown {
    const existing = modules.get(filename);
    if (existing) return existing.exports;
    const entry = { exports: {} };
    modules.set(filename, entry);
    const { outputText } = ts.transpileModule(readFileSync(filename, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const nativeRequire = createRequire(filename);
    const require = (specifier: string): unknown => {
      if (specifier === "server-only") return {};
      if (specifier.startsWith(".")) return load(resolve(dirname(filename), specifier + ".ts"));
      return nativeRequire(specifier);
    };
    new Function("require", "module", "exports", outputText)(require, entry, entry.exports);
    return entry.exports;
  }

  const runtime = globalThis as typeof globalThis & { __toolkitDb?: DatabaseSync };
  const previous = runtime.__toolkitDb;
  runtime.__toolkitDb = connection;
  try {
    const { db } = load(resolve("lib/db.ts")) as typeof import("../../lib/db");
    db.prepare("SELECT 1").get();
    return {
      ...load(resolve("lib/area-settings.ts")) as typeof import("../../lib/area-settings"),
      ...load(resolve("lib/package-settings.ts")) as typeof import("../../lib/package-settings"),
      ...load(resolve("lib/project-settings.ts")) as typeof import("../../lib/project-settings"),
      ...load(resolve("lib/transfer-workflow.ts")) as typeof import("../../lib/transfer-workflow"),
      ...load(resolve("lib/user-settings.ts")) as typeof import("../../lib/user-settings"),
    };
  } finally {
    runtime.__toolkitDb = previous;
  }
}

const actor: SessionUser = { id: 1, role: "ADMIN", name: "验收管理员", employeeId: "QA001", department: "", title: "" };

function withConnections(testInfo: TestInfo, run: (first: DatabaseSync, second: DatabaseSync) => void) {
  const path = testInfo.outputPath("toolkit.db");
  execFileSync(process.execPath, ["--import", "tsx", "scripts/seed-db.ts"], {
    env: { ...process.env, DATABASE_PATH: path, TOOLKIT_SKIP_SEED: "1" },
    timeout: 15_000,
  });
  const first = new DatabaseSync(path);
  const second = new DatabaseSync(path);
  try {
    first.exec(`
      INSERT INTO users (id, name, employee_id, password_hash, role, created_at)
      VALUES (1, '验收管理员', 'QA001', 'fixture', 'ADMIN', '2026-11-28'),
             (2, '验收成员', 'QA002', 'fixture', 'MEMBER', '2026-11-28');
      INSERT INTO projects (id, name, code, created_at) VALUES (1, '验收项目', 'Q1', '2026-11-28');
      INSERT INTO project_nodes (id, project_id, name) VALUES (1, 1, 'EVT');
      INSERT INTO areas (id, name, created_at) VALUES (1, '验收责任田', '2026-11-28');
      INSERT INTO area_leaders (area_id, user_id, created_at)
      VALUES (1, 1, '2026-11-28'), (1, 2, '2026-11-28');
    `);
    run(first, second);
  } finally {
    second.close();
    first.close();
  }
}

test("并发初始化同一工号的管理员时，在写事务内选择创建或提升并保留原密码", async ({}, testInfo) => {
  const path = testInfo.outputPath("admin.db");
  const env = { ...process.env, DATABASE_PATH: path, TOOLKIT_SKIP_SEED: "1" };
  const childOptions = { env, timeout: 15_000, encoding: "utf8" as const };
  execFileSync(process.execPath, ["--import", "tsx", "scripts/seed-db.ts"], childOptions);

  // Assert the CLI lookup itself waits for a write transaction, regardless of process scheduling.
  const probe = encodeURIComponent(`
    import { strictEqual } from "node:assert";
    import { DatabaseSync } from "node:sqlite";
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (statement) {
      if (statement.includes("FROM users WHERE employee_id")) strictEqual(this.isTransaction, true);
      return prepare.call(this, statement);
    };
  `);
  const adminArgs = ["--import", "tsx", "--import", `data:text/javascript,${probe}`, "scripts/create-admin.ts", "--"];
  const runAdmin = promisify(execFile);
  const applicants = [
    { name: "验收管理员甲", employeeId: "QA-CLI01", password: "fixture-secret-a" },
    { name: "验收管理员乙", employeeId: "qa-cli01", password: "fixture-secret-b" },
  ];
  const results = await Promise.all(applicants.map(({ name, employeeId, password }) =>
    runAdmin(process.execPath, [...adminArgs, name, employeeId, password], childOptions)));
  const creator = results.findIndex(({ stdout }) => stdout.includes("已创建系统管理员"));
  expect(creator).toBeGreaterThanOrEqual(0);
  expect(results[1 - creator].stdout).toContain("提升为系统管理员，密码保持不变");

  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const accounts = database.prepare("SELECT name, employee_id, password_hash, role, is_active FROM users").all();
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({ name: applicants[1 - creator].name, employee_id: "QA-CLI01", role: "ADMIN", is_active: 1 });
    expect(verifyPassword(applicants[creator].password, String(accounts[0].password_hash))).toBe(true);
  } finally {
    database.close();
  }
});

test("抽屉保存停用前重新核对并发启用的软件包及新增转测申请", ({}, testInfo) => {
  withConnections(testInfo, (first, second) => {
    const drawer = loadCommands(first);
    const configuration = loadCommands(second);
    const pkg = { code: "93152QAT", name: "停用并发验证", description: "停用前的软件包说明", areaId: 1, ownerId: actor.id, trialOverdueDays: 7, isActive: false };
    const packageId = configuration.savePackage(actor, pkg);
    configuration.savePackageUsages(actor, packageId, [1]);

    // Complete ordinary activation and transfer while the drawer has read the old state,
    // before its connection begins the write transaction.
    const begin = first.exec.bind(first);
    let transferVersionId: number | undefined;
    first.exec = (statement) => {
      if (statement === "BEGIN IMMEDIATE") {
        expect(transferVersionId).toBeUndefined();
        configuration.savePackage(actor, { ...pkg, id: packageId, isActive: true });
        const transfer = configuration.submitTransfer(actor, {
          packageId, version: "1.0.1", changeSummary: "新增版本转测验证",
          archiveUrl: "https://example.test/package", buildUrl: "https://example.test/build",
        });
        expect(transfer.projectCount).toBe(1);
        transferVersionId = transfer.versionId;
      }
      begin(statement);
    };
    const deactivate = () => drawer.updatePackageResponsibility(actor, packageId, {
      ownerId: actor.id, description: "抽屉里较早的保存", isActive: false,
    });
    expect.soft(deactivate).toThrow("该软件包仍有未转正版本记录，不能停用。");
    assert(transferVersionId !== undefined);
    expect.soft(second.prepare("SELECT is_active AS active, description FROM packages WHERE id = ?").get(packageId))
      .toEqual({ active: 1, description: pkg.description });
    expect(second.prepare("SELECT status FROM version_transfer_requests WHERE package_version_id = ?").get(transferVersionId))
      .toEqual({ status: "PENDING" });
    expect.soft(second.prepare("SELECT 1 FROM audit_logs WHERE action = 'UPDATE_PACKAGE_RESPONSIBILITY' AND entity_id = ?").get(packageId))
      .toBeUndefined();
  });
});

const ownerUnavailable = "责任人不存在或已停用。";
const packageInput = {
  name: "责任人与账号停用验收",
  code: "93153QAT",
  description: "原始的软件包说明",
  areaId: 1,
  ownerId: actor.id,
  trialOverdueDays: 7,
  isActive: true,
};

function beforeNextWrite(connection: DatabaseSync, operation: () => void) {
  const exec = connection.exec.bind(connection);
  connection.exec = (statement) => {
    if (statement === "BEGIN IMMEDIATE") {
      connection.exec = exec;
      operation();
    }
    exec(statement);
  };
}

test("建包时按写入时的责任田归属、主管权限和编码唯一性校验", ({}, testInfo) => {
  withConnections(testInfo, (first, second) => {
    const packages = loadCommands(first);
    const lead: SessionUser = { ...actor, id: 2, role: "MEMBER" };
    second.exec(`
      INSERT INTO areas (id, name, created_at) VALUES (2, '其他责任田', '2026-11-28');
      INSERT INTO area_leaders (area_id, user_id, created_at) VALUES (2, 1, '2026-11-28');
    `);
    const input = { ...packageInput, code: "pkg-Gw/01 + 验证", ownerId: lead.id };
    expect(() => packages.savePackage(actor, { ...input, areaId: null })).toThrow("请选择软件包所属责任田。");
    expect(() => packages.savePackage(lead, { ...input, areaId: 2, ownerId: actor.id }))
      .toThrow("只有责任田主管或系统管理员可以在该责任田下新建软件包。");
    expect(() => packages.savePackage(actor, { ...input, code: "  " })).toThrow("请填写软件包编码。");

    beforeNextWrite(first, () => second.exec("DELETE FROM area_leaders WHERE area_id = 1 AND user_id = 2"));
    expect(() => packages.savePackage(actor, input)).toThrow("所选责任人不属于该责任田，请重新选择。");
    expect(second.prepare("SELECT id FROM packages").all()).toEqual([]);
    expect(second.prepare("SELECT id FROM audit_logs WHERE action = 'CREATE_PACKAGE'").all()).toEqual([]);

    const id = packages.savePackage(actor, { ...input, code: ` ${input.code} `, ownerId: actor.id });
    expect(second.prepare("SELECT code FROM packages WHERE id = ?").get(id)).toEqual({ code: input.code });
    expect(() => packages.savePackage(actor, { ...input, code: "PKG-GW/01 + 验证", ownerId: actor.id }))
      .toThrow("软件包编码已存在。");
  });
});

test("历史补录按写入时已经存在的版本号核对大小写", ({}, testInfo) => {
  withConnections(testInfo, (first, second) => {
    const firstCommand = loadCommands(first);
    const secondCommand = loadCommands(second);
    const packageId = firstCommand.savePackage(actor, packageInput);
    const input = {
      packageId,
      version: "2.0.0-RC",
      status: "FORMAL" as const,
      changeSummary: "历史补录版本对照",
      archiveUrl: "https://example.test/package",
      buildUrl: "https://example.test/build",
      formFlowNo: "EF-LEGACY-QA",
      formalReleasedAt: "2026-01-01T00:00:00Z",
      trialFormNo: "",
      trialReleasedAt: "",
    };

    let versionId: number | undefined;
    beforeNextWrite(first, () => {
      versionId = secondCommand.importLegacyVersion(actor, input);
    });
    expect(() => firstCommand.importLegacyVersion(actor, { ...input, version: "2.0.0-rc" }))
      .toThrow("该软件包已存在相同版本号。");
    expect(second.prepare("SELECT id, version FROM package_versions WHERE package_id = ?").all(packageId))
      .toEqual([{ id: versionId, version: "2.0.0-RC" }]);
    expect(second.prepare("SELECT entity_id FROM audit_logs WHERE action = 'IMPORT_LEGACY_VERSION'").all())
      .toEqual([{ entity_id: versionId }]);
  });
});

for (const [operation, label] of [["create", "新建软件包"], ["edit", "保存软件包配置"], ["drawer", "抽屉保存责任人"]] as const) {
  test(label + "按写入时账号状态校验责任人", ({}, testInfo) => {
    withConnections(testInfo, (first, second) => {
      const packages = loadCommands(first);
      const users = loadCommands(second);
      const originalId = operation === "create" ? undefined : users.savePackage(actor, packageInput);
      const newOwner = { ...packageInput, ownerId: 2, description: "分配新的责任人" };
      const writePackage = () => {
        if (operation === "drawer") {
          assert(originalId !== undefined);
          return packages.updatePackageResponsibility(actor, originalId, newOwner);
        }
        return packages.savePackage(actor, { ...newOwner, id: originalId });
      };
      const getPackage = () => second.prepare("SELECT owner_id AS owner, description FROM packages WHERE code = ?").get(packageInput.code);
      const getUser = () => second.prepare("SELECT is_active AS active FROM users WHERE id = 2").get();

      beforeNextWrite(first, () => users.setUserActive(actor, 2, false));
      expect(writePackage).toThrow(ownerUnavailable);
      expect(getUser()).toEqual({ active: 0 });
      expect(getPackage()).toEqual(originalId === undefined ? undefined : { owner: actor.id, description: packageInput.description });
      const audit = second.prepare(
        "SELECT action FROM audit_logs WHERE entity_type = 'PACKAGE' ORDER BY id",
      );
      expect(audit.all()).toEqual(originalId === undefined ? [] : [{ action: "CREATE_PACKAGE" }]);

      users.setUserActive(actor, 2, true);
      writePackage();
      expect(getPackage()).toEqual({ owner: 2, description: newOwner.description });
      expect(() => users.setUserActive(actor, 2, false)).toThrow("该人员仍负责启用中的软件包，请先转移责任人。");
      expect(getUser()).toEqual({ active: 1 });
    });
  });
}

test("账号停用保留停用软件包的责任人历史，重新保存时仍要求启用的责任人", ({}, testInfo) => {
  withConnections(testInfo, (first, second) => {
    const packages = loadCommands(first);
    const users = loadCommands(second);
    const historical = { ...packageInput, ownerId: 2, isActive: false };
    const id = packages.savePackage(actor, historical);
    users.setUserActive(actor, 2, false);
    expect(first.prepare("SELECT owner_id AS owner, is_active AS active FROM packages WHERE id = ?").get(id))
      .toEqual({ owner: 2, active: 0 });
    expect(() => packages.savePackage(actor, { ...historical, id, areaId: 999 })).toThrow(ownerUnavailable);
    expect(() => packages.updatePackageResponsibility(actor, id, historical)).toThrow(ownerUnavailable);
    expect(() => packages.savePackage(actor, { ...historical, id, isActive: true })).toThrow(ownerUnavailable);
  });
});

test("删除责任田按写入时的软件包归属核对是否允许删除", ({}, testInfo) => {
  withConnections(testInfo, (first, second) => {
    const areas = loadCommands(first);
    const packages = loadCommands(second);
    const areaId = areas.saveArea(actor, { name: "归属验证责任田", description: "" });
    const emptyAreaId = areas.saveArea(actor, { name: "待删除责任田", description: "" });
    areas.addAreaLeader(actor, areaId, actor.id);
    const missingAreaMessage = "责任田不存在。";
    const blockedMessage = "该责任田下仍有软件包，请先调整软件包归属后再删除。";
    const packageInArea = { ...packageInput, areaId };
    let packageId: number | undefined;

    // The existence and reference checks must run after the write lock is acquired.
    const prepare = first.prepare.bind(first);
    first.prepare = (statement) => {
      if (statement === "SELECT id, name FROM areas WHERE id = ?"
        || statement === "SELECT COUNT(*) AS count FROM packages WHERE area_id = ?") {
        expect(first.isTransaction).toBe(true);
      }
      return prepare(statement);
    };

    beforeNextWrite(first, () => {
      packageId = packages.savePackage(actor, packageInArea);
    });
    expect(() => areas.deleteArea(actor, areaId)).toThrow(blockedMessage);
    assert(packageId !== undefined);
    expect(first.isTransaction).toBe(false);
    expect(second.prepare("SELECT area_id FROM packages WHERE id = ?").get(packageId)).toEqual({ area_id: areaId });
    expect(second.prepare("SELECT id FROM areas WHERE id = ?").get(areaId)).toEqual({ id: areaId });

    packages.savePackage(actor, { ...packageInArea, id: packageId, isActive: false });
    expect(() => areas.deleteArea(actor, areaId)).toThrow(blockedMessage);
    expect(() => areas.deleteArea({ ...actor, id: 2, role: "MEMBER" }, emptyAreaId))
      .toThrow("只有系统管理员可以删除责任田。");

    const deletedAreaEdit = { ...packageInArea, id: packageId, areaId: emptyAreaId };
    beforeNextWrite(second, () => areas.deleteArea(actor, emptyAreaId));
    expect(() => packages.savePackage(actor, deletedAreaEdit)).toThrow(missingAreaMessage);
    expect(() => areas.deleteArea(actor, emptyAreaId)).toThrow(missingAreaMessage);
    expect(second.prepare("SELECT area_id, is_active FROM packages WHERE id = ?").get(packageId))
      .toEqual({ area_id: areaId, is_active: 0 });
    expect(second.prepare("SELECT entity_id FROM audit_logs WHERE action = 'DELETE_AREA' ORDER BY id").all())
      .toEqual([{ entity_id: emptyAreaId }]);
    expect(second.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

test("项目和节点写入按同一事务核对目标、指派与重名", ({}, testInfo) => {
  withConnections(testInfo, (first, second) => {
    const writer = loadCommands(first);
    const competingWriter = loadCommands(second);
    const owners = { bindingOwnerId: 2, bindingApproverId: 1, requiredBindingCount: 1 };
    second.exec(`
      INSERT INTO users (id, name, employee_id, password_hash, role, created_at)
      VALUES (3, '验收审批人', 'QA003', 'fixture', 'MEMBER', '2026-11-28');
    `);

    // Check the real service statements before allowing any dependent read.
    const prepare = first.prepare.bind(first);
    first.prepare = (statement) => {
      if (/^SELECT[\s\S]*\bFROM (projects|project_nodes|project_node_approvers|users)\b/.test(statement.trim())) {
        expect(first.isTransaction).toBe(true);
      }
      return prepare(statement);
    };

    beforeNextWrite(first, () => competingWriter.addProjectNode(actor, 1, "DVT", "", owners));
    expect(() => writer.addProjectNode(actor, 1, "dvt", "", owners)).toThrow("该项目下已存在同名测试节点。");
    const created = second.prepare("SELECT id FROM project_nodes WHERE project_id = 1 AND name = 'DVT'").get() as { id: number } | undefined;
    assert(created);

    expect(writer.updateProjectNode(actor, created.id, "PVT", "", owners)).toBe(1);
    expect(writer.addProjectNodeApprover(actor, created.id, 3)).toBe(1);
    expect(writer.deleteProjectNode(actor, created.id)).toBe(1);
    writer.deleteProject(actor, 1);

    expect(second.prepare("SELECT id FROM projects WHERE id = 1").get()).toBeUndefined();
    expect(second.prepare("SELECT action FROM audit_logs WHERE entity_type = 'PROJECT' AND entity_id = 1 ORDER BY id").all())
      .toEqual([
        { action: "ADD_PROJECT_NODE" },
        { action: "UPDATE_PROJECT_NODE" },
        { action: "ADD_NODE_APPROVER" },
        { action: "DELETE_PROJECT_NODE" },
        { action: "DELETE_PROJECT" },
      ]);
    expect(second.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

test("责任田名称和人员指派使用同一写事务及当前表单版本", ({}, testInfo) => {
  withConnections(testInfo, (first, second) => {
    const writer = loadCommands(first);
    const otherWriter = loadCommands(second);
    const supervisor: SessionUser = { ...actor, id: 2, role: "MEMBER" };
    const projectLead: SessionUser = { ...supervisor, id: 3 };
    second.exec(`
      INSERT INTO users (id, name, employee_id, password_hash, role, created_at)
      VALUES (3, '验收负责人', 'QA003', 'fixture', 'MEMBER', '2026-11-28'),
             (4, '验收成员', 'QA004', 'fixture', 'MEMBER', '2026-11-28');
    `);

    const prepare = first.prepare.bind(first);
    first.prepare = (statement) => {
      if (/^SELECT[\s\S]*\bFROM (areas|area_leaders|area_project_leads|area_project_members|projects|users)\b/.test(statement.trim())) {
        expect(first.isTransaction).toBe(true);
      }
      return prepare(statement);
    };

    let createdAreaId: number | undefined;
    beforeNextWrite(first, () => {
      createdAreaId = otherWriter.saveArea(actor, { name: "QA Area", description: "" });
    });
    expect(() => writer.saveArea(actor, { name: "qa area", description: "" })).toThrow("责任田名称已存在。");
    assert(createdAreaId !== undefined);
    const areaId = createdAreaId;

    writer.addAreaLeader(actor, areaId, supervisor.id);
    writer.assignAreaProjectLead(supervisor, areaId, 1, projectLead.id);
    const assignment = second.prepare("SELECT id FROM area_project_leads WHERE area_id = ? AND project_id = 1").get(areaId) as { id: number } | undefined;
    assert(assignment);
    expect(() => writer.assignAreaProjectLead(supervisor, areaId, 1, 4, assignment.id + 1, projectLead.id))
      .toThrow("当前负责人配置已变化，请刷新后再操作。");
    expect(() => writer.assignAreaProjectLead(supervisor, areaId, 1, 4, assignment.id, supervisor.id))
      .toThrow("当前负责人配置已变化，请刷新后再操作。");

    otherWriter.setUserActive(actor, 4, false);
    expect(() => writer.assignAreaProjectMember(projectLead, areaId, 1, 4)).toThrow("项目成员不存在或已停用。");
    otherWriter.setUserActive(actor, 4, true);
    writer.assignAreaProjectMember(projectLead, areaId, 1, 4);
    const member = second.prepare("SELECT id FROM area_project_members WHERE area_id = ? AND user_id = 4").get(areaId) as { id: number } | undefined;
    assert(member);
    expect(writer.removeAreaProjectMember(projectLead, member.id)).toBe(areaId);

    writer.assignAreaProjectLead(supervisor, areaId, 1, 4, assignment.id, projectLead.id);
    expect(second.prepare("SELECT user_id FROM area_project_leads WHERE id = ?").get(assignment.id)).toEqual({ user_id: 4 });
    expect(writer.removeAreaProjectLead(supervisor, assignment.id)).toBe(areaId);
    expect(writer.saveArea(supervisor, { id: areaId, name: "QA Area Updated", description: "" })).toBe(areaId);
    const leader = second.prepare("SELECT id FROM area_leaders WHERE area_id = ? AND user_id = ?").get(areaId, supervisor.id) as { id: number } | undefined;
    assert(leader);
    expect(writer.removeAreaLeader(actor, leader.id)).toBe(areaId);

    expect(second.prepare("SELECT action FROM audit_logs WHERE entity_type = 'AREA' AND entity_id = ? ORDER BY id").all(areaId))
      .toEqual([
        { action: "CREATE_AREA" },
        { action: "ADD_AREA_LEADER" },
        { action: "ASSIGN_AREA_PROJECT_LEAD" },
        { action: "ASSIGN_AREA_PROJECT_MEMBER" },
        { action: "REMOVE_AREA_PROJECT_MEMBER" },
        { action: "ASSIGN_AREA_PROJECT_LEAD" },
        { action: "REMOVE_AREA_PROJECT_LEAD" },
        { action: "UPDATE_AREA" },
        { action: "REMOVE_AREA_LEADER" },
      ]);
    expect(second.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});
