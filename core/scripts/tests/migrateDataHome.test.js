"use strict";

// Child-process tests for core/scripts/maintenance/migrate-data-home.js. Every file
// moved here lives in an os.tmpdir() fixture; the real works/data tree is never
// touched. Exit codes are exercised exactly as an operator would see them.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(
  ROOT,
  "scripts",
  "maintenance",
  "migrate-data-home.js",
);

function run(args) {
  try {
    return {
      status: 0,
      stdout: execFileSync(process.execPath, [SCRIPT, ...args], {
        encoding: "utf8",
        stdio: "pipe",
      }),
    };
  } catch (error) {
    return {
      status: error.status,
      stdout: String(error.stdout || "") + String(error.stderr || ""),
    };
  }
}

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "khy-migrate-home-"));
  const from = path.join(base, "data");
  const to = path.join(base, "to");
  const backup = path.join(base, "backup");
  fs.mkdirSync(path.join(from, "T0-authoritative", "state"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(from, "T2-regenerable"), { recursive: true });
  fs.mkdirSync(path.join(from, "T3-archives", "logs"), { recursive: true });
  fs.mkdirSync(path.join(from, "T4-transient", "tmp"), { recursive: true });
  fs.mkdirSync(path.join(from, "uploads"), { recursive: true });
  fs.mkdirSync(path.join(from, "misc"), { recursive: true });
  fs.mkdirSync(backup, { recursive: true });
  fs.writeFileSync(
    path.join(from, "T0-authoritative", "state", "taskboard.db"),
    "authoritative",
  );
  fs.writeFileSync(
    path.join(from, "T2-regenerable", "sessions.db"),
    "regenerable",
  );
  fs.writeFileSync(path.join(from, "T3-archives", "logs", "a.log"), "archive");
  fs.writeFileSync(
    path.join(from, "T4-transient", "tmp", "x.tmp"),
    "transient",
  );
  fs.writeFileSync(path.join(from, "uploads", "pic.png"), "upload");
  fs.writeFileSync(path.join(from, "misc", "unregistered.txt"), "misc");
  return {
    base,
    from,
    to,
    backup,
    manifest: path.join(to, "migration-manifest.jsonl"),
  };
}

/** denylist 五件套，分散在已登记档位、根与 unregistered 目录，验证跨档位都不放行。 */
function withDenylist(f) {
  const files = {
    "T0-authoritative/state/.env": "secret=a",
    "T0-authoritative/state/.env.local": "secret=b",
    "T2-regenerable/jwt.secret": "jwt",
    "tier-roots.json": "{}",
    "misc/.location.json": "{}",
  };
  const paths = [];
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(f.from, ...rel.split("/"));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    paths.push(p);
  }
  return paths;
}

function args(f, extra = []) {
  return ["--from", f.from, "--to", f.to, "--backup-dir", f.backup, ...extra];
}

const hash = (p) =>
  crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const rows = (p) =>
  fs
    .readFileSync(p, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));

function cleanup(f) {
  fs.rmSync(f.base, { recursive: true, force: true });
}

test("--plan 生成 manifest，字段齐全、sha256 正确、不移动任何文件", () => {
  const f = fixture();
  try {
    const before = hash(
      path.join(f.from, "T0-authoritative", "state", "taskboard.db"),
    );
    const r = run(args(f, ["--plan"]));
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /干跑结束，未移动任何文件/);
    assert.ok(fs.existsSync(f.manifest));
    const list = rows(f.manifest);
    assert.equal(list.length, 6);
    for (const r0 of list) {
      for (const k of [
        "src",
        "dst",
        "bytes",
        "sha256",
        "tier",
        "logicalName",
        "status",
        "ts",
      ]) {
        assert.ok(Object.hasOwn(r0, k), `missing ${k}`);
      }
      if (r0.tier === "unregistered") {
        assert.equal(r0.status, "skipped");
        assert.equal(r0.skipReason, "tier-not-selected:unregistered");
      } else {
        assert.equal(r0.status, "planned");
        assert.equal(r0.sha256, hash(r0.src));
      }
      assert.ok(r0.dst.startsWith(f.to));
      assert.ok(!r0.dst.includes("migration-manifest.jsonl"));
    }
    assert.equal(
      list.find((x) => x.logicalName === "taskboard.db").tier,
      "T0-authoritative",
    );
    assert.ok(
      list.some((x) => x.tier === "unregistered"),
      "未登记条目须单列，不静默隐藏",
    );
    assert.match(r.stdout, /\[plan\] 按档位统计/);
    assert.match(r.stdout, /\[plan\] 分类统计/);
    assert.match(r.stdout, /denylist 命中清单/);
    assert.match(r.stdout, /将被跳过项/);
    assert.equal(
      fs.existsSync(
        path.join(f.to, "T0-authoritative", "state", "taskboard.db"),
      ),
      false,
    );
    assert.equal(
      hash(path.join(f.from, "T0-authoritative", "state", "taskboard.db")),
      before,
    );
    const relToRoot = path.relative(ROOT, f.manifest);
    assert.ok(
      relToRoot.startsWith("..") || path.isAbsolute(relToRoot),
      "manifest 不在源码目录内",
    );
  } finally {
    cleanup(f);
  }
});

test("--plan 档位过滤与阶段 4 热备提示", () => {
  const f = fixture();
  try {
    const r = run(args(f, ["--plan", "--tiers", "T0,T1"]));
    assert.equal(r.status, 0, r.stdout);
    assert.match(r.stdout, /阶段 4 前置/);
    const plannedTiers = new Set(
      rows(f.manifest)
        .filter((x) => x.status === "planned")
        .map((x) => x.tier),
    );
    assert.deepEqual([...plannedTiers].sort(), [
      "T0-authoritative",
      "T1-domains",
    ]);
    assert.ok(
      rows(f.manifest).some(
        (x) =>
          x.status === "skipped" &&
          String(x.skipReason).startsWith("tier-not-selected:"),
      ),
      "未选中档位仍入 manifest 并写明跳过原因",
    );
  } finally {
    cleanup(f);
  }
});

test("契约错误：缺 --from / --to 在源码目录内 / --env 非法 / manifest 落源码目录", () => {
  const f = fixture();
  try {
    assert.equal(run(["--to", f.to, "--backup-dir", f.backup]).status, 1);
    const inside = [
      "--from",
      f.from,
      "--to",
      path.join(ROOT, "tmp-target"),
      "--backup-dir",
      f.backup,
    ];
    assert.equal(run(inside).status, 1);
    assert.equal(run(args(f, ["--env", "staging"])).status, 1);
    assert.equal(
      run(args(f, ["--manifest", path.join(ROOT, "migration-manifest.jsonl")]))
        .status,
      1,
    );
    assert.equal(run(args(f, ["--tiers", "T9"])).status, 1);
  } finally {
    cleanup(f);
  }
});

test("--plan 校验失败：源缺失、manifest 已存在、备份目录不可写", () => {
  const f = fixture();
  try {
    assert.equal(
      run(args({ ...f, from: path.join(f.base, "nope") }, ["--plan"])).status,
      2,
    );
    assert.equal(run(args(f, ["--plan"])).status, 0);
    assert.equal(run(args(f, ["--plan"])).status, 2, "拒绝覆盖审计轨迹");
    const notDir = path.join(f.base, "a-file");
    fs.writeFileSync(notDir, "x");
    assert.equal(
      run(
        args({ ...f, backup: notDir }, [
          "--plan",
          "--manifest",
          path.join(f.base, "m2.jsonl"),
        ]),
      ).status,
      1,
    );
  } finally {
    cleanup(f);
  }
});

test("--apply 需显式确认：无 --yes 且非 TTY 退出 3 且不移动", () => {
  const f = fixture();
  try {
    assert.equal(run(args(f, ["--plan"])).status, 0);
    const r = run(args(f, ["--apply"]));
    assert.equal(r.status, 3);
    assert.match(r.stdout, /未获确认/);
    assert.equal(
      fs.existsSync(
        path.join(f.to, "T0-authoritative", "state", "taskboard.db"),
      ),
      false,
    );
    assert.equal(rows(f.manifest).length, 6, "manifest 未被追加");
  } finally {
    cleanup(f);
  }
});

test("夹具演练：--apply --yes 迁移、断点续跑、--rollback --apply --yes 还原", () => {
  const f = fixture();
  try {
    const before = hash(
      path.join(f.from, "T0-authoritative", "state", "taskboard.db"),
    );
    assert.equal(run(args(f, ["--plan"])).status, 0);
    const applied = run(args(f, ["--apply", "--yes"]));
    assert.equal(applied.status, 0, applied.stdout);
    const dst = path.join(f.to, "T0-authoritative", "state", "taskboard.db");
    assert.equal(hash(dst), before);
    assert.equal(
      fs.existsSync(
        path.join(f.from, "T0-authoritative", "state", "taskboard.db"),
      ),
      false,
    );
    assert.equal(
      rows(f.manifest).filter((x) => x.status === "moved").length,
      5,
      "unregistered 默认不搬",
    );
    assert.equal(
      fs.existsSync(path.join(f.from, "misc", "unregistered.txt")),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(f.to, "misc", "unregistered.txt")),
      false,
    );

    const again = run(args(f, ["--apply", "--yes"]));
    assert.equal(again.status, 0, again.stdout);
    assert.match(again.stdout, /完成 0 个条目/);
    assert.equal(
      rows(f.manifest).filter((x) => x.status === "moved").length,
      5,
      "断点续跑不重复追加",
    );

    const dry = run(args(f, ["--rollback"]));
    assert.equal(dry.status, 0, dry.stdout);
    assert.equal(hash(dst), before, "干跑回滚不移动");

    const back = run(args(f, ["--rollback", "--apply", "--yes"]));
    assert.equal(back.status, 0, back.stdout);
    assert.equal(
      hash(path.join(f.from, "T0-authoritative", "state", "taskboard.db")),
      before,
    );
    assert.equal(fs.existsSync(dst), false);
    assert.equal(
      rows(f.manifest).filter((x) => x.status === "rolled-back").length,
      5,
    );
  } finally {
    cleanup(f);
  }
});

test("SQLite -wal 缺同批主库时 --plan 退出 2", () => {
  const f = fixture();
  try {
    fs.writeFileSync(
      path.join(f.from, "T0-authoritative", "state", "orphan.db-wal"),
      "wal",
    );
    const r = run(args(f, ["--plan"]));
    assert.equal(r.status, 2);
    assert.match(r.stdout, /裸拷会丢 -wal\/-shm/);
    assert.equal(fs.existsSync(f.manifest), false);
  } finally {
    cleanup(f);
  }
});

test("C.1 unregistered 默认 skipped；--include-unregistered 且二次确认才处理", () => {
  const f = fixture();
  const g = fixture();
  try {
    const p1 = run(args(f, ["--plan"]));
    assert.equal(p1.status, 0, p1.stdout);
    const u1 = rows(f.manifest).filter((x) => x.tier === "unregistered");
    assert.equal(u1.length, 1);
    assert.equal(u1[0].status, "skipped");
    assert.equal(u1[0].skipReason, "tier-not-selected:unregistered");
    assert.match(p1.stdout, /默认不搬，记 skipped/);

    const a1 = run(args(f, ["--apply", "--yes"]));
    assert.equal(a1.status, 0, a1.stdout);
    assert.equal(
      fs.existsSync(path.join(f.from, "misc", "unregistered.txt")),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(f.to, "misc", "unregistered.txt")),
      false,
    );

    const p2 = run(args(g, ["--plan", "--include-unregistered"]));
    assert.equal(p2.status, 0, p2.stdout);
    const u2 = rows(g.manifest).filter((x) => x.tier === "unregistered");
    assert.equal(u2.length, 1);
    assert.equal(u2[0].status, "planned");
    assert.match(p2.stdout, /已启用 --include-unregistered/);

    const a2 = run(args(g, ["--apply", "--include-unregistered"]));
    assert.equal(a2.status, 3);
    assert.match(a2.stdout, /二次确认/);
    assert.equal(
      fs.existsSync(path.join(g.to, "misc", "unregistered.txt")),
      false,
    );

    const a3 = run(args(g, ["--apply", "--include-unregistered", "--yes"]));
    assert.equal(a3.status, 0, a3.stdout);
    assert.match(a3.stdout, /二次确认通过/);
    assert.equal(
      fs.existsSync(path.join(g.from, "misc", "unregistered.txt")),
      false,
    );
    assert.equal(
      fs.existsSync(path.join(g.to, "misc", "unregistered.txt")),
      true,
    );
  } finally {
    cleanup(f);
    cleanup(g);
  }
});

test("C.1 denylist 永久不搬，任何模式都 skipped 且写入原因", () => {
  const f = fixture();
  try {
    const denied = withDenylist(f);
    const p = run(args(f, ["--plan", "--include-unregistered"]));
    assert.equal(p.status, 0, p.stdout);
    assert.match(p.stdout, /denylist 命中清单（5 个/);
    for (const name of [
      ".env",
      ".env.local",
      "jwt.secret",
      "tier-roots.json",
      ".location.json",
    ]) {
      assert.ok(p.stdout.includes(name), `plan 须列出命中项 ${name}`);
    }
    const dRows = rows(f.manifest).filter((x) =>
      String(x.skipReason || "").startsWith("denylist:"),
    );
    assert.equal(dRows.length, 5);
    for (const r of dRows) {
      assert.equal(r.status, "skipped");
      assert.equal(r.reason, r.skipReason);
      assert.ok(fs.existsSync(r.src));
    }

    const a = run(args(f, ["--apply", "--yes", "--include-unregistered"]));
    assert.equal(a.status, 0, a.stdout);
    for (const p0 of denied) {
      assert.equal(fs.existsSync(p0), true, `denylist 仍在源: ${p0}`);
      assert.equal(
        fs.existsSync(path.join(f.to, path.relative(f.from, p0))),
        false,
        `denylist 未落目标: ${p0}`,
      );
    }
    assert.equal(
      rows(f.manifest).filter(
        (x) => x.status === "moved" && denied.includes(x.src),
      ).length,
      0,
    );
  } finally {
    cleanup(f);
  }
});

test("C.1 --plan 分类统计与 manifest skipped 原因逐项可核对", () => {
  const f = fixture();
  try {
    withDenylist(f);
    const r = run(args(f, ["--plan", "--tiers", "T0,T1"]));
    assert.equal(r.status, 0, r.stdout);
    assert.match(
      r.stdout,
      /\[plan\] 分类统计: planned \d+ \/ skipped \d+ \/ unregistered \d+ \/ denylist \d+/,
    );
    assert.match(r.stdout, /\[plan\] 按档位统计/);
    assert.match(r.stdout, /\[plan\] unregistered \d+ 个/);
    assert.match(r.stdout, /\[plan\] 跳过原因分类/);
    assert.match(r.stdout, /tier-not-selected:/);
    assert.match(r.stdout, /将被跳过项/);
    const skipped = rows(f.manifest).filter((x) => x.status === "skipped");
    assert.ok(skipped.length > 0);
    for (const s of skipped) {
      assert.ok(s.skipReason, `skipped 行须写 skipReason: ${s.src}`);
      assert.equal(s.reason, s.skipReason);
      assert.equal(s.sha256, "");
      assert.ok(r.stdout.includes(s.src), `plan 须列出跳过项 ${s.src}`);
    }
  } finally {
    cleanup(f);
  }
});

test("C.1 备份副本演练：plan/apply/rollback 全链路 sha256 不变", () => {
  const f = fixture();
  try {
    const targets = [
      path.join(f.from, "T0-authoritative", "state", "taskboard.db"),
      path.join(f.from, "misc", "unregistered.txt"),
      path.join(f.from, "uploads", "pic.png"),
    ];
    const before = targets.map(hash);
    assert.equal(run(args(f, ["--plan", "--include-unregistered"])).status, 0);
    const applied = run(
      args(f, ["--apply", "--include-unregistered", "--yes"]),
    );
    assert.equal(applied.status, 0, applied.stdout);
    targets.forEach((p, i) => {
      assert.equal(hash(path.join(f.to, path.relative(f.from, p))), before[i]);
    });
    const back = run(args(f, ["--rollback", "--apply", "--yes"]));
    assert.equal(back.status, 0, back.stdout);
    targets.forEach((p, i) => assert.equal(hash(p), before[i]));
    assert.equal(
      rows(f.manifest).filter((x) => x.status === "rolled-back").length,
      6,
    );
  } finally {
    cleanup(f);
  }
});
