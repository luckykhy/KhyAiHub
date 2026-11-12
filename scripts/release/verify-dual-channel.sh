#!/usr/bin/env bash
# @pattern Command
#
# 双渠道解包内容校验:pip 与 npm 装的是**同一个** runtime bundle,只是落点布局不同
# (pip: khy_platform/bundled/…,npm: blessed package 的 bundled/…)。两边的审计脚本
# 各自只看自己一半(见 audit_pip_artifacts.py / works/ship/npm/scripts/audit-purity.js),
# 没有任何一步比较「两个包里的同一份载荷是否真的是同一份」。这个脚本补上这一步。
#
# 只读:解包到临时目录,不改 dist/、不改 works/ship/npm、不碰发布流程。
# 失败语义:任何差异(缺文件/多文件/哈希不同/版本不一致/入口缺失)一律非零退出。
#
# 用法:
#   bash scripts/release/verify-dual-channel.sh --pip entries/pip/khy_os-1.2.2-py3-none-any.whl \
#                                               --npm artifacts/package/khy-os-khy-os-1.2.2.tgz
#   bash scripts/release/verify-dual-channel.sh --pip runtime/substrate/platform --npm works/ship/npm
#     (目录模式:按已 assemble 的目录比较,便于本地不构建产物就自查;
#      pip 侧需能找到 khy_platform/bundled)
#   省略 --pip/--npm 时自动发现:entries/pip/*.whl 与 artifacts/package/*.tgz,
#     npm 侧若 works/ship/npm/bundled 已存在则优先用该目录。
#   --expect-version X.Y.Z  额外核对两个包内版本都等于该值
#   --no-repo-check         不与仓库 pyproject.toml 比对版本
#   --keep                  保留临时解包目录以便排查
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"

PIP_ART=''
NPM_ART=''
EXPECT_VERSION=''
REPO_CHECK=1
KEEP=0
FAILS=0

info() { echo "[INFO] $*"; }
pass() { echo "[OK]   $*"; }
fail() {
  echo "[FAIL] $*"
  FAILS=$((FAILS + 1))
}

usage() {
  sed -n '2,/^set -euo pipefail/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --pip) PIP_ART="${2:-}"; shift 2 ;;
    --npm) NPM_ART="${2:-}"; shift 2 ;;
    --expect-version) EXPECT_VERSION="${2:-}"; shift 2 ;;
    --no-repo-check) REPO_CHECK=0; shift ;;
    --keep) KEEP=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "未知参数:$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# ── 默认产物发现(只在唯一候选时自动选,多候选要求显式传参)──────────────
# pip 产物根是 entries/pip([LAYOUT-005] 登记),npm 打包产物由
# build-executables.yml 放到 artifacts/package;两者都不是默认存在的。
if [[ -z "$PIP_ART" ]]; then
  shopt -s nullglob
  _wheels=("$ROOT_DIR"/entries/pip/*.whl "$ROOT_DIR"/dist/*.whl)
  shopt -u nullglob
  if [[ ${#_wheels[@]} -eq 1 ]]; then
    PIP_ART="${_wheels[0]}"
  else
    fail "未指定 --pip,且 entries/pip/*.whl 候选数为 ${#_wheels[@]}(需要恰好 1 个)"
    exit 2
  fi
fi

if [[ -z "$NPM_ART" ]]; then
  if [[ -d "$ROOT_DIR/works/ship/npm/bundled" ]]; then
    NPM_ART="$ROOT_DIR/works/ship/npm"
  else
    shopt -s nullglob
    _tgz=("$ROOT_DIR"/artifacts/package/*.tgz "$ROOT_DIR"/works/ship/npm/*.tgz)
    shopt -u nullglob
    if [[ ${#_tgz[@]} -eq 1 ]]; then
      NPM_ART="${_tgz[0]}"
    else
      fail "未指定 --npm,且 artifacts/package/*.tgz 候选数为 ${#_tgz[@]}"
      exit 2
    fi
  fi
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/khy-verify-dual.XXXXXX")"
cleanup() {
  if [[ "$KEEP" == '1' ]]; then
    info "保留解包目录:$TMP_DIR"
  else
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT

hash_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

unpack() { # <pip|npm> <artifact> <dest>
  local kind="$1" src="$2" dest="$3"
  mkdir -p "$dest"
  if [[ -d "$src" ]]; then
    cp -R "$src/." "$dest/"
    info "目录模式($kind):$src → $dest"
    return 0
  fi
  [[ -f "$src" ]] || {
    fail "找不到 $kind 产物:$src"
    return 1
  }
  case "$src" in
    *.whl|*.zip)
      command -v unzip >/dev/null 2>&1 || {
        fail "解包 $src 需要 unzip"
        return 1
      }
      unzip -q "$src" -d "$dest"
      ;;
    *.tgz|*.tar.gz)
      tar -xzf "$src" -C "$dest"
      ;;
    *)
      fail "不认识的 $kind 产物类型:$src(支持 .whl/.zip/.tgz/.tar.gz 或目录)"
      return 1
      ;;
  esac
  info "已解包($kind):$src"
}

# ── 解包 + 定位 ─────────────────────────────────────────────────────────
PIP_UNPACK="$TMP_DIR/pip"
NPM_UNPACK="$TMP_DIR/npm"
unpack pip "$PIP_ART" "$PIP_UNPACK" || true
unpack npm "$NPM_ART" "$NPM_UNPACK" || true
if [[ "$FAILS" -gt 0 ]]; then
  echo
  echo "结论:解包失败,$FAILS 项问题"
  exit 1
fi

find_pip_bundle() {
  find "$PIP_UNPACK" -type d -path '*/khy_platform/bundled' -print | sort | head -n 1
}
find_npm_pkg_json() {
  find "$NPM_UNPACK" -type f -name package.json -print | while IFS= read -r p; do
    if grep -q '"@khy-os/khy-os"' "$p" 2>/dev/null; then
      echo "$p"
      break
    fi
  done
}

PIP_BUNDLE="$(find_pip_bundle)"
NPM_PKG_JSON="$(find_npm_pkg_json)"
if [[ -z "$PIP_BUNDLE" ]]; then
  fail "pip 包内找不到 khy_platform/bundled(载荷目录):$PIP_ART"
  echo
  echo "结论:布局不符,$FAILS 项问题"
  exit 1
fi
if [[ -z "$NPM_PKG_JSON" ]]; then
  fail "npm 包内找不到 @khy-os/khy-os 的 package.json:$NPM_ART"
  echo
  echo "结论:布局不符,$FAILS 项问题"
  exit 1
fi
NPM_PKG_ROOT="$(dirname "$NPM_PKG_JSON")"
NPM_BUNDLE="$NPM_PKG_ROOT/bundled"
[[ -d "$NPM_BUNDLE" ]] || fail "npm 包内找不到 bundled/:$NPM_PKG_JSON"

# ── 版本三向核对 ────────────────────────────────────────────────────────
PIP_META="$(find "$PIP_UNPACK" -type f \( -name METADATA -o -name PKG-INFO \) -print | sort | head -n 1)"
PIP_VERSION=''
if [[ -n "$PIP_META" ]]; then
  PIP_VERSION="$(grep -m1 '^Version: ' "$PIP_META" | sed -E 's/^Version: *//' || true)"
fi
NPM_VERSION="$(grep -m1 '"version"' "$NPM_PKG_JSON" | sed -E 's/.*"version" *: *"([^"]+)".*/\1/' || true)"
REPO_VERSION="$(grep -m1 -E '^version *= *"' "$ROOT_DIR/pyproject.toml" | sed -E 's/.*"([^"]+)".*/\1/' || true)"

info "版本读数:pip=${PIP_VERSION:-<缺失>} npm=${NPM_VERSION:-<缺失>} 仓库=${REPO_VERSION:-<缺失>}"
[[ -n "$PIP_VERSION" ]] || fail "pip 包内没有 METADATA/PKG-INFO 的 Version 行"
[[ -n "$NPM_VERSION" ]] || fail "npm package.json 没有 version 字段"
if [[ -n "$PIP_VERSION" && -n "$NPM_VERSION" && "$PIP_VERSION" != "$NPM_VERSION" ]]; then
  fail "两渠道版本不一致:pip=$PIP_VERSION npm=$NPM_VERSION"
fi
if [[ "$REPO_CHECK" == '1' && -n "$REPO_VERSION" && -n "$PIP_VERSION" && "$PIP_VERSION" != "$REPO_VERSION" ]]; then
  fail "pip 包版本 $PIP_VERSION ≠ 仓库 pyproject.toml 版本 $REPO_VERSION"
fi
if [[ -n "$EXPECT_VERSION" ]]; then
  [[ "$PIP_VERSION" == "$EXPECT_VERSION" ]] || fail "pip 包版本 $PIP_VERSION ≠ 期望 $EXPECT_VERSION"
  [[ "$NPM_VERSION" == "$EXPECT_VERSION" ]] || fail "npm 包版本 $NPM_VERSION ≠ 期望 $EXPECT_VERSION"
fi

# ── 共享载荷逐文件比对(缺/多/哈希)────────────────────────────────────
compare_bundles() {
  local a="$1" b="$2"
  ( cd "$a" && find . -type f -print | sed 's|^\./||' | LC_ALL=C sort ) >"$TMP_DIR/list-pip.txt"
  ( cd "$b" && find . -type f -print | sed 's|^\./||' | LC_ALL=C sort ) >"$TMP_DIR/list-npm.txt"

  local total_a total_b
  total_a="$(wc -l <"$TMP_DIR/list-pip.txt" | tr -d ' ')"
  total_b="$(wc -l <"$TMP_DIR/list-npm.txt" | tr -d ' ')"

  comm -23 "$TMP_DIR/list-pip.txt" "$TMP_DIR/list-npm.txt" >"$TMP_DIR/only-pip.txt"
  comm -13 "$TMP_DIR/list-pip.txt" "$TMP_DIR/list-npm.txt" >"$TMP_DIR/only-npm.txt"
  comm -12 "$TMP_DIR/list-pip.txt" "$TMP_DIR/list-npm.txt" >"$TMP_DIR/both.txt"

  local only_pip only_npm common mismatches shown
  only_pip="$(wc -l <"$TMP_DIR/only-pip.txt" | tr -d ' ')"
  only_npm="$(wc -l <"$TMP_DIR/only-npm.txt" | tr -d ' ')"
  common="$(wc -l <"$TMP_DIR/both.txt" | tr -d ' ')"
  mismatches=0
  shown=0

  while IFS= read -r rel; do
    [[ -n "$rel" ]] || continue
    if [[ "$(hash_of "$a/$rel")" != "$(hash_of "$b/$rel")" ]]; then
      mismatches=$((mismatches + 1))
      if [[ "$shown" -lt 20 ]]; then
        echo "[FAIL] 共享载荷哈希不一致:$rel"
        shown=$((shown + 1))
      fi
    fi
  done <"$TMP_DIR/both.txt"

  if [[ "$only_pip" -gt 0 ]]; then
    fail "共享载荷只在 pip 侧存在 $only_pip 个文件(例:$(head -n 3 "$TMP_DIR/only-pip.txt" | tr '\n' ' '))"
  fi
  if [[ "$only_npm" -gt 0 ]]; then
    fail "共享载荷只在 npm 侧存在 $only_npm 个文件(例:$(head -n 3 "$TMP_DIR/only-npm.txt" | tr '\n' ' '))"
  fi
  if [[ "$mismatches" -gt 20 ]]; then
    fail "共享载荷另有 $((mismatches - 20)) 个哈希差异未逐条打印"
  fi
  [[ "$mismatches" -eq 0 ]] || FAILS=$((FAILS + 1))

  if [[ "$only_pip" -eq 0 && "$only_npm" -eq 0 && "$mismatches" -eq 0 ]]; then
    pass "共享载荷一致:pip $total_a 个文件 / npm $total_b 个文件,共同 $common 个逐字节相同"
  fi
}

if [[ -d "$PIP_BUNDLE" && -d "$NPM_BUNDLE" ]]; then
  compare_bundles "$PIP_BUNDLE" "$NPM_BUNDLE"
fi

# ── 关键入口:同一个 bundle.mjs + 各渠道入口文件存在且非空 ──────────────
BUNDLE_REL='runtime/khy/bundle.mjs'
if [[ -f "$PIP_BUNDLE/$BUNDLE_REL" && -f "$NPM_BUNDLE/$BUNDLE_REL" ]]; then
  PIP_BUNDLE_HASH="$(hash_of "$PIP_BUNDLE/$BUNDLE_REL")"
  NPM_BUNDLE_HASH="$(hash_of "$NPM_BUNDLE/$BUNDLE_REL")"
  if [[ "$PIP_BUNDLE_HASH" == "$NPM_BUNDLE_HASH" ]]; then
    pass "关键入口 $BUNDLE_REL 同哈希:sha256=$PIP_BUNDLE_HASH"
  else
    fail "关键入口 $BUNDLE_REL 哈希不同:pip=${PIP_BUNDLE_HASH} npm=${NPM_BUNDLE_HASH}"
  fi
else
  fail "关键入口 $BUNDLE_REL 缺失:pip=$([[ -f "$PIP_BUNDLE/$BUNDLE_REL" ]] && echo 有 || echo 无) npm=$([[ -f "$NPM_BUNDLE/$BUNDLE_REL" ]] && echo 有 || echo 无)"
fi

NPM_BIN="$NPM_PKG_ROOT/bin/khy.js"
if [[ -s "$NPM_BIN" ]]; then
  pass "npm 入口存在且非空:bin/khy.js($(wc -c <"$NPM_BIN" | tr -d ' ') 字节)"
else
  fail "npm 入口缺失或为空:bin/khy.js"
fi

PIP_CLI="$(find "$PIP_UNPACK" -type f -path '*/khy_platform/cli.py' -print | sort | head -n 1)"
if [[ -n "$PIP_CLI" && -s "$PIP_CLI" ]]; then
  pass "pip 入口存在且非空:khy_platform/cli.py($(wc -c <"$PIP_CLI" | tr -d ' ') 字节)"
else
  fail "pip 入口缺失或为空:khy_platform/cli.py"
fi

echo
if [[ "$FAILS" -eq 0 ]]; then
  echo "结论:双渠道内容一致(版本 ${PIP_VERSION:-?},共享载荷逐字节相同)"
  exit 0
fi
echo "结论:$FAILS 类问题,双渠道内容不一致"
exit 1
