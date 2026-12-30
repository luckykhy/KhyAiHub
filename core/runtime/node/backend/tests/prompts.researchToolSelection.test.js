'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { getUsingYourToolsSection } = require('../src/constants/prompts');

const LOCAL_TOOLS = ['Read', 'Glob', 'Grep'];
const FULL_RESEARCH_TOOLS = [...LOCAL_TOOLS, 'Agent', 'WebSearch', 'WebFetch'];

test('research guidance distinguishes local exploration, research, fetch, and search', () => {
  const section = getUsingYourToolsSection(FULL_RESEARCH_TOOLS);

  assert.match(section, /Treat project or library research as an evidence-gathering task/);
  assert.match(section, /Start project or library research with local code and project documentation/);
  assert.match(section, /use web evidence to fill gaps or verify external claims/);
  assert.match(section, /subagent_type=Explore for broad local codebase exploration/);
  assert.match(section, /subagent_type=research when the answer requires combining local code/);
  assert.match(section, /Explore is local-only; do not use it as a substitute for research/);
  assert.match(section, /Use WebFetch when you already know the documentation URL/);
  assert.match(section, /Use WebSearch when sources are unknown/);
  assert.match(section, /never override explicit user constraints/);
});

test('local-only research guidance does not advertise web tools or the research agent', () => {
  const section = getUsingYourToolsSection([...LOCAL_TOOLS, 'Agent']);

  assert.match(section, /Start project or library research with local code/);
  assert.match(section, /subagent_type=Explore/);
  assert.doesNotMatch(section, /subagent_type=research/);
  assert.doesNotMatch(section, /Use WebFetch/);
  assert.doesNotMatch(section, /Use WebSearch/);
});

test('direct web guidance works without an Agent tool', () => {
  const section = getUsingYourToolsSection([...LOCAL_TOOLS, 'WebSearch', 'WebFetch']);

  assert.match(section, /Use WebFetch when you already know the documentation URL/);
  assert.match(section, /Use WebSearch when sources are unknown/);
  assert.doesNotMatch(section, /subagent_type=/);
});

test('known files and directed searches stay local instead of being delegated', () => {
  const section = getUsingYourToolsSection(FULL_RESEARCH_TOOLS);

  assert.match(section, /When the relevant file paths are already known, use Read directly/);
  assert.match(section, /For simple, directed codebase searches .* use the Glob or Grep directly/);
});

test('read guidance forbids identical rereads and demands edits after diagnosis', () => {
  const section = getUsingYourToolsSection(FULL_RESEARCH_TOOLS);

  assert.match(section, /Do not reread the same file or rerun the same command/);
  assert.match(section, /Repeated identical calls are treated as no progress/);
  assert.match(section, /make the smallest edit before rerunning tests/);
});

test('web tool aliases still enable only their matching guidance', () => {
  const searchOnly = getUsingYourToolsSection([...LOCAL_TOOLS, 'Agent', 'web_search']);
  assert.match(searchOnly, /Use WebSearch when sources are unknown/);
  assert.doesNotMatch(searchOnly, /Use WebFetch/);

  const fetchOnly = getUsingYourToolsSection([...LOCAL_TOOLS, 'Agent', 'webFetch']);
  assert.match(fetchOnly, /Use WebFetch when you already know the documentation URL/);
  assert.doesNotMatch(fetchOnly, /Use WebSearch/);
});

test('an empty tool surface advertises no research workflow', () => {
  const section = getUsingYourToolsSection([]);

  assert.doesNotMatch(section, /project or library research/);
  assert.doesNotMatch(section, /subagent_type=/);
  assert.doesNotMatch(section, /Use WebFetch/);
  assert.doesNotMatch(section, /Use WebSearch/);
});
