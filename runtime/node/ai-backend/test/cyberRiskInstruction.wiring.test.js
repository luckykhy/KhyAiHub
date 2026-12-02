/**
 * cyberRiskInstruction twin + wiring (authorization-boundary notice).
 *
 * The notice must be present in every ai-backend LLM system-prompt assembly
 * point, mirroring how backend prompts.js injects CYBER_RISK_INSTRUCTION at the
 * top of its identity section. Assembly points are verified behaviorally: the
 * callCloudAI prompt is captured off a mocked fetch body, the workflowGenerate
 * prompt off the injected _chatFn — not by re-implementing the templates here.
 * The twin-fidelity case reads backend's constant from its source file via fs
 * (not a cross-package require), so the drift guard adds no module-graph edge.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_DB = path.join(os.tmpdir(), `khy-cyber-risk-${process.pid}.db`);
process.env.DB_TYPE = 'sqlite';
process.env.SQLITE_DB_PATH = TMP_DB;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-cyber-risk';
process.env.NODE_ENV = 'test';

const { CYBER_RISK_INSTRUCTION } = require('../src/constants/cyberRiskInstruction');
const { callCloudAI } = require('../src/routes/ai');
const smartAI = require('../src/services/smartAIService');
const wfGen = require('../src/services/workflowGenerateService');
const { buildCatalogPrompt } = require('@khy/shared/workflow/catalogPrompt');

// The four sentences, keyed by their distinctive fragments.
const NOTICE_PHRASES = [
  'authorized security testing, defensive security',
  'destructive techniques, DoS attacks, mass targeting',
  'Dual-use security tools',
  'clear authorization context',
];

function expectNoticeIn(prompt) {
  for (const phrase of NOTICE_PHRASES) {
    expect(prompt).toContain(phrase);
  }
}

// Extract backend's constant text straight from its source. Any shape change on
// the backend side throws here, which IS the sync obligation surfacing.
function readBackendNotice() {
  const src = fs.readFileSync(
    path.join(__dirname, '..', '..', 'backend', 'src', 'constants', 'cyberRiskInstruction.js'),
    'utf8'
  );
  const anchor = src.slice(
    src.indexOf('const CYBER_RISK_INSTRUCTION'),
    src.indexOf('module.exports')
  );
  if (anchor.length === 0) {
    throw new Error('backend cyberRiskInstruction.js changed shape — update this drift guard');
  }
  const literals = anchor.match(/'((?:[^'\\]|\\.)*)'/g) || [];
  if (!literals.length) {
    throw new Error('backend CYBER_RISK_INSTRUCTION has no quoted segments — update this drift guard');
  }
  return literals.map((s) => s.slice(1, -1)).join('');
}

describe('cyberRiskInstruction twin + wiring', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test('ai-backend twin is byte-identical to the backend constant', () => {
    expect(CYBER_RISK_INSTRUCTION).toBe(readBackendNotice());
  });

  test('callCloudAI system prompt carries the notice before the role duties', async () => {
    global.fetch = jest.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'fixture answer' } }],
    }), { status: 200 }));

    await expect(callCloudAI('600000', { confidence: 80 }, 'fixture question', { openai: 'TOKEN' }))
      .resolves.toBe('fixture answer');

    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.messages[0].role).toBe('system');
    expectNoticeIn(body.messages[0].content);
    expect(body.messages[0].content.indexOf('authorized security testing'))
      .toBeLessThan(body.messages[0].content.indexOf('你的职责'));
  });

  test('workflowGenerateService SYSTEM_PROMPT carries the notice before the node catalog', async () => {
    let systemContent = null;
    const chatFn = async (messages) => {
      systemContent = messages[0].content;
      return 'not json at all'; // → one repair round → structured 422
    };
    await expect(wfGen.generate('test-user', { prompt: 'summarize a url', _chatFn: chatFn }))
      .rejects.toMatchObject({ statusCode: 422 });

    expect(systemContent).toBeTruthy();
    expect(systemContent).toContain('You are a workflow architect');
    expectNoticeIn(systemContent);
    expect(systemContent.indexOf('authorized security testing'))
      .toBeLessThan(systemContent.indexOf(buildCatalogPrompt()));
  });

  test('smartAIService system prompt carries the notice before the role duties', () => {
    expectNoticeIn(smartAI.systemPrompt);
    expect(smartAI.systemPrompt.indexOf('authorized security testing'))
      .toBeLessThan(smartAI.systemPrompt.indexOf('你的职责'));
  });
});
