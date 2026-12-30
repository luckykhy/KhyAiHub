#!/usr/bin/env node
/**
 * migrate-data-home.js — 数据家外迁的干跑编排与可回滚迁移（阶段 C）。
 *
 *   node core/scripts/maintenance/migrate-data-home.js --plan --from <SRC> --to <DST> --backup-dir <DIR> --env dev
 *   node core/scripts/maintenance/migrate-data-home.js --apply --from <SRC> --to <DST> --backup-dir <DIR> --yes
 *   node core/scripts/maintenance/migrate-data-home.js --rollback --apply --from <SRC> --to <DST> --yes
 *   ... --plan --include-unregistered（仅盘点；--apply 仍需对 unregistered 二次确认）
 *
 * 与 migrate-tier-roots.js 的分工：后者只搬 T3/T4 两棵树并写仓内标记文件，不产出
 * 逐文件审计轨迹；本脚本负责 T0~T4 全档的盘点 / manifest / 回滚。阶段 2 仍应复用
 * migrate-tier-roots.js —— 它更懂 tier-roots.json 标记，本脚本不代写该标记。
 *
 * --apply 是唯一会动磁盘的分支，且必须显式 --yes 或交互式确认；脚本不自动执行
 * 真实迁移。manifest 只落外置根，绝不落源码目录。
 *
 * C.1 安全收口：unregistered 默认 skipped，只有 --include-unregistered 才纳入
 * planned，且 --apply 时另需一次二次确认；denylist 是永久黑名单，任何模式都不
 * 参与 rename/copy。两者都写进 manifest 的 skipped 行，--plan 逐项列出原因。
 */
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const readline = require("readline");

const ROOT = path.resolve(__dirname, '../../..');
const REGISTRY = path.join(
  ROOT,
  "docs",
  "10_规范",
  "registry",
  "DATA-LOCATIONS.json",
);
const { DATA_PATHS } = require(
  path.join(ROOT, "core/runtime/node/backend/src/storage/logicalPaths", ),
);
// 复用 B2 真源的 isInside：realpath 后判包含，对尚不存在的外置根也成立。
const { isInside } = require(
  path.join(ROOT, "core/runtime/node/backend/src/bootstrap/dataPaths", ),
);

// dataPaths.js:9 未导出 EXTRA_PATHS，此处只用于把仓内 uploads/models 认成逻辑名；
// 若将来提升为 logicalPaths.js 的导出，这里应改为直接 require。
const EXTRA_PATHS = {
  uploads: "T1-domains/uploads",
  models: "T1-domains/models",
};
const WAL_SUFFIXES = ["-wal", "-shm"];
const WIN_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i;
// 永久 denylist：密钥、配置标记与位置标记一律留在源根（不移动、不复制、不删除）。
// 按 basename 判定，大小写归一化以覆盖 Windows 的不区分大小写文件系统。
const DENYLIST_EXACT = new Set([
  ".env",
  "jwt.secret",
  "tier-roots.json",
  ".location.json",
]);
const DENYLIST_PREFIX = ".env.";
const ENVS = new Set(["dev", "test", "prod"]);
const EXIT = { OK: 0, CONTRACT: 1, PLAN: 2, CONFIRM: 3, INTERRUPTED: 4 };

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const val = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--")
    ? argv[i + 1]
    : null;
};

/** 全部输出走一个出口：避免逐 file 打印淹没 consoleCount 棘轮指标。 */
const OUT = [];
const say = (s) => OUT.push(s);
const flush = () => console.log(OUT.join("\n"));

function longPath(p) {
  // Windows 长路径超过 MAX_PATH 时 fs 会 ENOENT；\\?\ 前缀是唯一能救的办法。
  return process.platform === "win32" && p.length > 240
    ? "\\\\?\\" + path.resolve(p)
    : p;
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash("sha256");
    const s = fs.createReadStream(longPath(file));
    s.on("data", (c) => h.update(c));
    s.on("end", () => resolve(h.digest("hex")));
    s.on("error", reject);
  });
}

function parseArgs() {
  const env = val("--env") || process.env.APP_ENV || "dev";
  return {
    from: val("--from") ? path.resolve(val("--from")) : null,
    to: val("--to") ? path.resolve(val("--to")) : null,
    tiers: val("--tiers"),
    manifest: val("--manifest"),
    backupDir: val("--backup-dir"),
    env,
    apply: has("--apply"),
    rollback: has("--rollback"),
    yes: has("--yes"),
    includeUnregistered: has("--include-unregistered"),
  };
}

/** 命中 denylist 返回跳过原因；否则返回 null。任何档位、任何模式都先过这道门。 */
function denyReason(name) {
  const n = String(name).toLowerCase();
  if (DENYLIST_EXACT.has(n)) return `denylist:${n}`;
  if (n.startsWith(DENYLIST_PREFIX)) return `denylist:.env.* (${n})`;
  return null;
}

function resolveManifest(opts) {
  if (opts.manifest) return path.resolve(opts.manifest);
  if (process.env.APP_DATA_DIR)
    return path.resolve(
      process.env.APP_DATA_DIR,
      opts.env,
      "migration-manifest.jsonl",
    );
  return path.join(opts.to, "migration-manifest.jsonl");
}

/** 档位与逻辑名都从真源派生，不在脚本里手写第二份登记表。 */
function loadLayout() {
  const reg = JSON.parse(fs.readFileSync(REGISTRY, "utf8").replace(/^﻿/, ""));
  const tiers = reg.tiers.map((t) => t.id);
  const relToLogical = new Map();
  for (const [logical, rel] of Object.entries({
    ...DATA_PATHS,
    ...EXTRA_PATHS,
  })) {
    relToLogical.set(rel.replace(/\\/g, "/"), logical);
  }
  const seedTier = new Map();
  for (const e of reg.seedEntries || [])
    seedTier.set(String(e.name).replace(/\/$/, ""), e.tier);
  const logicalToRel = { ...DATA_PATHS, ...EXTRA_PATHS };
  return { tiers, relToLogical, seedTier, logicalToRel };
}

function selectTiers(raw, layout) {
  // C.1：默认只选中已登记档位；unregistered 由 --include-unregistered 单独开闸。
  if (!raw) return new Set(layout.tiers);
  const want = new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const out = new Set();
  for (const id of layout.tiers) {
    const prefix = id.split("-")[0];
    if (want.has(id) || want.has(prefix)) out.add(id);
  }
  return out;
}

function describe(rel, name, layout) {
  const parts = rel.split("/");
  let tier = layout.tiers.includes(parts[0]) ? parts[0] : "";
  let logicalName = layout.relToLogical.get(rel) || "";
  if (!tier) {
    // uploads / models 是目录逻辑名(dataPaths.js 的 EXTRA_PATHS)，仓内它们是
    // 顶层目录；其下文件按目录前缀归档位，否则全掉进 unregistered。
    for (let i = 1; i <= parts.length && !tier; i += 1) {
      const key = parts.slice(0, i).join("/");
      const mapped = layout.logicalToRel[key];
      if (!mapped) continue;
      const candidate = mapped.split("/")[0];
      if (layout.tiers.includes(candidate)) {
        tier = candidate;
        if (!logicalName) logicalName = key;
      }
    }
  }
  if (!tier && layout.seedTier.has(name)) tier = layout.seedTier.get(name);
  if (!tier) tier = "unregistered";
  return { tier, logicalName: logicalName || "unregistered" };
}

function collect(from, to, layout, selected) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      const rel = path.relative(from, abs).replace(/\\/g, "/");
      if (e.isSymbolicLink()) {
        // 不跟随符号链接：junction 会把遍历带出源根，也会让 sha256 指向仓外文件。
        out.push(
          makeRecord(
            abs,
            path.join(to, rel),
            0,
            "",
            layout,
            rel,
            "skipped",
            "symlink",
          ),
        );
        continue;
      }
      if (e.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!e.isFile()) continue;
      // denylist 先于档位判定：即使 --include-unregistered 也不放行。
      const denied = denyReason(e.name);
      if (denied) {
        out.push(
          makeRecord(
            abs,
            path.join(to, rel),
            0,
            "",
            layout,
            rel,
            "skipped",
            denied,
          ),
        );
        continue;
      }
      if (WIN_RESERVED.test(e.name)) {
        out.push(
          makeRecord(
            abs,
            path.join(to, rel),
            0,
            "",
            layout,
            rel,
            "skipped",
            "windows-reserved-name",
          ),
        );
        continue;
      }
      const st = fs.statSync(abs);
      const r = makeRecord(
        abs,
        path.join(to, rel),
        st.size,
        "",
        layout,
        rel,
        "planned",
        "",
      );
      // 未选中档位照样入 manifest，但标 skipped 且写明原因，供 --plan 逐项核对。
      if (!selected.has(r.tier)) {
        r.status = "skipped";
        r.reason = `tier-not-selected:${r.tier}`;
        r.skipReason = r.reason;
      }
      out.push(r);
    }
  };
  walk(from);
  return out;
}

function makeRecord(src, dst, bytes, hash, layout, rel, status, reason) {
  const { tier, logicalName } = describe(rel, path.basename(src), layout);
  const rec = {
    src,
    dst,
    bytes,
    sha256: hash,
    tier,
    logicalName,
    status,
    ts: new Date().toISOString(),
  };
  if (reason) {
    rec.reason = reason;
    // skipReason 与 status=skipped 成对出现，便于审计面按字段筛「为何没搬」。
    if (status === "skipped") rec.skipReason = reason;
  }
  return rec;
}

function writeManifest(manifest, records) {
  // 首次生成走 tmp+rename；后续状态更新用 appendFileSync 追加，jsonl 是 append-only
  // 审计轨迹，绝不改写历史行。
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  const tmp = `${manifest}.tmp-${process.pid}`;
  fs.writeFileSync(
    tmp,
    records.map((r) => JSON.stringify(r)).join("\n") + "\n",
    "utf8",
  );
  fs.renameSync(tmp, manifest);
}

function appendManifest(manifest, rec) {
  fs.appendFileSync(manifest, JSON.stringify(rec) + "\n", "utf8");
}

function readManifest(manifest) {
  // jsonl 是 append-only 审计轨迹，同一 src 会有 planned → moved → rolled-back 多行；
  // 执行面只看每个 src 的最后一行，历史行继续留着可追溯。
  const lines = fs
    .readFileSync(manifest, "utf8")
    .split(/\r?\n/)
    .filter(Boolean);
  const rows = lines.map((l) => JSON.parse(l));
  const active = new Map();
  for (const r of rows) active.set(r.src, r);
  return { rows, active: [...active.values()] };
}

function planLines(records) {
  const byTier = new Map();
  const skipByReason = new Map();
  const denylist = [];
  let bytes = 0;
  let skipped = 0;
  let unregistered = 0;
  for (const r of records) {
    if (r.tier === "unregistered") unregistered += 1;
    if (String(r.skipReason || r.reason || "").startsWith("denylist:"))
      denylist.push(r);
    if (r.status === "skipped") {
      skipped += 1;
      const k = r.skipReason || r.reason || "unspecified";
      skipByReason.set(k, (skipByReason.get(k) || 0) + 1);
      continue;
    }
    bytes += r.bytes;
    byTier.set(r.tier, (byTier.get(r.tier) || 0) + 1);
  }
  return { byTier, bytes, skipped, skipByReason, denylist, unregistered };
}

function checkBackupDir(dir, totalBytes, probe) {
  if (!dir) return "未指定 --backup-dir（必须在源码目录外）";
  const abs = path.resolve(dir);
  if (isInside(ROOT, abs)) return `--backup-dir 落在源码目录内: ${abs}`;
  const st = fs.statSync(abs); // 调用方已包 try/catch
  if (!st.isDirectory()) return `--backup-dir 不是目录: ${abs}`;
  if (probe) {
    const p = path.join(abs, `.khy-backup-probe-${process.pid}-${Date.now()}`);
    fs.writeFileSync(p, "ok", { flag: "wx" });
    fs.unlinkSync(p);
    // 剩余空间是软约束：拿不到 statfs 的平台上只提示人工核验，不假装校验过。
    if (typeof fs.statfsSync === "function") {
      const s = fs.statfsSync(abs);
      const free = s.bavail * s.bsize;
      if (free < totalBytes * 1.2)
        return `--backup-dir 剩余空间不足: ${free} < ${Math.ceil(totalBytes * 1.2)}`;
    } else {
      say(
        `  [待核验] 本平台无 statfsSync，请人工确认剩余空间 >= ${Math.ceil(totalBytes * 1.2)} 字节`,
      );
    }
  }
  return null;
}

function checkWalPairs(records) {
  const names = new Set(records.map((r) => path.basename(r.src)));
  for (const r of records) {
    const suffix = WAL_SUFFIXES.find((s) => r.src.endsWith(s));
    if (!suffix) continue;
    if (!names.has(path.basename(r.src.slice(0, -suffix.length))))
      return `SQLite 副文件缺少同批主库（裸拷会丢 -wal/-shm）: ${r.src}`;
  }
  return null;
}

function printStage4Hint(selected) {
  if (selected.has("T0-authoritative") || selected.has("T1-domains")) {
    say(
      "  [阶段 4 前置] T0/T1 活体库须停服后走 sqlite3 .backup 热备，并显式核对 -wal/-shm；",
    );
    say(
      "                 本脚本只搬运文件，不承担热备，未热备即 --apply 属人工违规。",
    );
  }
}

async function confirm(opts, summary) {
  if (opts.yes) return true;
  if (!process.stdin.isTTY) return false;
  say("");
  say(summary);
  say("输入 yes 才会继续（其它任何输入视为取消）：");
  flush();
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const answer = await new Promise((resolve) =>
    rl.question("> ", (a) => resolve(a)),
  );
  rl.close();
  return String(answer).trim() === "yes";
}

/** unregistered 的二次确认：--yes 只覆盖 --apply 的执行确认，不替代这道门。 */
async function confirmUnregistered(opts, count) {
  const text = [
    "[unregistered 二次确认] 待确认：",
    `  本次将把 ${count} 个未登记条目纳入迁移（--include-unregistered）`,
    "  未登记条目无档位真源背书，须单独确认后才处理。",
  ].join("\n");
  if (opts.yes) {
    say(text);
    say("  --yes 与 --include-unregistered 同时显式给出，视为二次确认通过。");
    return true;
  }
  if (!process.stdin.isTTY) {
    say(text);
    say("  非交互终端无法二次确认，需 --yes；unregistered 保持 skipped。");
    return false;
  }
  say("");
  say(text);
  say("输入 yes 才会处理 unregistered（其它任何输入视为取消整个 --apply）：");
  flush();
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const answer = await new Promise((resolve) =>
    rl.question("> ", (a) => resolve(a)),
  );
  rl.close();
  return String(answer).trim() === "yes";
}

function moveOne(src, dst, expect) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (fs.existsSync(dst)) {
    // 幂等重跑：目标已在且内容一致，视为完成，不覆盖。
    if (sha256Sync(dst) === expect) return "already";
    throw new Error(`目标已存在且内容不同: ${dst}`);
  }
  try {
    fs.renameSync(longPath(src), longPath(dst));
  } catch (e) {
    if (e.code !== "EXDEV") throw e;
    fs.copyFileSync(longPath(src), longPath(dst));
    if (sha256Sync(dst) !== expect) {
      fs.unlinkSync(longPath(dst));
      throw new Error(`跨卷复制后 sha256 不符: ${dst}`);
    }
    fs.unlinkSync(longPath(src));
  }
  return "moved";
}

function sha256Sync(file) {
  const h = crypto.createHash("sha256");
  h.update(fs.readFileSync(longPath(file)));
  return h.digest("hex");
}

async function runPlan(opts, manifest, layout, selected) {
  const { from, to } = opts;
  if (fs.existsSync(manifest)) {
    say(`manifest 已存在，拒绝覆盖审计轨迹: ${manifest}`);
    say("请另指定 --manifest，或由人工归档既有 manifest 后重跑。");
    return EXIT.PLAN;
  }
  let stat;
  try {
    stat = fs.statSync(from);
  } catch (e) {
    say(`源根不可访问: ${from} (${e.code})`);
    return EXIT.PLAN;
  }
  if (!stat.isDirectory()) {
    say(`源根不是目录: ${from}`);
    return EXIT.PLAN;
  }

  let backupProblem = null;
  try {
    backupProblem = checkBackupDir(opts.backupDir, 0, false);
  } catch (e) {
    backupProblem = `--backup-dir 不可访问: ${opts.backupDir} (${e.code})`;
  }
  if (backupProblem) {
    say(backupProblem);
    return EXIT.CONTRACT;
  }

  say(`[plan] 源根: ${from}`);
  say(`[plan] 目标根: ${to}`);
  say(`[plan] 环境: ${opts.env}；档位: ${[...selected].join(",")}`);
  say(`[plan] manifest: ${manifest}`);
  say(
    `[plan] unregistered 策略: ${
      opts.includeUnregistered
        ? "已启用 --include-unregistered（--apply 仍需二次确认）"
        : "默认不搬，记 skipped"
    }`,
  );
  say(
    `[plan] denylist 策略: 永久不搬（${[...DENYLIST_EXACT].join(", ")}, ${DENYLIST_PREFIX}*）`,
  );
  printStage4Hint(selected);

  const records = collect(from, to, layout, selected);
  const wal = checkWalPairs(records);
  if (wal) {
    say(wal);
    return EXIT.PLAN;
  }
  for (const r of records) {
    if (r.status === "skipped") continue;
    try {
      r.sha256 = await sha256(r.src);
    } catch (e) {
      say(`sha256 失败: ${r.src} (${e.code})`);
      return EXIT.PLAN;
    }
  }
  const sum = planLines(records);
  writeManifest(manifest, records);
  say(
    `[plan] 文件 ${records.length - sum.skipped} 个，共 ${sum.bytes} 字节；跳过 ${sum.skipped} 个`,
  );
  say("[plan] 按档位统计（planned）：");
  for (const [tier, n] of [...sum.byTier].sort()) say(`  ${tier}: ${n}`);
  say(
    `[plan] 分类统计: planned ${records.length - sum.skipped} / skipped ${sum.skipped} / unregistered ${sum.unregistered} / denylist ${sum.denylist.length}`,
  );
  say(
    `[plan] unregistered ${sum.unregistered} 个（默认 skipped，仅 --include-unregistered 且二次确认才处理）`,
  );
  say(
    `[plan] denylist 命中清单（${sum.denylist.length} 个，任何模式都不参与 rename/copy）：`,
  );
  for (const r of sum.denylist)
    say(`    ${r.src} — ${r.skipReason || r.reason}`);
  if (sum.skipByReason.size) {
    say("[plan] 跳过原因分类：");
    for (const [reason, n] of [...sum.skipByReason].sort())
      say(`    ${reason}: ${n}`);
  }
  if (sum.skipped) {
    say("  将被跳过项（不静默隐藏）：");
    for (const r of records.filter((x) => x.status === "skipped"))
      say(`    ${r.src} — ${r.skipReason || r.reason}`);
  }
  say("");
  say(
    "干跑结束，未移动任何文件。后续命令（阶段 2 先复用 migrate-tier-roots.js 干跑）：",
  );
  say(
    `  node core/scripts/maintenance/migrate-tier-roots.js --archive <T3根> --transient <T4根>`,
  );
  say(
    `  node core/scripts/maintenance/migrate-data-home.js --apply --from <SRC> --to <DST> --backup-dir <DIR> --yes`,
  );
  return EXIT.OK;
}

function verifyRows(rows, key) {
  for (const r of rows) {
    if (r.status === "skipped") continue;
    const p = r[key];
    if (!fs.existsSync(p)) {
      say(`manifest 条目已缺失: ${p}`);
      return false;
    }
    const st = fs.statSync(p);
    if (st.size !== r.bytes || sha256Sync(p) !== r.sha256) {
      say(`manifest 条目校验不符: ${p}`);
      return false;
    }
  }
  return true;
}

async function runApply(opts, manifest, selected) {
  if (!fs.existsSync(manifest)) {
    say(`manifest 不存在，请先 --plan: ${manifest}`);
    return EXIT.PLAN;
  }
  const { active } = readManifest(manifest);
  // 双保险：manifest 可能来自带 --include-unregistered 的 --plan；执行面再过一次
  // denylist 与开闸判定，保证这两类绝不进 moveOne。
  const eligible = (r) =>
    r.status === "planned" &&
    !denyReason(path.basename(r.src)) &&
    (opts.includeUnregistered || r.tier !== "unregistered");
  const pending = active.filter(eligible);
  const excluded = active.filter((r) => r.status === "planned" && !eligible(r));
  if (!verifyRows(pending, "src")) return EXIT.PLAN;
  const sum = planLines(active);
  say(
    `[apply] 安全收口: denylist ${sum.denylist.length} 个 / unregistered ${sum.unregistered} 个 / 本次排除 planned ${excluded.length} 个`,
  );
  let backupProblem = null;
  try {
    backupProblem = checkBackupDir(opts.backupDir, sum.bytes, true);
  } catch (e) {
    backupProblem = `--backup-dir 不可写: ${opts.backupDir} (${e.code})`;
  }
  if (backupProblem) {
    say(backupProblem);
    return EXIT.CONTRACT;
  }
  const unreg = pending.filter((r) => r.tier === "unregistered");
  if (opts.includeUnregistered && unreg.length) {
    const okUnreg = await confirmUnregistered(opts, unreg.length);
    if (!okUnreg) {
      say("未获 unregistered 二次确认：--apply 中止，不移动任何文件。");
      return EXIT.CONFIRM;
    }
  }
  const ok = await confirm(
    opts,
    [
      "[apply] 待确认：",
      `  源根 ${opts.from} → 目标根 ${opts.to}`,
      `  待迁移 ${pending.length} 个 / manifest ${active.length} 个 / ${sum.bytes} 字节 / 档位 ${[...selected].join(",")}`,
      `  denylist 永久跳过，unregistered ${opts.includeUnregistered ? "已开闸且二次确认通过" : "默认不搬"}`,
      `  manifest ${manifest}`,
      `  备份目录 ${opts.backupDir}`,
    ].join("\n"),
  );
  if (!ok) {
    say("未获确认：--apply 需要 --yes，或在交互终端输入 yes。");
    return EXIT.CONFIRM;
  }
  for (const r of pending) {
    try {
      moveOne(r.src, r.dst, r.sha256);
    } catch (e) {
      say(`迁移中断（manifest 已记录进度，可续跑或回滚）: ${e.message}`);
      return EXIT.INTERRUPTED;
    }
    appendManifest(manifest, {
      ...r,
      status: "moved",
      ts: new Date().toISOString(),
    });
  }
  say(`[apply] 完成 ${pending.length} 个条目；manifest: ${manifest}`);
  return EXIT.OK;
}

async function runRollback(opts, manifest) {
  if (!fs.existsSync(manifest)) {
    say(`manifest 不存在，无法回滚: ${manifest}`);
    return EXIT.PLAN;
  }
  const { active } = readManifest(manifest);
  const moved = active.filter((r) => r.status === "moved");
  say(`[rollback] 可反向条目 ${moved.length} 个；manifest: ${manifest}`);
  if (!opts.apply) {
    say("干跑结束（加 --apply 并确认后执行回迁）。");
    return EXIT.OK;
  }
  if (!verifyRows(moved, "dst")) return EXIT.PLAN;
  const ok = await confirm(
    opts,
    [
      "[rollback] 待确认：",
      `  反向 ${moved.length} 个条目（dst → src），逐条先校验 sha256/bytes 再移动`,
      `  manifest ${manifest}`,
    ].join("\n"),
  );
  if (!ok) {
    say("未获确认：--rollback --apply 需要 --yes，或在交互终端输入 yes。");
    return EXIT.CONFIRM;
  }
  for (const r of moved) {
    try {
      moveOne(r.dst, r.src, r.sha256);
    } catch (e) {
      say(`回滚中断（manifest 已记录进度，可续跑）: ${e.message}`);
      return EXIT.INTERRUPTED;
    }
    appendManifest(manifest, {
      ...r,
      status: "rolled-back",
      ts: new Date().toISOString(),
    });
  }
  say(`[rollback] 已回迁 ${moved.length} 个条目；manifest: ${manifest}`);
  return EXIT.OK;
}

async function main() {
  const opts = parseArgs();
  const layout = loadLayout();
  const selected = selectTiers(opts.tiers, layout);
  if (opts.includeUnregistered) selected.add("unregistered");
  const manifest = resolveManifest(opts);

  if (!opts.from || !opts.to) {
    say(
      "必须显式指定 --from <源根> 与 --to <目标根>（零硬编码绝对路径，见 RUNTIME-001）。",
    );
    return EXIT.CONTRACT;
  }
  if (!ENVS.has(opts.env)) {
    say(`--env 非法: ${opts.env}（允许 dev / test / prod）`);
    return EXIT.CONTRACT;
  }
  if (isInside(ROOT, opts.to)) {
    say(`--to 落在源码目录内: ${opts.to}`);
    return EXIT.CONTRACT;
  }
  if (isInside(ROOT, manifest)) {
    say(`manifest 不得落在源码目录内: ${manifest}`);
    return EXIT.CONTRACT;
  }
  if (selected.size === 0) {
    say(
      `--tiers 未匹配任何档位（可用: ${layout.tiers.map((t) => t.split("-")[0]).join(",")}）`,
    );
    return EXIT.CONTRACT;
  }

  if (opts.rollback) return runRollback(opts, manifest);
  if (opts.apply) return runApply(opts, manifest, selected);
  return runPlan(opts, manifest, layout, selected);
}

main()
  .then((code) => {
    flush();
    process.exit(code);
  })
  .catch((e) => {
    say(`未预期错误: ${e.message}`);
    flush();
    process.exit(EXIT.INTERRUPTED);
  });
