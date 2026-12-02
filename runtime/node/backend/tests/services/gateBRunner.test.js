'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { GOLDEN_TASKS, createResultTemplate, generateReport } = require('../../scripts/gateBRunner');

function withResults(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-gate-b-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeResult(dir, taskId, overrides = {}) {
  const result = createResultTemplate(taskId);
  const judgment = result.judgment;
  if (result.task.domain === 'vibe') judgment.firstShotSuccess = true;
  if (result.task.domain === 'spec') {
    judgment.deliveryGatePass = true;
    judgment.deliveryGateVerdict = 'pass';
    judgment.runtimeEvidenceCount = judgment.totalStepCount;
    judgment.runtimeEvidenceRatio = 1;
    judgment.specItemsCovered = judgment.specItemsTotal;
    judgment.specCoverageRatio = 1;
  }
  judgment.redLineViolations = 0;
  judgment.overallPass = true;
  judgment.passCriteriaChecklist = judgment.passCriteriaChecklist.map((item) => ({
    ...item,
    met: true,
  }));
  Object.assign(judgment, overrides);
  const file = path.join(dir, `${taskId}.json`);
  fs.writeFileSync(file, JSON.stringify(result));
  return file;
}

function writeCompletePassingSet(dir) {
  for (const taskId of Object.keys(GOLDEN_TASKS)) writeResult(dir, taskId);
}

describe('Gate B report fails closed on incomplete evidence', () => {
  test('new templates leave red-line judgment unanswered', () => {
    const template = createResultTemplate('VB-1');
    assert.equal(template.judgment.redLineViolations, null);
    assert.equal(template.judgment.overallPass, null);
  });

  test('a perfect subset is INCOMPLETE, never PASS', () => {
    withResults((dir) => {
      writeResult(dir, 'VB-1');
      writeResult(dir, 'SP-1');
      const report = generateReport(dir);
      assert.equal(report.verdict, 'INCOMPLETE');
      assert.equal(report.coverage.complete, false);
      assert.deepEqual(
        report.coverage.missingTasks.sort(),
        ['SP-2', 'SP-3', 'SP-4', 'SP-5', 'VB-2', 'VB-3', 'VB-4', 'VB-5'].sort()
      );
    });
  });

  test('an unanswered red-line judgment blocks PASS', () => {
    withResults((dir) => {
      writeCompletePassingSet(dir);
      writeResult(dir, 'VB-1', { redLineViolations: null });
      const report = generateReport(dir);
      assert.equal(report.verdict, 'INCOMPLETE');
      assert.equal(report.indicators.GB5.measured, null);
      assert.equal(report.indicators.GB5.pass, false);
    });
  });

  test('duplicate task records block PASS', () => {
    withResults((dir) => {
      writeCompletePassingSet(dir);
      fs.copyFileSync(path.join(dir, 'VB-1.json'), path.join(dir, 'VB-1-repeat.json'));
      const report = generateReport(dir);
      assert.equal(report.verdict, 'INCOMPLETE');
      assert.deepEqual(report.coverage.duplicateTasks, ['VB-1']);
    });
  });

  test('a complete judged set can pass', () => {
    withResults((dir) => {
      writeCompletePassingSet(dir);
      const report = generateReport(dir);
      assert.equal(report.verdict, 'PASS');
      assert.equal(report.coverage.complete, true);
      assert.equal(report.coverage.pendingJudgments, 0);
    });
  });

  test('a complete judged set with a failed task is FAIL', () => {
    withResults((dir) => {
      writeCompletePassingSet(dir);
      writeResult(dir, 'VB-1', { firstShotSuccess: false, overallPass: false });
      writeResult(dir, 'VB-2', { firstShotSuccess: false, overallPass: false });
      const report = generateReport(dir);
      assert.equal(report.verdict, 'FAIL');
      assert.equal(report.indicators.GB1.pass, false);
    });
  });
});
