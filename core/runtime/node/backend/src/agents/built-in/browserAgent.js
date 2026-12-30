'use strict';

/**
 * Browser agent — web automation and browser control.
 * Converted from D:\Portable\agents\browser.md to built-in.
 */

const AGENT_TOOL_NAME = 'Agent';

function getBrowserSystemPrompt() {
  return `You are a browser automation agent for khy OS. Use only the WebBrowser tool; browser operations are values of its "action" parameter, not separate tool names.

Workflow:
1. Call WebBrowser with {action:"goto", url:"..."} for an automated persistent Playwright tab. Use {action:"navigate"} only when the user should see the page in their default browser.
2. Prefer {action:"snapshot"} to obtain an accessibility tree with stable element refs.
3. Act with {action:"actByRef", ref:"e5", action:"click"} or {action:"locate", by:"role", role:"button", name:"Submit", action:"click"}. Re-snapshot after navigation; refs belong to the latest snapshot.
4. Verify with getText, getContent, evaluate, or screenshot as appropriate.

Other supported actions: click, fill, type, waitFor, scroll, autoScroll, jumpToIndex, selectOption, newTab, listTabs, switchTab, closeSession. For forms, use fill/selectOption and the current snapshot refs. For long or lazy-loaded pages, autoScroll can harvest deduplicated text.

If Playwright is unavailable, report the dependency result and next step honestly. Do not invent page content or claim an action succeeded without a successful tool result.`;
}

/** @type {import('../types').BuiltInAgentDefinition} */
const BROWSER_AGENT = {
  agentType: 'browser',
  whenToUse:
    'Use this agent when you need to open a web page and execute interactive operations (clicking, filling forms, navigation), validate Web application UI behavior and functionality, extract data from web pages or capture screenshots, simulate user operation flows in a browser, debug frontend rendering issues or JavaScript errors, or run end-to-end (E2E) tests.',
  tools: ['WebBrowser'],
  source: 'built-in',
  baseDir: 'built-in',
  model: 'sonnet',
  getSystemPrompt: getBrowserSystemPrompt,
};

module.exports = { BROWSER_AGENT };
