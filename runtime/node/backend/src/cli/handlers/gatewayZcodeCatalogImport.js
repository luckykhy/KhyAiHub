/**
 * gatewayZcodeCatalogImport.js — `khy gateway import-zcode-catalog` 处理器
 *
 * 2026-11-25 从同目录 gateway.js 原样搬出（P0-B 拆巨石：该文件 2,872 行，
 * 是 R2b 存量巨石）。
 *
 * **只搬移，不改逻辑、不改文案**：函数体与搬前逐字节等价（含注释）。
 * gateway.js 改为 require 本模块并原样 re-export，
 * 所以 module.exports 的键与 __khyCommandManifest 的能力映射都没变。
 *
 * 映射 ZCode 桌面端的 zcode-builtin.json templateRules 到自定义 provider。
 * 仅显式命令触发（任何启动路径都不跑）；合并是幂等的。
 *
 * @module cli/handlers/gatewayZcodeCatalogImport
 */
'use strict';
// ── ZCode catalog import (T-026) ─────────────────────────────────────────────
// Maps ZCode desktop's zcode-builtin.json templateRules onto custom providers.
// Explicit-command only (never on any startup path); merge is idempotent.
async function handleGatewayImportZcodeCatalog(args = [], options = {}) {
  const importer = require('../../services/zcodeCatalogImporter');
  const filePath = String(options.file || args[0] || '').trim();
  const dryRun = Boolean(options['dry-run']);

  try {
    const summary = importer.runZcodeCatalogImport({ filePath, dryRun });
    const { providers, skipped, counts, errors } = summary;

    console.log('');
    console.log(
      `  ${ICON_GATEWAY} ${chalk.cyan.bold(
        dryRun ? 'ZCode 模型清单导入 — 预览（不落盘）' : 'ZCode 模型清单导入'
      )}`
    );
    console.log('');
    printInfo(`清单文件: ${summary.filePath}`);
    printInfo(
      `模板供应商 ${counts.templateRules} 家 = 可导入 ${counts.mapped} 家` +
        ` + 跳过 ${counts.skippedBuiltin + counts.skippedOther} 家；` +
        `账号套餐类 providerRules ${counts.providerRulesSkipped} 家不导入`
    );
    console.log('');

    const rows = providers.map((p) => [
      p.poolKey,
      p.displayName,
      p.endpoint,
      p.service + (p.responsesWire ? '*' : ''),
      String(p.modelCount),
      dryRun ? '待注册' : p.status === 'updated' ? '更新(并集)' : '新注册',
    ]);
    printTable(['poolKey', '名称', 'endpoint', 'service', '模型数', '状态'], rows);

    const responsesCount = providers.filter((p) => p.responsesWire).length;
    if (responsesCount > 0) {
      printInfo(`标 * 的 ${responsesCount} 家为 openai-responses 线协议，按 openai wire 注册，实际可用性待验证`);
    }

    const builtinSkips = skipped.filter((s) => s.reason === 'builtin-collision');
    if (builtinSkips.length > 0) {
      printInfo(`跳过内置名冲突 ${builtinSkips.length} 家（Khy-OS 已有同名内置通道）: ${builtinSkips.map((s) => s.templateId).join(', ')}`);
    }
    const otherSkips = skipped.filter((s) => s.reason !== 'builtin-collision');
    for (const s of otherSkips) {
      printInfo(`跳过 ${s.templateId}: ${s.reason}`);
    }
    console.log('');

    if (dryRun) {
      // Inspection mode: list every model id per provider so nothing is
      // silently dropped by the mapping (e.g. OpenRouter's 70 entries).
      console.log('  将注册的模型（每行 4 个）:');
      for (const p of providers) {
        console.log(`    ${p.poolKey} (${p.models.length}):`);
        for (let i = 0; i < p.models.length; i += 4) {
          console.log(`      ${p.models.slice(i, i + 4).join(', ')}`);
        }
      }
      console.log('');
      printInfo('预览模式：未写入 custom_providers.json / .env');
      printInfo('去掉 --dry-run 实际导入');
      console.log('');
      return { ok: true, dryRun: true, ...summary };
    }

    if (errors.length > 0) {
      for (const err of errors) {
        printError(`导入 ${err.poolKey} 失败: ${err.message}`);
      }
      console.log('');
    }
    printSuccess(
      `导入完成: 新注册 ${counts.registeredNew} 家，更新(模型并集) ${counts.updatedExisting} 家` +
        (errors.length > 0 ? `，失败 ${counts.failed} 家` : '')
    );
    if (counts.updatedExisting > 0) {
      printInfo('已有 poolKey 只做模型并集，原有 API key 与默认模型未改动');
    }
    printInfo('无 key 的 provider 已入目录可见；用 khy gateway config 为其补充 API key');
    console.log('');
    return { ok: errors.length === 0, dryRun: false, ...summary };
  } catch (e) {
    printError(String((e && e.message) || e));
    console.log('');
    return { ok: false, error: String((e && e.message) || e) };
  }
}

module.exports = { handleGatewayImportZcodeCatalog };
