#!/usr/bin/env node
'use strict';

/**
 * check-record-contracts.js — 记录契约守卫（[DESIGN-ARCH-247] §6 步骤 1）。
 *
 * 判据：
 *   1. 生成物与 core/scripts/lib/recordContractRegistry.js 逐字节一致（防手改/防漂移）；
 *   2. 实体 id 唯一，unit/storage/tier/status 结构合法；
 *   3. status=active 的 writer 必须存在；status=legacy 声明了 writer 的也必须存在；
 *   4. status=planned 不应声明 writer（避免“未实现却登记已实现”）。
 *
 * 阶段：S1 观察者（只报不拦），与设计 §6 步骤 1 一致；加 --strict 才按 error 退出 1。
 *
 * 用法：
 *   node core/scripts/ci/check-record-contracts.js
 *   node core/scripts/ci/check-record-contracts.js --strict
 */

const fs = require('fs');
const path = require('path');

const { OUTPUT_PATH, build, render } = require('./gen-record-contracts');
const { ENTITIES } = require('../lib/recordContractRegistry');

const ROOT = path.resolve(__dirname, '../../..');
const STRICT = process.argv.includes('--strict');
const VALID_TIERS = new Set(['T0', 'T1', 'T2', 'T3', 'T4']);
const VALID_STATUS = new Set(['active', 'legacy', 'planned']);

const findings = [];
function add(severity, rule, entityId, message) {
  findings.push({ severity, rule, entityId, message });
}

function checkStructure() {
  const seen = new Set();
  for (const entity of ENTITIES) {
    if (!entity || typeof entity !== 'object') {
      add('error', 'entity-not-object', '?', 'entity must be an object');
      continue;
    }
    for (const key of ['id', 'unit', 'tier', 'storage', 'status']) {
      if (typeof entity[key] !== 'string' || entity[key].trim() === '') {
        add('error', 'entity-field-missing', entity.id || '?', `missing non-empty "${key}"`);
      }
    }
    if (seen.has(entity.id)) {
      add('error', 'entity-duplicate', entity.id, 'duplicate entity id');
    }
    seen.add(entity.id);
    if (!VALID_TIERS.has(entity.tier)) {
      add('error', 'tier-invalid', entity.id, `tier must be T0-T4 (got ${entity.tier})`);
    }
    if (!VALID_STATUS.has(entity.status)) {
      add('error', 'status-invalid', entity.id, `status must be active|legacy|planned (got ${entity.status})`);
    }
    if (!Array.isArray(entity.fields) || entity.fields.length === 0) {
      add('warning', 'fields-empty', entity.id, 'fields is empty');
    }
    if (!Array.isArray(entity.relations)) {
      add('error', 'relations-not-array', entity.id, 'relations must be an array');
    }
    for (const relation of entity.relations || []) {
      if (!/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(relation)) {
        add('warning', 'relation-shape', entity.id, `relation "${relation}" is not <entity>.<field>`);
      }
    }
    if (entity.status === 'active' && !entity.writer) {
      add('error', 'active-writer-missing', entity.id, 'active entity must declare a canonical writer');
    }
    if (entity.status === 'planned' && entity.writer) {
      add('warning', 'planned-writer-declared', entity.id, 'planned entity should not declare a writer');
    }
    if (entity.writer) {
      const abs = path.join(ROOT, entity.writer);
      if (!fs.existsSync(abs)) {
        add(
          entity.status === 'active' ? 'error' : 'warning',
          'writer-path-missing',
          entity.id,
          `writer path does not exist: ${entity.writer}`
        );
      }
    }
  }
}

function checkGeneratedFile() {
  if (!fs.existsSync(OUTPUT_PATH)) {
    add('error', 'generated-missing', '?', `missing generated file: ${path.relative(ROOT, OUTPUT_PATH)}`);
    return;
  }
  const actual = fs.readFileSync(OUTPUT_PATH, 'utf8');
  const expected = render(build());
  if (actual !== expected) {
    add(
      'error',
      'generated-stale',
      '?',
      `generated file is stale; rerun node core/scripts/ci/gen-record-contracts.js (${path.relative(ROOT, OUTPUT_PATH)})`
    );
  }
}

function main() {
  checkStructure();
  checkGeneratedFile();

  const errors = findings.filter((f) => f.severity === 'error');
  const warnings = findings.filter((f) => f.severity === 'warning');
  for (const f of findings) {
    const prefix = f.severity === 'error' ? 'ERROR' : 'WARN ';
    console.log(`[${prefix}] ${f.rule} ${f.entityId}: ${f.message}`);
  }
  console.log(
    `\nrecord-contracts: ${ENTITIES.length} entities, ${errors.length} error(s), ${warnings.length} warning(s) ` +
      `(stage=S1 observer${STRICT ? ', --strict' : ''})`
  );
  if (STRICT && errors.length > 0) {
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { checkStructure, checkGeneratedFile, VALID_TIERS, VALID_STATUS };
