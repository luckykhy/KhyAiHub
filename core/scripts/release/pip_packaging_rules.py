#!/usr/bin/env python3
"""Single source of truth for pip packaging rules.

This module centralizes the include / exclude / required-path rules that were
previously duplicated across:

- ``MANIFEST.in`` (sdist source selection)
- ``setup.py`` (wheel bundled payload copy/prune logic)
- ``core/scripts/release/build-and-audit-pip-purity.sh`` (release-time auditing)

The goal is to keep the policy explicit and drift-resistant: packaging edits
should update this file first, then the generated manifest and audit consumers
pick up the same intent.
"""

from __future__ import annotations

from collections import OrderedDict


def _ordered_unique(items):
    return list(OrderedDict((item, None) for item in items).keys())


# Directories/files that MUST ship inside the sdist so the source release can
# rebuild the wheel and preserve the multi-language workshop.
SDIST_RECURSIVE_INCLUDES = _ordered_unique([
    "core/runtime/node/backend",
    # ai-backend hosts the user-gateway / proxy-subscription / marketplace /
    # plugins / workflow routers that core/runtime/node/backend's aiManagementServer
    # cross-requires via ../../../ai-backend/src/... . Omitting it made every
    # such daemon route 500 with "Cannot find module '../../../ai-backend/...'".
    "core/runtime/node/ai-backend",
    "core/runtime/substrate/platform/packages/shared",
    "core/runtime/substrate/platform/packages/moonbit-plugin-sdk",
    "docs",
    "core/delivery/extension",
    "web/ai-frontend",
    "core/delivery/channel/khyquant",
    # 品牌资产包：几何与配色单一真源 + 生成物。带进 sdist 是为了让「主标只有一个来源」
    # 这条约定在仓外也成立（`node core/scripts/brand/build-brand-assets.js` 可重跑）。
    "core/works/brand",
    "core/runtime/boot/kernel/src",
    "core/runtime/boot/kernel/boot",
    "core/runtime/boot/kernel/moonbit",
    "core/runtime/boot/kernel/userland",
    "core/runtime/boot/kernel/iso",
    "core/runtime/boot/kernel/vendor",
    "scripts",
])

SDIST_FILE_INCLUDES = _ordered_unique([
    "core/runtime/boot/kernel/Makefile",
    "core/runtime/boot/kernel/linker.ld",
    "core/runtime/boot/kernel/README.md",
    "core/runtime/substrate/platform/khy_platform/_resources/dev-constraints.txt",
    "core/runtime/substrate/platform/khy_platform/_resources/__init__.py",
    "core/runtime/substrate/platform/khy_platform/_resources/tray-icon.png",
    "core/runtime/substrate/platform/khy_platform/bundled/runtime/khy/bundle.mjs",
    "package-lock.json",
    "core/delivery/channel/khyquant/frontend/package-lock.json",
    "README.md",
    "AGENTS.md",
])

# Historical / generated / sensitive trees that must never enter the source
# distribution. Keep the list path-specific where broad basenames would delete
# required application source such as ``src/models`` or ``src/data``.
SDIST_PRUNE_DIRS = _ordered_unique([
    "core/delivery/extension/bridges/khy-trae-bridge/node_modules",
    "core/runtime/node/backend/node_modules",
    "core/runtime/node/backend/vendor",
    # Historical prepack output. Source snapshots are immutable Release payloads
    # and must never return to either pip artifact.
    "core/runtime/node/backend/_source",
    # ai-backend/node_modules is a dev symlink -> ../backend/node_modules;
    # without this prune, recursive-include would follow it and drag the entire
    # backend node_modules tree into the sdist.
    "core/runtime/node/ai-backend/node_modules",
    # khyosMarkdown's bridge, HTML shell, and OS integration ship in the sdist;
    # the 10.5 MB WYSIWYG vendor bundle is an immutable first-use payload.
    "core/delivery/extension/tools/khy-markdown/muya-embed/node_modules",
    "core/delivery/extension/tools/khy-markdown/vendor",
    "web/ai-frontend/node_modules",
    "core/runtime/node/backend/models",
    "core/runtime/node/backend/logs",
    "core/runtime/node/backend/temp",
    "core/runtime/node/backend/data",
    "core/runtime/node/backend/ml/models",
    "core/runtime/node/backend/ml/data",
    "core/runtime/substrate/platform/packages/shared/logs",
    "core/runtime/substrate/platform/packages/shared/node_modules",
    "core/runtime/substrate/platform/packages/shared/vendor",
    "core/delivery/channel/khyquant/frontend/node_modules",
    "core/delivery/channel/khyquant/frontend/android",
    "core/delivery/channel/khyquant/frontend/android-sdk",
    "core/delivery/channel/khyquant/ml/models",
    "core/delivery/channel/khyquant/ml/data",
    "core/delivery/channel/khyquant/khy_quant/bundled",
    ".tmp",
    "dist",
    # ``prune dist`` above only matches the REPOSITORY-ROOT dist/. Nested frontend
    # build outputs are gitignored (web/ai-frontend/.gitignore:11, .gitignore:9)
    # with zero git-tracked files, but MANIFEST.in walks the WORKING TREE, so
    # ``recursive-include web/ai-frontend *`` drags a local ``npm run build``
    # result into the sdist. That leaked ~24 MB, including a THIRD byte-identical
    # copy of the muya bundle (dist/vendor/khyos-muya.{js,css}, 10.52 MB) on top
    # of the SSOT and the public/ mirror below. Both trees regenerate from source
    # via each frontend's build script, so they are pure derivatives.
    "web/ai-frontend/dist",
    "core/delivery/channel/khyquant/frontend/dist",
    # Build-time mirror of core/delivery/extension/tools/khy-markdown/vendor/ produced by
    # web/ai-frontend/core/scripts/sync-md-vendor.mjs (srcDir -> public/vendor).
    # Verified byte-identical to the SSOT, so shipping it doubles 10.52 MB for
    # nothing; the sync script recreates it during the frontend build.
    "web/ai-frontend/public/vendor",
    # Local reference material: 23.77 MB across 40 files with ZERO runtime
    # consumers (only .gitignore:107, .dockerignore:48, two generated nav cards
    # in docs/index.html, and the generated docs/19_资产/site/nav-data.js reference
    # it). Already gitignored, so it is never part of a clean checkout. Its mass
    # is a nested .git/objects/pack (11.82 MB / 25 files) plus a single 11.59 MB
    # 测试视频.mp4 — neither is reachable from any code path.
    "docs/_ref",
    # Test trees. Directory-level prunes cover fixtures, helpers and snapshots
    # that GLOBAL_EXCLUDES' *.test.* globs cannot match by basename. Tests are a
    # development artifact: the sdist exists to rebuild the wheel, and the wheel
    # is a single esbuild bundle that never reads them.
    "core/runtime/node/backend/tests",
    "core/runtime/node/backend/test",
    "core/scripts/tests",
    "core/runtime/node/ai-backend/test",
    "core/delivery/channel/khyquant/tests",
    "core/runtime/substrate/platform/packages/shared/tests",
    "core/delivery/extension/tools/khy-markdown/test",
    "web/ai-frontend/test",
    "core/runtime/boot/kernel/build",
    "core/runtime/boot/kernel/iso/output",
    "core/runtime/substrate/platform/packages/moonbit-plugin-sdk/node_modules",
    "core/runtime/substrate/platform/packages/moonbit-plugin-sdk/target",
    "core/runtime/substrate/platform/packages/moonbit-plugin-sdk/_build",
    "core/runtime/node/backend/wasm-chain/_build",
    "core/runtime/node/backend/wasm-context/_build",
    "core/runtime/node/backend/wasm-indicators/_build",
    "core/runtime/boot/kernel/moonbit/_build",
    "terminal/bin/llama-cpp",
    "terminal/bin/ollama-runner",
    # ── Local RUNTIME STATE. Not a size problem, a correctness one. ──────────
    # Both .khy trees are this machine's own generated state (storageRoots.js
    # writes them), untracked, and reachable by ``recursive-include
    # core/runtime/node/backend *``. The 1.1.11 sdist therefore shipped one developer's
    # heal-audit.jsonl (523.7 KB of local self-heal history) to every user, and
    # core/runtime/node/backend/src/.khy carries a khyquant SQLite database that only
    # escaped because ``*.db`` happens to be excluded below.
    "core/runtime/node/backend/.khy",
    "core/runtime/node/backend/src/.khy",
    # Windows PowerShell 模块分析缓存（Microsoft/Windows/PowerShell/…）。本机
    # PowerShell 首次解析模块时生成，.gitignore 未覆盖但零跟踪、任何克隆都没有。
    "core/runtime/node/backend/Microsoft",
    # 本机运行时状态误落 backend 树内（storageRoots 一次 cwd 相对解析的产物，
    # .gitignore:387 已覆盖 core/runtime/node/backend/works/）。与上面的 .khy 同族：
    # sdist 不许携带任何一台机器的 state——本次实测它把 delegation-gate.jsonl
    # 带进了 1.2.2 的 sdist。
    "core/runtime/node/backend/works",
    # core/works/brand 进 sdist 是为品牌资产（几何/配色单一真源 + 生成物，见上面
    # SDIST_RECURSIVE_INCLUDES 的注释）；其下 khyos-desktop 的 node_modules 是
    # 桌面应用自己的开发依赖（puppeteer / esbuild / bare-* 等 4713 个文件），
    # 与品牌资产无关，且 AUDIT_FORBIDDEN_DIRS 本就禁 node_modules 进任何 pip
    # 产物。缺这条 prune 时 1.2.2 的 sdist 审计报 1233 个越界文件、其中 1193
    # 个来自这棵树。
    "core/works/brand/khyos-desktop/node_modules",
    # 品牌短片管线的渲染输出（out/_before、out/_after 帧序列 + out/contact-*.png
    # 联系表）：220 个文件 / 242.6 MB，.gitignore:381 覆盖、git 零跟踪，由
    # khyos-desktop/core/scripts/ 下的 capture/assemble/jumpcut 重建。sdist 不许携带
    # 仓库里没有的文件——这是 1.2.2 审计剩余 54 个越界的主体。
    "core/works/brand/khyos-desktop/out",
    # Output directories of the criterion verification scripts
    # (verify-criterion-*.js). Written on the developer's machine when those
    # scripts run; the scripts recreate them on demand.
    "core/runtime/node/backend/test-data-criterion-1",
    "core/runtime/node/backend/test-data-criterion-2",
    # Test/coverage OUTPUT trees written on the dev machine by `npm run cover-unit`
    # and the quality-gate probes (c8/jest emit clover.xml + lcov.info under
    # coverage/ and .cache/quality-gate/probe*/). They are regenerated on every test
    # run, gitignored, and a fresh clone has neither — the sdist must not ship one
    # developer's report. Directory ``prune``, not ``exclude``: exclude is a no-op on
    # directories (same lesson as the .cursor entry below), and the post-build
    # allowlist audit rejects *.xml / *.info suffixes anyway.
    "core/runtime/node/backend/coverage",
    "core/runtime/node/backend/.cache",
    # Editor recommendations for whoever opens the frontend locally. Gitignored,
    # zero runtime consumers, and pure noise in a source release.
    "web/ai-frontend/.vscode",
    # Local Cursor rule files under the backend (a single .mdc today). Same
    # reasoning as web/ai-frontend/.vscode — untracked tool configuration that a
    # fresh clone does not have, so shipping it would make the sdist contain
    # files the repository does not. Pruned as a directory: ``exclude`` is a
    # no-op on directories, which is why the first attempt at this fix left the
    # .mdc in the sdist while reporting nothing wrong.
    "core/runtime/node/backend/.cursor",
])

SDIST_EXCLUDES = _ordered_unique([
    "docs/INTERNAL_CREDENTIALS.md",
    # Regenerable build product, 3.12 MB — the single largest non-bundle member
    # of every sdist so far. .gitignore's "可再生构建产物" section already keeps it
    # out of git, but MANIFEST.in walks the WORKING TREE, so a release built on a
    # machine that had run `npm run docs:mermaid` shipped it anyway. The generator
    # (core/scripts/docs/mermaid-embed/) stays in the sdist, so an sdist consumer
    # regenerates it with: npm run docs:mermaid
    "docs/19_资产/site/mermaid.min.js",
    # Defense-in-depth: exact ``.env`` paths pruned from the sdist even though
    # .gitignore already blocks them and GLOBAL_EXCLUDES ``.env.*`` covers suffixed
    # variants. Forest layout keeps real dev credentials under both the service root
    # (core/runtime/node/.env) and the backend (core/runtime/node/backend/.env); the legacy ``backend/.env``
    # stays listed so a pre-forest checkout can never regress. Users configure via real
    # env vars / docs, never a shipped file.
    "core/runtime/node/backend/.env",
    "core/runtime/node/.env",
    "backend/.env",
    ".env",
    # The second, drifted copy of the regenerable mermaid bundle. The exclude
    # above was written when the generator wrote docs/19_资产/site/mermaid.min.js;
    # a later run also produced docs/19_资产/mermaid.min.js (3.12 MB, untracked),
    # which MANIFEST.in's working-tree walk then swept in. Both paths are listed
    # so the leak cannot come back through either location. Regenerate with:
    # npm run docs:mermaid
    "docs/19_资产/mermaid.min.js",
    # Frontend build log + coverage report. Outputs of `npm run build` and
    # `npm run test:coverage` in web/ai-frontend, written on whichever machine
    # last ran them, gitignored, and — like web/ai-frontend/.vscode below —
    # pure noise in a source release.
    "web/ai-frontend/build-bg.log",
    "web/ai-frontend/coverage/coverage-final.json",
    # JVM scratch files from a Kotlin/Java experiment. Committed by accident and
    # tracked since, so they are in every fresh clone — but a compiled .class and
    # its throwaway .java source are not part of this project's source release.
    "core/runtime/node/backend/TmpKoh.class",
    "core/runtime/node/backend/TmpKoh.java",
    # 0-byte files whose names (`m[0])`, `m[1])`, `x[1])`) are artifacts of an
    # unquoted shell redirect, not of any intentional path. Handled by the
    # GLOBAL_EXCLUDES ``*[[]*`` entry below, which is where the escaped-bracket
    # form belongs — a path-specific ``exclude`` here cannot match them.
    # Excluded rather than deleted: LAYOUT-004 says tracked files are not
    # housekeeping targets, so their removal from the repository is a maintainer
    # decision, not a release-build side effect.
    # 5.15 MB git-stash dump kept under docs/11_报告/历史/. It is archival input
    # for the history report, not workshop source, and it is 5x the single-file
    # ceiling that exists to stop exactly this kind of blob from bloating every
    # download of the source release.
    "docs/11_报告/历史/stash_patch.txt",
    # Local AI-tool configuration (Cline rule file). Untracked, absent from a fresh
    # clone, and re-created by the tool itself — the same reasoning that excluded
    # web/ai-frontend/.vscode. The Cursor directory in the same tree is handled
    # by SDIST_PRUNE_DIRS. Shipping these would make the sdist contain files the
    # repository does not.
    "core/runtime/node/backend/.clinerules",
])

SDIST_RECURSIVE_EXCLUDES = [
    # *.db-shm / *.db-wal are SQLite's sidecars for an open write-ahead log. The
    # ``*.db`` entry has always dropped the databases themselves, so the sidecars
    # shipped alone: 64 KB of a half-written transaction log from whoever last ran
    # the WAL verification scripts, describing a database that is not there.
    # *.ast / *.typedtree are moon's per-module build intermediates under
    # wasm-*/; the .mbt sources they derive from ship, so `moon build` recreates
    # them.
    ("core/runtime/node/backend", [
        "*.db", "*.db-shm", "*.db-wal",
        "*.sqlite", "*.sqlite-shm", "*.sqlite-wal", "*.sqlite3",
        "*.joblib", "*.log", "*.pyc",
        "*.ast", "*.typedtree",
        # 冒烟测试输入与本地台账散文件（smoke_in.tmp.jsonl 等）。无任何
        # REQUIRED_SDIST_PATHS 依赖 .jsonl；backend/works 下的同后缀文件由
        # SDIST_PRUNE_DIRS 整树 prune，这条兜住树内其余位置的同类散兵。
        "*.jsonl",
    ]),
    # Internal-only operations material must not travel in a PUBLIC release.
    # The pattern (rather than the exact path) is deliberate: MANIFEST.in splits
    # every directive on whitespace, and this file's real basename
    # ("[OPS-MAN-066] khyos进化提示词手册-1000条.md", 594 KB) contains a space,
    # so no ``exclude``/``global-exclude`` line can name it literally.
    ("docs/07_OPS_运维", ["*进化提示词手册*"]),
    ("core/runtime/boot/kernel", ["*.o", "*.bin", "*.elf", "*.efi", "*.iso", "*.img"]),
    ("core/runtime/substrate/platform/packages/moonbit-plugin-sdk", ["*.wasm"]),
    # The three docs/**/*.pdf are rendered exports of their OPS-MAN .md sources.
    # Their .html siblings used to be handled here too; that rule is now the
    # ``*.html`` global-exclude plus SDIST_FINAL_INCLUDES, because the same
    # generator writes derivatives outside docs/ as well.
    ("docs", ["*.pdf"]),
]

GLOBAL_EXCLUDES = _ordered_unique([
    "*.iso",
    "*.img",
    "*.gguf",
    "*.safetensors",
    "*.so",
    "*.so.*",
    "*.dylib",
    "*.bin",
    "*.onnx",
    "*.pt",
    "*.pth",
    "*.h5",
    "*.pkl",
    "*.pyc",
    # Node --cpu-profile 的性能剖析输出（repl.cpuprofile / status.cpuprofile 等）
    # 与编辑器或手工留下的备份（*.bak-20261009-fix 形态）。两类都已 gitignore
    # （.gitignore:394/405），来源发布永不需要，且散落在被 recursive-include 的
    # 源树里——1.2.2 的 sdist 审计实测各命中 3 处 / 2 处。
    "*.cpuprofile",
    "*.bak-*",
    # Test files scattered outside the pruned test trees (e.g. the nested
    # src/**/__tests__/ directories, which sit at arbitrary depth and therefore
    # cannot be reached by a path-specific ``prune``). Basename globs catch all
    # 2164 of them (12.90 MB) wherever they live. Same rationale as the test-tree
    # prunes: the wheel is a single esbuild bundle that never reads a test file.
    # *.spec.* matches nothing in-tree today and is defense-in-depth against a
    # future convention change.
    "*.test.js",
    "*.test.cjs",
    "*.test.mjs",
    "*.test.jsx",
    "*.spec.js",
    "*.spec.cjs",
    "*.spec.mjs",
    "*.spec.jsx",
    # Video assets: no rule covered these before, so a single 11.59 MB
    # 测试视频.mp4 under docs/_ref/ shipped in every sdist. The docs/_ref prune
    # removes that specific file; these globs keep any future stray recording out
    # regardless of where it lands. No runtime code path reads video.
    "*.mp4",
    "*.mov",
    "*.webm",
    # Security defense-in-depth for the sdist: never global-include private
    # keys / certs / stray rar archives. Zero such files exist in-tree today.
    "*.key",
    "*.pem",
    "*.rar",
    # Environment files must NEVER travel in the source distribution. Broad
    # recursive includes can pick them up at any depth, so exclude both the exact
    # basename and every suffixed variant globally.
    ".env",
    ".env.*",
    # Pre-rendered doc-site OUTPUT. 152 files / 2.03 MB in the 1.1.11 sdist, of
    # which 147 are build_docs_site.js derivatives of an adjacent .md — verified
    # by comparing the member list against its own .md siblings. Nothing reads
    # them (docs-site.js reads .md), and `khy docs:build` regenerates the whole
    # offline site from the .md sources that stay. The rule is global rather than
    # ``recursive-exclude docs`` because 132 of the derivatives sit under
    # core/runtime/node/backend/src/{skills,data}/ next to the prompt.md / SKILL.md that
    # the skill loader actually reads. The 5 files that are NOT derivatives are
    # real HTML entry points and come back via SDIST_FINAL_INCLUDES.
    "*.html",
    # Per-machine hydration markers written by the bootstrap/self-heal paths
    # (.khy_quant_bootstrapped, .khy_version_stamp, …). All 7 are untracked local
    # state, and shipping a PRE-SET marker is worse than shipping bulk: a fresh
    # install reads it, concludes bootstrap already ran, and lands in the
    # splitbrain state that hydrationHealth.js exists to diagnose.
    ".khy_*",
    # npm pack leftovers. core/runtime/node/backend/pack/khy-os-khy-os-1.2.3.tgz is a
    # 3-byte placeholder with zero references in the tree; a real one would be a
    # packaged copy of the package being packaged.
    "*.tgz",
    # SQLite write-ahead sidecars, anywhere. The core/runtime/node/backend recursive
    # exclude covers today's occurrences; this keeps a future one out of any tree.
    "*.db-shm",
    "*.db-wal",
    # Any basename containing a literal ``[``. In this tree that character only
    # appears in names produced by an unquoted glob in a shell redirect —
    # core/runtime/node/backend/m[0]), core/runtime/node/backend/m[1]) (both 0 bytes, committed by
    # accident) and src/cli/x[1]) (untracked). No intentional path here contains
    # one, so the whole class is excluded rather than the three files: a
    # path-specific ``exclude core/runtime/node/backend/m[0])`` does NOT work, because
    # MANIFEST.in reads ``[0]`` as a character class and the pattern then matches
    # ``m0)`` — the literal filename silently survives. ``[[]`` is the escaped
    # form that matches a literal bracket.
    "*[[]*",
])

# Re-added AFTER every exclusion above. MANIFEST.in applies its directives in
# order, so a trailing ``include`` is the only way to keep a file that an earlier
# broad rule kills. These are the five *.html files in the tree that are NOT
# doc-site derivatives — real HTML entry points with no .md sibling:
# three Vite/PWA shells, one ML test page, and the Markdown workbench shell.
# HOW-TO-EXTEND: add a path here only if it is a genuine runtime document; if it
# has an adjacent .md it is a generated derivative and must stay excluded.
SDIST_FINAL_INCLUDES = _ordered_unique([
    "web/ai-frontend/index.html",
    "core/delivery/channel/khyquant/frontend/index.html",
    "core/delivery/channel/khyquant/frontend/ml-test.html",
    "core/delivery/channel/khyquant/frontend/public/offline.html",
    "core/delivery/extension/tools/khy-markdown/khyosMarkdown.html",
])

# Wheel build copy/prune rules used by ``setup.py``.
BASE_COPY_PAYLOADS = [
    ("core/runtime/node/backend", "core/runtime/node/backend"),
    # ai-backend must sit beside core/runtime/node/backend in the bundle so the daemon's
    # ../../../ai-backend/src/... cross-requires resolve. Its bare npm deps +
    # @khy/shared are resolved at runtime via a NODE_PATH fallback to
    # bundled/core/runtime/node/backend/node_modules (see aiBackendModuleResolve.js);
    # COPY_EXCLUDE_PATTERNS ("node_modules") skips the dev symlink here.
    ("core/runtime/node/ai-backend", "core/runtime/node/ai-backend"),
    ("docs", "docs"),
    ("core/runtime/boot/kernel/alpine", "alpine"),
    # Full root core/scripts/ tree (workshop completeness, consistent with core/runtime/boot/kernel/
    # moonbit/khyquant source shipping). Ships guard cores (core/scripts/lib/*),
    # install/portable/khytogo/docs/ci helpers. (The Docker ISO build moved to
    # core/delivery/extension/scripts/khy-alpine-iso in the 2026-08-19 extension import and
    # ships via the extensions payload below.) core/scripts/lib/* is *runtime-referenced*: selfRepair/primitives.js
    # does require('../../../../../core/scripts/lib/leafContractGuard') which resolves
    # to bundled/core/scripts/lib in the installed layout — shipping it enables the
    # self-repair guard cores in a pip install instead of the null fail-soft.
    # __pycache__/*.pyc/node_modules are stripped by COPY_EXCLUDE_PATTERNS; the
    # tree carries no data/models/node_modules so no source is at risk.
    ("scripts", "scripts"),
    # Built-in extensions ([DESIGN-TOOL-002] 拓展契约). khy-markdown carries the
    # khyosMarkdown shell + bridge + OS registration; its vendor/ subtree is
    # excluded by SDIST_PRUNE_DIRS and provisioned from the immutable Release.
    # Shipping the whole tree (not just one extension) is what makes the repo
    # extension root <appRoot>/core/delivery/extension/ exist in an installed layout at all.
    ("core/delivery/extension", "core/delivery/extension"),
]

ROOT_DOCS = ["README.md", "AGENTS.md"]

PACKAGE_RESOURCE_INCLUDES = {
    "khy_platform": [
        "_resources/dev-constraints.txt",
        "_resources/tray-icon.png",
        "bundled/runtime/khy/bundle.mjs",
    ],
}

# Generic basename ignores for ``shutil.ignore_patterns``. Keep this list free
# of broad names like ``data`` / ``models`` / ``ml`` that would match required
# source directories at any depth.
COPY_EXCLUDE_PATTERNS = _ordered_unique([
    "node_modules",
    "__pycache__",
    "_build",
    "target",
    ".env",
    ".env.local",
    ".env.*",
    "logs",
    "temp",
    ".DS_Store",
    "Thumbs.db",
    "*.pyc",
    "*.db",
    "*.sqlite",
    "*.sqlite3",
    "*.joblib",
    "*.log",
    "*.iso",
    "*.img",
    "*.gguf",
    "*.safetensors",
    "*.bin",
    "*.onnx",
    "*.pt",
    "*.pth",
    "*.h5",
    "*.pkl",
    "android",
    "android-sdk",
    "INTERNAL_CREDENTIALS*",
    "NUL",
    "*.so",
    "*.so.*",
    "*.dylib",
    # Security defense-in-depth: private keys / certs must never enter the
    # bundled runtime copy. .gitignore + the git-archive snapshot already drop
    # them; this covers the setup.py copytree path too. Zero legit *.key/*.pem
    # exist in the source tree, so nothing legitimate is lost.
    "*.key",
    "*.pem",
    # Runtime data + stray archives that are cruft, never source. *.zip is
    # intentionally NOT excluded — core/runtime/node/ai-backend ships a legit test
    # fixture (test/fixtures/coze/sample-linear.zip).
    "*.rar",
    ".khy",
    # khy-Trajectory 是 2026-11-19 裁决拆除的可见别名；留条目兜底存量 junction 不进包。
    "khy-Trajectory",
    "sessions.db*",
    "*.db-shm",
    "*.db-wal",
])

POST_COPY_PRUNE_BASENAMES = _ordered_unique([
    "node_modules",
    "__pycache__",
    "_build",
    "target",
    "logs",
    "temp",
    ".git",
    "android",
    "android-sdk",
    ".tmp",
    ".pytest_cache",
    "llama-cpp",
    "ollama-runner",
    # Local runtime scratch that must never travel in the bundle.
    ".khy",
    # 同上：2026-11-19 已拆除的可见别名，留条目兜底存量 junction 不进 bundle。
    "khy-Trajectory",
])

TOPLEVEL_DATA_PRUNE_TARGETS = ["data"]
TOPLEVEL_WEIGHT_PRUNE_TARGETS = ["models", "ml/models", "ml/data"]

# Pre-rendered doc-site OUTPUTS stripped from the wheel's bundled/docs/ copy.
# Mirrors the SDIST_RECURSIVE_EXCLUDES ("docs", ["*.html", "*.pdf"]) rule so both
# channels ship the .md sources + generator + _assets (regenerable) but not the
# ~11.8 MB/version of derived .html / .pdf. Scoped to the bundled docs subtree by
# the caller, never applied to runtime HTML elsewhere in the bundle.
DOCS_DERIVATIVE_SUFFIXES = _ordered_unique([
    ".html",
    ".pdf",
])

KERNEL_COPY_EXTRA_EXCLUDES = _ordered_unique([
    "build",
    "_build",
    "target",
    "*.o",
    "*.bin",
    "*.elf",
    "*.efi",
    "*.iso",
    "*.img",
    "*.lock",
])

MOONBIT_COPY_EXTRA_EXCLUDES = _ordered_unique([
    "target",
    "*.wasm",
])

# Release audit rules.
AUDIT_FORBIDDEN_DIRS = _ordered_unique([
    "node_modules",
    "bower_components",
    ".pnpm-store",
    "site-packages",
    ".venv",
    "venv",
    ".tox",
    "jspm_packages",
    "_build",
    "target",
])

AUDIT_FORBIDDEN_FILE_GLOBS = _ordered_unique([
    "*.o",
    "*.bin",
    "*.elf",
    "*.efi",
    "*.iso",
    "*.img",
    "*.so",
    "*.dylib",
    "*.gguf",
    "*.safetensors",
    # Stray archives and encrypted payloads must never land in install artifacts.
    # First-use payloads live on the immutable GitHub Release instead.
    # *.zip is intentionally NOT forbidden — core/runtime/node/ai-backend ships a legit
    # test fixture (test/fixtures/coze/sample-linear.zip).
    "*.rar",
    "*.tar.gz",
    "*.enc",
    # Environment files are secret carriers — the audit must FAIL the build if any
    # ``.env`` / ``.env.<suffix>`` lands in the shipped artifacts (this net once
    # missed a stray ``.env.broken-*`` backup with a real JWT_SECRET in the sdist).
    # ``.env.example`` templates are pruned upstream by GLOBAL_EXCLUDES, so a hit
    # here means a real environment file slipped through — always a hard stop.
    ".env",
    ".env.*",
])

# Directory-wide audit exemptions are intentionally empty. On-demand payloads
# live outside pip artifacts, so an encrypted/archive hit is always actionable.
AUDIT_FORBIDDEN_FILE_EXEMPT_DIRS = _ordered_unique([])

# Metadata cross-package contamination rules (root cause of the "1.8.0" version
# confusion): khy-os must never declare a runtime/extra dependency on the
# unrelated khy-quant package family, nor advertise itself as financial/quant
# software. These are matched (case-insensitively) against ``Requires-Dist`` and
# ``Classifier`` lines of the built METADATA / PKG-INFO. Any hit fails the audit
# so a contaminated build can never be published.
#
# HOW-TO-EXTEND: add a new forbidden dependency-name substring to
# ``AUDIT_FORBIDDEN_REQUIRES_SUBSTRINGS`` or a forbidden classifier substring to
# ``AUDIT_FORBIDDEN_CLASSIFIER_SUBSTRINGS``. Keep them specific — broad terms
# like "os" would false-positive on legitimate deps.
AUDIT_FORBIDDEN_REQUIRES_SUBSTRINGS = _ordered_unique([
    "khy-quant",
    "khy_quant",
])

AUDIT_FORBIDDEN_CLASSIFIER_SUBSTRINGS = _ordered_unique([
    "financial",
    "investment",
])

# ─────────────────────────────────────────────────────────────────────────────
# Post-build sdist ALLOWLIST.
#
# Everything above is a *denylist*: broad recursive-includes followed by prune /
# exclude / global-exclude. That shape leaks by construction — a file class
# nobody thought of is included by default, and the leak is only discovered by
# reading a shipped tarball. Every leak fixed above (a developer's heal-audit
# log, seven hydration markers, SQLite sidecars, a 3.12 MB regenerable mermaid
# bundle, an internal 594 KB prompt handbook) had shipped in every release since
# it appeared.
#
# So the release build asserts the inverse afterwards: list the members of the
# finished sdist and fail the build on anything this allowlist does not name.
# A new file class now needs a deliberate entry here, which is a code review
# instead of a silent inclusion.
#
# A member passes if ANY of these holds:
#   1. its basename matches SDIST_ALLOWED_BASENAMES (dotfiles, Dockerfile, …)
#   2. its lowercased suffix is in SDIST_ALLOWED_SUFFIXES
#   3. its path matches SDIST_ALLOWED_PATHS or is in SDIST_FINAL_INCLUDES
# and, independently, it is under SDIST_MAX_FILE_BYTES unless named in
# SDIST_LARGE_FILE_PATHS.
#
# KNOWN LIMITATION, stated so nobody trusts this further than it goes: a
# suffix-based allowlist cannot tell a public design doc from an internal one —
# both are ``.md``. The 1000-条 handbook is kept out by an explicit exclude, not
# by this check. The size ceiling is the partial backstop: it catches the class
# by its symptom (an unusually fat text file) rather than by its meaning.
SDIST_ALLOWED_SUFFIXES = frozenset([
    # Source
    ".js", ".mjs", ".cjs", ".ts", ".vue", ".py", ".c", ".h", ".asm", ".go",
    ".cs", ".mbt", ".mbti", ".sql",
    # Rust source of the first-party Tauri desktop extension
    # (core/delivery/extension/scripts/khy-desktop-rd/openflux/). Its Cargo.toml, package.json
    # and README already ship; without .rs the sdist carried a manifest whose
    # lib.rs was missing, i.e. a crate that cannot be built from the release.
    ".rs",
    # Config / manifests / lock files
    ".json", ".toml", ".yaml", ".yml", ".cfg", ".conf", ".in", ".ld", ".pkg",
    ".npmrc",
    # Scripts (every shell the launchers support: POSIX, PowerShell, cmd,
    # double-clickable macOS .command, legacy Windows .vbs)
    ".sh", ".ps1", ".bat", ".cmd", ".command", ".vbs",
    # Docs and plain text
    ".md", ".txt",
    # Styles and UI assets that ship with the frontends
    ".css", ".scss", ".svg", ".png", ".jpg", ".ico",
])

# fnmatch patterns for files with no suffix to judge.
SDIST_ALLOWED_BASENAMES = _ordered_unique([
    ".gitignore",
    ".npmignore",
    ".npmrc",
    ".prettierrc",
    ".prettierignore",
    # git 身份映射表（docs/.mailmap）与前端 docker 构建上下文控制
    # （core/delivery/channel/khyquant/frontend/.dockerignore）：均为 git 跟踪的
    # 仓库文件，无后缀，来源发布随树携带。
    ".mailmap",
    ".dockerignore",
    # khy-amoon 桥接 phone 客户端的版本戳（assets/phone/VERSION，27 字节），
    # 桥接安装时读它判定要不要更新本地副本。
    "VERSION",
    "Dockerfile*",
    "Makefile",
    "LICENSE",
    # setuptools sdist metadata.
    "PKG-INFO",
    # bin/ shims installed on PATH; extensionless by POSIX convention.
    "khy-os",
    "khy-os-backend",
    "khy-os-console",
    "khyosmarkdown",
])

# fnmatch patterns for individual files that break the suffix rules on purpose.
# Each needs a reason, because each is a hole in the policy above.
SDIST_ALLOWED_PATHS = _ordered_unique([
    # 4.6 KB PE launcher for the Markdown workbench on Windows, tracked in git
    # alongside the KhyosMarkdown.cs it was built from. Small enough that the
    # "never ship prebuilt binaries" rule is about provenance, not weight —
    # keeping it means the workbench has a double-clickable entry on a fresh
    # install; the .cs source ships next to it either way.
    "core/delivery/extension/tools/khy-markdown/KhyosMarkdown.exe",
    # 8 KB packaged VS Code / Trae extension. The bridge installs itself from
    # this file; without it the IDE bridge has nothing to hand the editor.
    # Pattern rather than exact path so a version bump does not fail the build.
    "core/delivery/extension/bridges/khy-trae-bridge/*.vsix",
    # 41-byte hand-written wasm module exporting `add`, served by the frontend's
    # wasm demo page. Not a compiled payload — it IS the demo.
    "core/delivery/channel/khyquant/frontend/public/wasm/*.wasm",
    # khy-amoon 桥接的 phone 客户端脚本（#!/system/bin/sh，10.9 KB，git 跟踪）。
    # 桥接把手机侧 shell 客户端装到设备上，assets/phone/ 与 phone/ 两份是同一
    # 客户端的源与安装副本，缺任一份桥接的手机通道就装不起客户端。
    "core/delivery/extension/bridges/khy-amoon-bridge/assets/phone/kb",
    "core/delivery/extension/bridges/khy-amoon-bridge/phone/kb",
    # 桌宠 3D 模型（glTF Binary，各约 1.15 MB）。web 前端 public/brand/pet/
    # 下的运行时资产，页面直接 fetch；同时进 SDIST_LARGE_FILE_PATHS 豁免单文件
    # 1 MB 上限——超过上限是因为它们是生成物资产，不是漏网的二进制垃圾。
    # core/works/brand/pet/models/ 是同一批模型的 SSOT 副本（git 跟踪，前端 public/
    # 那份由品牌构建同步），两条模式分别放行源与派生物。
    "web/ai-frontend/public/brand/pet/models/*.glb",
    "core/works/brand/pet/models/*.glb",
])

# Single-file size ceiling. Nothing in a source release should be a megabyte of
# one file except the deliberate offline runtime bundle: at the 1.1.11 baseline
# the next largest member was package-lock.json at 795 KB, so this leaves real
# headroom while still tripping on the next generated blob that wanders in.
SDIST_MAX_FILE_BYTES = 1 * 1024 * 1024

SDIST_LARGE_FILE_PATHS = _ordered_unique([
    # The entire offline pip runtime, ~17 MB. See core/scripts/release/
    # assemble-pip-runtime.js: this bundle is the reason `pip install khy-os`
    # works with no network and no npm, so it is load-bearing, not overhead.
    "core/runtime/substrate/platform/khy_platform/bundled/runtime/khy/bundle.mjs",
    # 桌宠 3D 模型，与 SDIST_ALLOWED_PATHS 同路径；生成物资产，见那里的理由。
    "web/ai-frontend/public/brand/pet/models/*.glb",
    "core/works/brand/pet/models/*.glb",
    # 写实款桌宠的 turntable 预览图（1.03 / 1.08 MB，贴顶超限）。与 glb 同源的
    # 品牌生成物，前端 public/ 下另有一份同内容副本随前端树携带。
    "core/works/brand/pet/models/*-turntable.png",
])


def sdist_allowlist_violations(members):
    """Return ``[(relpath, reason), …]`` for sdist members the allowlist rejects.

    ``members`` is an iterable of ``(relpath, size_bytes)`` where ``relpath`` is
    POSIX-style and relative to the sdist root (the ``khy_os-<version>/`` prefix
    already stripped). Pure function: no IO, no globals mutated, so both the
    release audit and the unit test can call it.
    """
    import fnmatch
    import posixpath

    allowed_paths = list(SDIST_ALLOWED_PATHS) + list(SDIST_FINAL_INCLUDES)
    violations = []
    for relpath, size in members:
        basename = posixpath.basename(relpath)
        suffix = posixpath.splitext(basename)[1].lower()
        named = any(fnmatch.fnmatch(relpath, pattern) for pattern in allowed_paths)
        if not named:
            if any(fnmatch.fnmatch(basename, pattern) for pattern in SDIST_ALLOWED_BASENAMES):
                pass
            elif suffix in SDIST_ALLOWED_SUFFIXES:
                pass
            elif suffix:
                violations.append((relpath, f"suffix '{suffix}' is not on the sdist allowlist"))
                continue
            else:
                violations.append((relpath, "extensionless basename is not on the sdist allowlist"))
                continue
        if size > SDIST_MAX_FILE_BYTES and not any(
            fnmatch.fnmatch(relpath, pattern) for pattern in SDIST_LARGE_FILE_PATHS
        ):
            violations.append((
                relpath,
                f"{size / 1048576:.2f} MB exceeds the "
                f"{SDIST_MAX_FILE_BYTES / 1048576:.1f} MB single-file ceiling",
            ))
    return violations


REQUIRED_SDIST_PATHS = _ordered_unique([
    "core/runtime/boot/kernel/Makefile",
    "core/runtime/boot/kernel/src",
    "core/runtime/boot/kernel/boot",
    "core/runtime/boot/kernel/iso/boot/grub/grub.cfg",
    "core/runtime/boot/kernel/iso/boot/limine/limine.conf",
    "core/runtime/boot/kernel/vendor/moonbit/moonbit_gen.c",
    "core/runtime/boot/kernel/vendor/moonbit/runtime.c",
    "core/runtime/boot/kernel/vendor/moonbit/include/moonbit.h",
    "core/runtime/substrate/platform/khy_platform/_resources/dev-constraints.txt",
    "core/runtime/substrate/platform/khy_platform/_resources/__init__.py",
    "core/scripts/release/pip_packaging_rules.py",
    "core/scripts/release/render_manifest.py",
    "core/scripts/lib/leafContractGuard.js",
    # Launch floor: the exact script the pip launcher execs (cli.py:2304 ->
    # <bundle>/terminal/bin/khy.js; missing -> fatal exit at cli.py:2307).
    # npm has always pinned both; pip historically pinned models/auth/main but not
    # the entrypoint it launches itself. An sdist that drops either now fails the
    # release audit instead of installing dead on a fresh machine.
    "terminal/bin/khy.js",
    # bin/khy.js:442 & server.js:54 require('./package.json') at top-level boot
    # (read version); dropping it crashes boot with Cannot find module. Pin it.
    "core/runtime/node/backend/package.json",
    "core/runtime/node/backend/server.js",
    "core/runtime/node/backend/src/models/index.js",
    # Drift guard for the exact file whose absence 500'd every proxy/user-gateway
    # route on bundled installs. If ai-backend ever drops out of packaging again,
    # the release audit fails here instead of shipping a broken wheel.
    "core/runtime/node/ai-backend/src/middleware/auth.js",
    "web/ai-frontend/src/main.js",
    "core/delivery/channel/khyquant/frontend/src/main.js",
    "core/runtime/substrate/platform/khy_platform/bundled/runtime/khy/bundle.mjs",
])

REQUIRED_WHEEL_PATHS = _ordered_unique([
    "khy_platform/__init__.py",
    "khy_platform/cli.py",
    "khy_platform/_resources/dev-constraints.txt",
    "khy_platform/_resources/tray-icon.png",
    "khy_platform/bundled/runtime/khy/bundle.mjs",
])


def render_manifest() -> str:
    """Render the canonical MANIFEST.in content from the shared rules."""
    lines = [
        "# AUTO-GENERATED by core/scripts/release/render_manifest.py",
        "# Do not edit manually. Update core/scripts/release/pip_packaging_rules.py instead.",
        "",
        "# Include full source trees needed to rebuild pip wheel from sdist.",
        "# Use broad include patterns here, then prune/exclude below.",
    ]

    for path in SDIST_RECURSIVE_INCLUDES:
        lines.append(f"recursive-include {path} *")

    lines.extend([
        "",
        "# Include standalone files required by build/runtime packaging.",
    ])
    for path in SDIST_FILE_INCLUDES:
        lines.append(f"include {path}")

    lines.extend([
        "",
        "# Exclude internal credentials docs and local env files.",
    ])
    for path in SDIST_EXCLUDES:
        lines.append(f"exclude {path}")

    lines.extend([
        "",
        "# Exclude heavy / generated / sensitive content.",
    ])
    for path in SDIST_PRUNE_DIRS:
        lines.append(f"prune {path}")

    lines.extend([
        "",
        "# Extension-specific recursive excludes.",
    ])
    for root, patterns in SDIST_RECURSIVE_EXCLUDES:
        lines.append(f"recursive-exclude {root} {' '.join(patterns)}")

    lines.extend([
        "",
        "# Never ship prebuilt binaries / model payloads in pip distributions.",
    ])
    for pattern in GLOBAL_EXCLUDES:
        lines.append(f"global-exclude {pattern}")

    lines.extend([
        "",
        "# Re-add real runtime files killed by the broad rules above.",
        "# MUST stay last: MANIFEST.in applies its directives in order.",
    ])
    for path in SDIST_FINAL_INCLUDES:
        lines.append(f"include {path}")

    lines.append("")
    return "\n".join(lines)
