#!/usr/bin/env node
/**
 * sync-pet-assets.mjs — 把吉祥物（桌宠）资产从**单一真源** `works/brand/pet/`
 * 幂等同步到三个消费端，使仓内不再存着同一批文件的四份手工副本。
 *
 *   node scripts/brand/sync-pet-assets.mjs                     # 同步全部目标
 *   node scripts/brand/sync-pet-assets.mjs --target=desktop     # 只同步一个目标
 *
 * ## 为什么要有这个脚本
 *
 * 桌宠资产原先在仓内被**手工复制了四份**（2026-11-28 实测）：
 *
 *   works/brand/pet/                                          真源（20 文件 / 14.9 MB）
 *   apps/khyos-desktop/src/renderer/assets/pet/               桌面端（20 / 14.9 MB）
 *   delivery/channel/mobile/khy-os-client-app/assets/brand/pet/ 移动端（13 / 6.6 MB）
 *   delivery/channel/web/ai-frontend/public/brand/pet/        web 端（13 / 6.6 MB）
 *   delivery/channel/web/ai-frontend/src/data/pet-fortune.json web 端可 import 的那份
 *
 * 四份之间是**逐字节相同**的副本，且**没有任何构建脚本会重新生成它们**
 * —— `scripts/brand/build-brand-assets.js` 里确实有铺副本的代码，但它要拉起本机
 * Edge 做栅格化、还顺带重写图标/favicon/预览页，绝不能挂进三个端的构建链。
 * 于是副本成了「手工做一次就冻结」的东西：改了真源不会自动同步，漂移无人看见。
 *
 * 本脚本只做一件事：**把真源里的字节原样搬到各消费端该在的位置**，零依赖、零决策。
 *
 * ## 文件选择规则（与 build-brand-assets.js 保持一致）
 *
 *   顶层 *.png / *.json / *.glb            → 三个端都要
 *   models/** （递归 *.png / *.json / *.glb）→ **只有桌面端**
 *
 *   为什么 models/ 只有桌面端有：写实真人模型（khy-pet-*-realistic.glb）与浮雕模型
 *   （*-relief.glb）是**唯一真正渲染 3D 的端**（桌面端走 WebGL 加载 GLB）才需要的；
 *   网页端只用 PNG 立绘，手机端还没有 GLB 查看器。而单个 GLB 可能 5~10 MB ——
 *   发给没装 GLB 查看器的端纯属白扛（手机端 assets/brand/ 整个会被打进 APK）。
 *
 * ## 失败语义：fail-closed
 *
 * 与 `sync-md-vendor.mjs`（fail-soft）相反：md vendor 缺失时运行时还有内联渲染器兜底，
 * 而桌宠资产**没有任何兜底** —— 缺文件就是坏端（桌宠空白 / 契约测试红）。故：
 * 真源缺文件 ⇒ 显式报错并以非零退出，不许静默跳过。
 *
 * ## 幂等
 *
 * 逐文件比对 sha256，一致就跳过（不碰 mtime）。真源删了文件时，目标里的陈旧副本会被清掉，
 * 否则真源一删，运行时还留着旧资产 —— 那是最难查的一类漂移。
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = 'works/brand/pet';

/**
 * 文件选择规则（与 build-brand-assets.js 保持一致，但**比它多一层**）：
 *
 *   顶层 *.png / *.json / *.glb                → 三个端都要（9 个）
 *   models/**                                 → **只有桌面端**（11 个）
 *   anims/**                                  → **只有桌面端**（1 个，独立桌宠窗的帧）
 *
 *   为什么 anims/ 只有桌面端有：它是 `apps/khyos-desktop` 的独立桌宠窗
 *   （renderer/pet/）用的**姿态帧**（挥手那一帧的透明版）。网页端与手机端的桌宠
 *   仍是单张立绘，不播帧动画；同一份 PNG 铺过去就是白扛体积。
 *
 *   为什么 models/ 只有桌面端有：**只有桌面端真正渲染 3D**（KhyPetModel.tsx 用
 *   `?inline` 导入 GLB 与转盘精灵表）。实测 web 与 mobile 的源码里 `.glb` /
 *   `turntable` 命中均为 0 —— 那 4 个普通模型文件在两端是**纯死重量**，而手机端
 *   `assets/brand/` 整个目录会被打进 APK，等于白扛 3.5 MB。
 *
 *   注：build-brand-assets.js 只把**顶层**文件铺给三个端，models/ 只铺桌面端；
 *   但仓内 mobile/web 实际各带着 13 个文件（多出 4 个普通模型）。本脚本以
 *   **「本端该不该有」**为准（desktop 20 / mobile 9 / web 9），并把两端那 4 个
 *   死重量的陈旧副本清掉 —— 它们本来就是真源的旧版本（实测字节与真源不同）。
 */
const TOP_EXT = /\.(png|json|glb)$/i;
/** models/ 子树只归桌面端。 */
const DESKTOP_ONLY_MODEL = true;

/** 目标定义。subset: 'all' = 顶层 + models/；'top-only' = 只要顶层。 */
const TARGETS = {
  desktop: {
    dir: 'apps/khyos-desktop/src/renderer/assets/pet',
    subset: 'all',
    why: '桌面端渲染进程按相对路径 import，且唯一真正渲染 3D（GLB）的端',
  },
  mobile: {
    dir: 'delivery/channel/mobile/khy-os-client-app/assets/brand/pet',
    subset: 'top-only',
    why: 'Flutter assets/（pubspec.yaml 声明 assets/brand/），整个目录会被打进 APK',
  },
  web: {
    dir: 'delivery/channel/web/ai-frontend/public/brand/pet',
    subset: 'top-only',
    why: 'vite publicDir，运行时按 /brand/pet/*.png 取（不能 import，否则会被 base64 内联）',
  },
};

/** 额外的单文件目标：public/ 下的静态文件不能当模块 import，网页端需要一份在 src/ 下。 */
const WEB_FORTUNE = {
  from: 'pet-fortune.json',
  to: 'delivery/channel/web/ai-frontend/src/data/pet-fortune.json',
  why: '网页端要用 import 引入抽签文案（public/ 下的文件不能当模块 import）',
};

function sha256(abs) {
  return createHash('sha256').update(readFileSync(abs)).digest('hex');
}

/** 真源里该端要的文件清单（相对 works/brand/pet 的 posix 路径 → 绝对路径）。 */
function collectFiles(subset) {
  const srcAbs = join(ROOT, SRC);
  if (!existsSync(srcAbs)) {
    throw new Error(`真源缺失：${SRC} —— 桌宠资产没有兜底，缺了就是坏端（请检查 works/brand/pet/）`);
  }
  const out = [];
  for (const name of readdirSync(srcAbs).sort()) {
    const abs = join(srcAbs, name);
    if (!statSync(abs).isFile()) continue;
    if (TOP_EXT.test(name)) out.push({ rel: name, abs });
  }
  const modelsAbs = join(srcAbs, 'models');
  if (existsSync(modelsAbs) && subset === 'all') {
    const walk = (dir, prefix) => {
      for (const name of readdirSync(dir).sort()) {
        const abs = join(dir, name);
        if (statSync(abs).isDirectory()) walk(abs, `${prefix}${name}/`);
        else if (TOP_EXT.test(name)) out.push({ rel: `${prefix}${name}`, abs });
      }
    };
    walk(modelsAbs, 'models/');
  }
  // 姿态帧（独立桌宠窗的挥手那一帧）：与 models/ 同一条规矩，只有桌面端要。
  const animsAbs = join(srcAbs, 'anims');
  if (existsSync(animsAbs) && subset === 'all') {
    for (const name of readdirSync(animsAbs).sort()) {
      const abs = join(animsAbs, name);
      if (!statSync(abs).isFile()) continue;
      if (TOP_EXT.test(name)) out.push({ rel: `anims/${name}`, abs });
    }
  }
  return out;
}

/** 真源里全部文件的相对路径集合 —— 用来判断目标里的多余文件是不是「真源家族的老版本」。 */
function sourcePaths() {
  const srcAbs = join(ROOT, SRC);
  const paths = new Set();
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      if (statSync(abs).isDirectory()) walk(abs, `${prefix}${name}/`);
      else if (TOP_EXT.test(name)) paths.add(`${prefix}${name}`);
    }
  };
  walk(srcAbs, '');
  return paths;
}

/**
 * 把一份文件清单铺到目标目录；返回 { copied, skipped, removed, kept }。
 *
 * 陈旧副本的判定按**相对路径**而不是字节：真源里存在同名路径 ⇒ 目标里那份就是
 * 「真源的旧版本」或「本端不该要的那份」⇒ 清掉（字节可能与真源不同 —— 实测
 * mobile/web 那 4 个模型文件就是旧版本）。真源里**没有**这个路径 ⇒ 该文件来源不明
 * （可能是端自己的资源）⇒ **保留并报告**，误删就是坏端。
 */
function syncDir(files, targetDir) {
  const destAbs = join(ROOT, targetDir);
  mkdirSync(destAbs, { recursive: true });
  const want = new Map(files.map((f) => [f.rel, f.abs]));
  let copied = 0;
  let skipped = 0;
  for (const [rel, src] of want) {
    const dest = join(destAbs, rel);
    mkdirSync(dirname(dest), { recursive: true });
    if (existsSync(dest) && sha256(dest) === sha256(src)) {
      skipped += 1;
      continue;
    }
    copyFileSync(src, dest);
    copied += 1;
  }
  const srcPaths = sourcePaths();
  let removed = 0;
  const kept = [];
  const walkExisting = (dir, prefix) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      if (statSync(abs).isDirectory()) {
        walkExisting(abs, `${prefix}${name}/`);
        if (readdirSync(abs).length === 0) rmSync(abs, { recursive: true, force: true });
      } else if (!want.has(`${prefix}${name}`)) {
        if (srcPaths.has(`${prefix}${name}`)) {
          rmSync(abs, { force: true });
          removed += 1;
        } else {
          kept.push(`${prefix}${name}`);
        }
      }
    }
  };
  walkExisting(destAbs, '');
  return { copied, skipped, removed, kept };
}

function main() {
  const args = process.argv.slice(2);
  const only = (args.find((a) => a.startsWith('--target=')) || '').split('=')[1];
  const names = only ? [only] : Object.keys(TARGETS);
  for (const name of names) {
    if (!TARGETS[name]) {
      console.error(`[sync-pet-assets] 未知目标：${name}（可用：${Object.keys(TARGETS).join(', ')}）`);
      process.exit(2);
    }
  }

  let totalCopied = 0;
  let totalRemoved = 0;
  const lines = [];
  for (const name of names) {
    const target = TARGETS[name];
    const files = collectFiles(target.subset);
    const stats = syncDir(files, target.dir);
    totalCopied += stats.copied;
    totalRemoved += stats.removed;
    lines.push(
      `  ${name.padEnd(8)} ${target.dir}  文件 ${files.length}  复制 ${stats.copied}  已最新 ${stats.skipped}  清陈旧 ${stats.removed}`
    );
    if (stats.kept.length > 0) {
      lines.push(`           ⚠ 目标里有非真源来源的文件，已保留不动：${stats.kept.join('、')}`);
    }
    if (name === 'web') {
      const from = join(ROOT, SRC, WEB_FORTUNE.from);
      const to = join(ROOT, WEB_FORTUNE.to);
      if (!existsSync(from)) throw new Error(`真源缺失：${SRC}/${WEB_FORTUNE.from}`);
      mkdirSync(dirname(to), { recursive: true });
      if (existsSync(to) && sha256(to) === sha256(from)) {
        lines.push(`  ${'web'.padEnd(8)} ${WEB_FORTUNE.to}  已最新`);
      } else {
        copyFileSync(from, to);
        totalCopied += 1;
        lines.push(`  ${'web'.padEnd(8)} ${WEB_FORTUNE.to}  复制 1`);
      }
    }
  }
  console.log(`[sync-pet-assets] 真源 ${SRC}`);
  console.log(lines.join('\n'));
  console.log(`[sync-pet-assets] 完成 —— 复制 ${totalCopied}，清陈旧 ${totalRemoved}`);
}

try {
  main();
} catch (err) {
  console.error(`[sync-pet-assets] 失败：${err && err.message}`);
  process.exit(1);
}
