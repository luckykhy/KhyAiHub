#!/usr/bin/env node
'use strict';

/**
 * gen-record-contracts.js — 从人工语义层生成 RECORD-CONTRACTS.json。
 *
 * 用法：node core/scripts/ci/gen-record-contracts.js
 *
 * [DESIGN-ARCH-247] §6 步骤 1：登记 25 个记录实体与 canonical writer。
 * 生成物确定性（无时间戳、按注册表顺序），守卫 check-record-contracts.js 逐字节比对。
 */

const fs = require('fs');
const path = require('path');

const { DESIGN, ENTITIES } = require('../lib/recordContractRegistry');

const ROOT = path.resolve(__dirname, '../../..');
const OUTPUT_PATH = path.join(ROOT, 'docs', '10_规范', 'registry', 'RECORD-CONTRACTS.json');

function build() {
  return {
    $artifact: '运行态记录契约（RECORD-CONTRACTS）',
    $schemaVersion: '1.0.0',
    $generatedBy: 'core/scripts/ci/gen-record-contracts.js',
    $source: 'core/scripts/lib/recordContractRegistry.js',
    $design: DESIGN,
    $updated: '2026-12-05',
    $note:
      '生成物，勿手改。改实体请改 core/scripts/lib/recordContractRegistry.js 后重跑生成器。' +
      'status=active 表示新记录层 writer 已落地；legacy 表示既有 writer 尚未迁移；' +
      'planned 表示目标形态已定、writer 未落地。',
    entities: ENTITIES.map((entity) => ({
      id: entity.id,
      unit: entity.unit,
      tier: entity.tier,
      storage: entity.storage,
      status: entity.status,
      writer: entity.writer,
      fields: entity.fields.slice(),
      relations: entity.relations.slice(),
    })),
  };
}

function render(doc) {
  return JSON.stringify(doc, null, 2) + '\n';
}

function main() {
  const text = render(build());
  fs.writeFileSync(OUTPUT_PATH, text, 'utf8');
  console.log(
    `Wrote ${path.relative(ROOT, OUTPUT_PATH)} (${ENTITIES.length} entities, ${Buffer.byteLength(text, 'utf8')} bytes)`
  );
}

if (require.main === module) {
  main();
}

module.exports = { OUTPUT_PATH, build, render };
