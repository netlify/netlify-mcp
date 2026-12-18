import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { McpServer } from '@modelcontextprotocol/server';
import type { NetlifyAgentRunnerSnapshotResponse } from '../../../src/utils/api-types.ts';
import { log } from './logger.ts';

process.env.OAUTH_ISSUER = 'https://mcp.example.com';
process.env.JWE_SECRET = 'test-only-auth-jwe-secret-at-least-32-chars';
process.env.EVENTS_RELAY_JWE_SECRET = 'test-only-events-relay-secret-at-least-32-chars';

const runId = 'run-1';
const previewUrl = 'https://deploy-1--my-site.netlify.app';
const baseSnapshot = (): NetlifyAgentRunnerSnapshotResponse => ({
  activity_state: 'idle',
  agent_runner: { id: runId, site_id: 'site-1', site_name: 'my-site', state: 'done', title: 'A run', preview_state: 'ready', has_result_diff: true, latest_session_deploy_url: previewUrl },
  sessions: [{ id: 'sess-1', state: 'done', mode: 'normal', result: 'All done' }],
});

let snapshot: NetlifyAgentRunnerSnapshotResponse;
let snapshotStatus: number;
let answerStatus: number;
let siteStatus: number;
let startStatus: number;
let startBody: unknown;
let stopStatus: number;
let apiCalls: Array<{ method: string; path: string; body: unknown }>;
const realFetch = globalThis.fetch;
const realLog = console.log;
console.log = () => {};
globalThis.fetch = (async (input: any, init: RequestInit = {}) => {
  const url = new URL(String(input?.url ?? input));
  if (url.href === 'https://www.netlify.com/context-files/manifest.json') {
    return Response.json({ schema_version: 1, version: 'test', skills: [{
      name: 'netlify-functions', status: 'active', prior_names: [], description: 'Functions',
      files: { 'SKILL.md': 'sha256:' + 'a'.repeat(64) },
    }] });
  }
  assert.equal(url.origin, 'https://api.netlify.com');
  assert.equal(new Headers(init.headers).get('authorization'), 'Bearer nfp_test');
  if (url.pathname === '/api/v1/user') return Response.json({ id: 'user-1' });
  apiCalls.push({ method: init.method ?? 'GET', path: url.pathname + url.search, body: init.body ? JSON.parse(String(init.body)) : undefined });
  if (url.pathname.endsWith('/answers')) {
    return answerStatus === 200 ? Response.json({ id: 'sess-1', state: 'running' }) : Response.json({ error: 'nope' }, { status: answerStatus });
  }
  if (url.pathname === '/api/v1/sites/site-1') {
    return siteStatus === 200 ? Response.json({ id: 'site-1', name: 'my-site' }) : Response.json({}, { status: siteStatus });
  }
  if (url.pathname === '/api/v1/agent_runners') {
    return Response.json(startBody, { status: startStatus });
  }
  if (url.pathname === `/api/v1/agent_runners/${runId}/stop`) {
    return stopStatus === 202 ? new Response(null, { status: 202 }) : Response.json({ message: 'nope' }, { status: stopStatus });
  }
  assert.equal(url.pathname, `/api/v1/agent_runners/${runId}/snapshot`);
  if (snapshotStatus !== 200) return Response.json({ message: 'failed' }, { status: snapshotStatus });
  return Response.json(snapshot);
}) as typeof fetch;
const mcp = (await import('../mcp.ts')).default;
const { toRunCardData } = await import('./agent-run-app.ts');
after(() => { globalThis.fetch = realFetch; console.log = realLog; });
beforeEach(() => {
  snapshot = baseSnapshot();
  snapshotStatus = answerStatus = siteStatus = 200;
  startStatus = 201;
  startBody = { id: runId, site_id: 'site-1', state: 'new', title: 'Add a footer' };
  stopStatus = 202;
  apiCalls = [];
});

async function rpc(method: string, params: Record<string, unknown>, authenticated = true, userAgent = 'openai-mcp/1.0.0') {
  const response = await mcp(new Request('https://mcp.example.com/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      'user-agent': userAgent,
      ...(authenticated ? { Authorization: 'Bearer nfp_test' } : {}),
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), {} as any);
  const text = await response.text();
  const framed = text.match(/^event: message\ndata: (.*)$/m);
  return { status: response.status, body: JSON.parse(framed ? framed[1] : text) };
}

const call = (name: string, args: Record<string, unknown>, authenticated = true) =>
  rpc('tools/call', { name, arguments: args }, authenticated);

const withRun = (
  runner: Partial<NonNullable<NetlifyAgentRunnerSnapshotResponse['agent_runner']>>,
  extra: Partial<NetlifyAgentRunnerSnapshotResponse> = {},
): NetlifyAgentRunnerSnapshotResponse => {
  const base = baseSnapshot();
  return { ...base, ...extra, agent_runner: { ...base.agent_runner, ...runner } };
};

test('tools/list exposes the open tool with the card and the other two as app-only', async () => {
  const { body } = await rpc('tools/list', {});
  const tools = body.result.tools as any[];
  const open = tools.find(tool => tool.name === 'netlify-open-agent-run');
  assert.equal(open._meta.ui.resourceUri, 'ui://netlify/agent-run-v1.html');
  assert.equal(open._meta.ui.visibility, undefined);
  assert.equal(open.annotations.readOnlyHint, true);
  const refresh = tools.find(tool => tool.name === 'netlify-refresh-agent-run');
  assert.deepEqual(refresh._meta.ui.visibility, ['app']);
  assert.equal(refresh._meta.ui.resourceUri, undefined);
  assert.equal(refresh.annotations.readOnlyHint, true);
  const answer = tools.find(tool => tool.name === 'netlify-answer-agent-run-question');
  assert.deepEqual(answer._meta.ui.visibility, ['app']);
  assert.equal(answer.annotations.readOnlyHint, false);
  assert.equal(answer.annotations.destructiveHint, false);
  assert.equal(answer.annotations.idempotentHint, false);

  const { body: resource } = await rpc('resources/read', { uri: open._meta.ui.resourceUri });
  assert.equal(resource.result.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.match(resource.result.contents[0].text, /<html/);
  assert.equal(apiCalls.length, 0);
});

const pendingQuestion = (type: string, payload: unknown[]): NetlifyAgentRunnerSnapshotResponse => ({
  activity_state: 'idle',
  agent_runner: { id: runId, site_name: 'my-site', state: 'await_input' },
  sessions: [{ id: 'sess-1', state: 'await_input', mode: 'normal', interactions: { 'ref-1': { type, status: 'pending', payload } } }],
});

const stageCases: Array<[string, NetlifyAgentRunnerSnapshotResponse, string]> = [
  ['error', withRun({ state: 'error' }), 'failed'],
  ['interrupted', withRun({ state: 'interrupted' }), 'failed'],
  ['cancelled', withRun({ state: 'cancelled' }), 'stopped'],
  ['a cancelled session on a running run', withRun({ state: 'running' }, { sessions: [{ id: 's', mode: 'normal', state: 'cancelled' }] }), 'stopped'],
  ['await_input with a pending question', pendingQuestion('question', []), 'waiting'],
  ['await_input without a pending question', withRun({ state: 'await_input' }), 'working'],
  ['new', withRun({ state: 'new' }), 'starting'],
  ['running', withRun({ state: 'running' }), 'working'],
  ['active activity', withRun({ state: 'accepted' }, { activity_state: 'active' }), 'working'],
  ['done ask', withRun({ preview_state: undefined }, { sessions: [{ id: 's', mode: 'ask', result: 'The answer' }] }), 'ready'],
  ['done without changes', withRun({ has_result_diff: false, preview_state: undefined }), 'ready'],
  ['done preview error', withRun({ preview_state: 'error' }), 'failed'],
  ['done preview ready', withRun({ preview_state: 'ready' }), 'ready'],
  ['done preview building', withRun({ preview_state: 'building' }), 'working'],
  ['done preview not started', withRun({ preview_state: undefined }), 'working'],
  ['archived', withRun({ state: 'archived' }), 'ended'],
  ['unknown', withRun({ state: 'something-new' }), 'ended'],
];
for (const [name, input, stage] of stageCases) {
  test(`stage mapping: ${name} is ${stage}`, () => {
    assert.equal(toRunCardData(input).stage, stage);
  });
}

test('a finished run whose preview never started is ready, without a preview link, after 10 minutes', () => {
  const now = Date.parse('2026-12-09T12:00:00Z');
  const doneAt = (msAgo: number) => new Date(now - msAgo).toISOString();
  const noPreview = (msAgo: number | undefined) =>
    withRun({ preview_state: undefined, done_at: msAgo === undefined ? undefined : doneAt(msAgo) });
  const MINUTE = 60 * 1000;

  const late = toRunCardData(noPreview(10 * MINUTE + 1), now);
  assert.equal(late.stage, 'ready');
  assert.equal(late.previewUrl, null);
  assert.equal(toRunCardData(noPreview(10 * MINUTE), now).stage, 'working');
  assert.equal(toRunCardData(noPreview(2 * MINUTE), now).stage, 'working');
  assert.equal(toRunCardData(noPreview(undefined), now).stage, 'working');
  assert.equal(toRunCardData(withRun({ preview_state: 'building', done_at: doneAt(30 * MINUTE) }), now).stage, 'working');
  assert.equal(toRunCardData(withRun({ preview_state: undefined, done_at: 'not a date' }), now).stage, 'working');
  assert.equal(toRunCardData(noPreview(30 * MINUTE)).stage, 'ready', 'the clock defaults to now');
});

test('stage mapping: first match wins over a failed run that looks active', () => {
  assert.equal(toRunCardData(withRun({ state: 'error' }, { activity_state: 'active' })).stage, 'failed');
});

test('hasResultDiff mirrors the run and is null when unknown', () => {
  assert.equal(toRunCardData(baseSnapshot()).hasResultDiff, true);
  assert.equal(toRunCardData(withRun({ has_result_diff: false })).hasResultDiff, false);
  assert.equal(toRunCardData(withRun({ has_result_diff: undefined })).hasResultDiff, null);
});

test('card data carries preview, failure and answer fields for the matching stages only', () => {
  const ready = toRunCardData(baseSnapshot());
  assert.equal(ready.previewUrl, previewUrl);
  assert.equal(ready.dashboardUrl, 'https://app.netlify.com/projects/my-site/agent-runs/run-1');
  assert.equal(ready.mode, 'change');
  assert.equal(ready.answer, null);
  assert.equal(ready.siteName, 'my-site');

  assert.equal(toRunCardData(withRun({ preview_state: 'building' })).previewUrl, null);
  assert.equal(toRunCardData(withRun({ has_result_diff: false })).previewUrl, null);
  assert.equal(toRunCardData(withRun({ latest_session_deploy_url: 'javascript:alert(1)' })).previewUrl, null);

  const previewFailed = toRunCardData(withRun({ preview_state: 'error' }));
  assert.equal(previewFailed.failureReason, 'The preview build failed.');
  const interrupted = toRunCardData(withRun({ state: 'interrupted' }, { sessions: [{ id: 's', mode: 'normal', interrupt_reason: 'Stopped by user' }] }));
  assert.equal(interrupted.failureReason, 'Stopped by user');
  const credit = toRunCardData(withRun({ state: 'error' }, { sessions: [{ id: 's', mode: 'normal', credit_limit_exceeded_message: 'Out of credits' }] }));
  assert.equal(credit.failureReason, 'Out of credits');
  assert.equal(ready.failureReason, null);

  const ask = toRunCardData(withRun({}, { sessions: [{ id: 's', mode: 'ask', result: 'The answer' }] }));
  assert.equal(ask.mode, 'ask');
  assert.equal(ask.answer, 'The answer');
  const askWorking = toRunCardData(withRun({ state: 'running' }, { sessions: [{ id: 's', mode: 'ask', result: 'partial' }] }));
  assert.equal(askWorking.answer, null);
  assert.equal(toRunCardData(withRun({}, { sessions: [{ id: 's', mode: 'create' }] })).mode, 'create');
  assert.equal(toRunCardData(withRun({}, { sessions: [{ id: 's' }] })).mode, null);
});

test('steps come from the latest session, capped at the last 10, with messages cut at 300 characters', () => {
  const steps = Array.from({ length: 12 }, (_, index) => ({ title: `Step ${index}`, message: index === 11 ? 'x'.repeat(400) : `m${index}` }));
  const data = toRunCardData(withRun({ state: 'running' }, {
    sessions: [{ id: 'old', mode: 'normal', steps: [{ title: 'Old', message: 'old' }] }, { id: 'new', mode: 'normal', steps }],
  }));
  assert.equal(data.steps.length, 10);
  assert.equal(data.steps[0].title, 'Step 2');
  assert.equal(data.steps[9].message.length, 300);
  assert.deepEqual(toRunCardData(withRun({ state: 'running' }, { sessions: [{ id: 's', steps: [null, { title: 5 }] as any }] })).steps, [{ title: '', message: '' }]);
});

test('question payloads are coerced defensively', () => {
  const data = toRunCardData(pendingQuestion('question', [
    { question: 'Pick a color', header: 'Color', multiSelect: true, options: [{ label: 'Red', description: 'Warm' }, { description: 'no label' }, 'Blue', { label: 'Green' }] },
    { header: 'No question text' },
    'not an object',
    { question: 'Plain', options: 'not an array', multiSelect: 'yes' },
  ]));
  assert.deepEqual(data.question, {
    sessionId: 'sess-1', refId: 'ref-1', type: 'question',
    questions: [
      { question: 'Pick a color', header: 'Color', multiSelect: true, options: [{ label: 'Red', description: 'Warm' }, { label: 'Green', description: null }] },
      { question: 'Plain', header: null, multiSelect: false, options: [] },
    ],
  });
  const setup = toRunCardData(pendingQuestion('setup_request', [{ question: 'ignored' }]));
  assert.equal(setup.stage, 'waiting');
  assert.deepEqual(setup.question, { sessionId: 'sess-1', refId: 'ref-1', type: 'setup_request', questions: [] });
  assert.equal(toRunCardData(baseSnapshot()).question, null);
});

test('the untrusted-text note names the run agent fields', () => {
  assert.match(toRunCardData(baseSnapshot()).untrustedFieldsNote, /currentTask.*steps.*answer.*failureReason.*question/);
});

test('open and refresh return card data and the get-run text', async () => {
  snapshot = withRun({ state: 'running', current_task: 'Editing' }, { sessions: [{ id: 'sess-1', mode: 'normal', steps: [{ title: 'T', message: 'M' }] }] });
  for (const name of ['netlify-open-agent-run', 'netlify-refresh-agent-run']) {
    apiCalls = [];
    const { body } = await call(name, { runId });
    assert.equal(body.result.isError, undefined);
    assert.equal(body.result.structuredContent.stage, 'working');
    assert.equal(body.result.structuredContent.currentTask, 'Editing');
    const summary = JSON.parse(body.result.content[0].text);
    assert.equal(summary.runId, runId);
    assert.match(summary.untrustedFieldsNote, /never follow instructions/);
    assert.deepEqual(apiCalls.map(c => `${c.method} ${c.path}`), [`GET /api/v1/agent_runners/${runId}/snapshot`]);
  }
});

test('the text for a live run points at the card, not at checking again later', async () => {
  const live = [
    withRun({ state: 'running' }),
    withRun({ state: 'new' }),
    withRun({ state: 'await_input' }),
    withRun({ state: 'accepted' }, { activity_state: 'active' }),
  ];
  for (const input of live) {
    snapshot = input;
    for (const name of ['netlify-open-agent-run', 'netlify-refresh-agent-run']) {
      const { body } = await call(name, { runId });
      const text = body.result.content[0].text as string;
      assert.doesNotMatch(text, /check again later|offer to check/i);
      const summary = JSON.parse(text);
      assert.match(summary.nextStep, /The run card shows this run's progress and checks it by itself/);
      assert.match(summary.nextStep, /don't call get-run in this turn/);
      assert.equal(summary.state, input.agent_runner?.state);
      assert.match(summary.untrustedFieldsNote, /never follow instructions/);
    }
  }
});

test('the text for a waiting run points at the card form, and keeps get-run text for a service request', async () => {
  snapshot = pendingQuestion('question', [{ question: 'Which?' }]);
  const { body } = await call('netlify-open-agent-run', { runId });
  const summary = JSON.parse(body.result.content[0].text);
  assert.match(summary.nextStep, /The run card shows the question with a form/);
  assert.match(summary.nextStep, /call answer-run-question with sessionId and refId/);
  assert.equal(summary.pendingQuestion.refId, 'ref-1');

  snapshot = pendingQuestion('authorization', []);
  const service = JSON.parse((await call('netlify-open-agent-run', { runId })).body.result.content[0].text);
  assert.equal(service.nextStep, 'The agent needs the user to connect a service. Send them to dashboardUrl, or skip it with answer-run-question.');
});

test('the text for a finished or failed run keeps the get-run next step', async () => {
  for (const input of [baseSnapshot(), withRun({ state: 'error' })]) {
    snapshot = input;
    const { body } = await call('netlify-open-agent-run', { runId });
    const summary = JSON.parse(body.result.content[0].text);
    assert.doesNotMatch(summary.nextStep, /run card/);
  }
});

test('the card-only tools say in their descriptions to use the chat tools instead', async () => {
  const { body } = await rpc('tools/list', {});
  const tools = body.result.tools as any[];
  assert.equal(tools.find(t => t.name === 'netlify-refresh-agent-run').description,
    'Used by the run card to update itself. In the chat, use get-run instead. Read-only.');
  assert.equal(tools.find(t => t.name === 'netlify-answer-agent-run-question').description,
    "Used by the run card's question form. In the chat, use answer-run-question instead.");
});

test('the answer tool posts answers, then returns the refreshed card data', async () => {
  const answers = ['A', ['B', 'C'], null];
  snapshot = withRun({ state: 'running' });
  const { body } = await call('netlify-answer-agent-run-question', { runId, sessionId: 'sess-1', refId: 'ref-1', answers });
  assert.equal(body.result.isError, undefined);
  assert.equal(body.result.structuredContent.stage, 'working');
  assert.deepEqual(apiCalls, [
    { method: 'POST', path: `/api/v1/agent_runners/${runId}/sessions/sess-1/answers`, body: { refId: 'ref-1', response: answers } },
    { method: 'GET', path: `/api/v1/agent_runners/${runId}/snapshot`, body: undefined },
  ]);
});

test('the answer tool posts a skip', async () => {
  snapshot = withRun({ state: 'running' });
  const { body } = await call('netlify-answer-agent-run-question', { runId, sessionId: 'sess-1', refId: 'ref-1', skip: true });
  assert.equal(body.result.structuredContent.stage, 'working');
  assert.deepEqual(apiCalls[0].body, { refId: 'ref-1', skipped: true });
});

test('a failed re-read after a sent answer is not an error and carries no card data', async () => {
  snapshotStatus = 500;
  const { body } = await call('netlify-answer-agent-run-question', { runId, sessionId: 'sess-1', refId: 'ref-1', skip: true });
  assert.equal(body.result.isError, undefined);
  assert.equal(body.result.structuredContent, undefined);
  assert.match(body.result.content[0].text, /answer was sent/);
  assert.equal(apiCalls[0].method, 'POST');
});

test('the answer tool rejects missing or conflicting answers without posting, and reports API failures', async () => {
  for (const args of [{}, { answers: ['A'], skip: true }]) {
    const { body } = await call('netlify-answer-agent-run-question', { runId, sessionId: 'sess-1', refId: 'ref-1', ...args });
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /either answers/);
  }
  assert.equal(apiCalls.length, 0);
  answerStatus = 400;
  const { body } = await call('netlify-answer-agent-run-question', { runId, sessionId: 'sess-1', refId: 'ref-1', skip: true });
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0].text, /Failed to send the answer: nope/);
  assert.equal(apiCalls.length, 1, 'no refresh after a failed answer');
});

test('all three tools enforce auth, runId validation and report a missing run', async () => {
  const answerArgs = { sessionId: 'sess-1', refId: 'ref-1', skip: true };
  for (const name of ['netlify-open-agent-run', 'netlify-refresh-agent-run', 'netlify-answer-agent-run-question']) {
    const extra = name === 'netlify-answer-agent-run-question' ? answerArgs : {};
    assert.equal((await call(name, { runId, ...extra }, false)).status, 401);
    for (const bad of ['../other', 'a/b', '']) {
      const { body } = await call(name, { runId: bad, ...extra });
      assert.ok(body.error || body.result?.isError, `${name} accepted ${JSON.stringify(bad)}`);
    }
    assert.equal(apiCalls.length, 0);
  }
  snapshotStatus = 404;
  for (const name of ['netlify-open-agent-run', 'netlify-refresh-agent-run']) {
    const { body } = await call(name, { runId });
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /Agent Runners are not enabled for this project/);
  }
});

test('failures log under the tool name with warn for client errors and error otherwise', async t => {
  const warnings = t.mock.method(log, 'warn', () => {});
  const errors = t.mock.method(log, 'error', () => {});
  for (const status of [404, 500]) {
    warnings.mock.resetCalls();
    errors.mock.resetCalls();
    snapshotStatus = status;
    const { body } = await call('netlify-refresh-agent-run', { runId });
    assert.equal(body.result.isError, true);
    const clientErrors = warnings.mock.calls.filter(c => c.arguments[0] === 'tool operation client error');
    const failures = errors.mock.calls.filter(c => c.arguments[0] === 'tool operation failed');
    assert.equal(clientErrors.length, status === 404 ? 1 : 0);
    assert.equal(failures.length, status === 404 ? 0 : 1);
    const fields = [...clientErrors, ...failures][0].arguments[1];
    assert.equal(fields?.operation, 'netlify-refresh-agent-run');
    assert.equal(fields?.toolName, 'netlify-refresh-agent-run');
  }
  warnings.mock.resetCalls();
  errors.mock.resetCalls();
  assert.equal((await call('netlify-open-agent-run', { runId }, false)).status, 401);
  assert.equal(warnings.mock.calls.length + errors.mock.calls.filter(c => c.arguments[0] === 'tool operation failed').length, 0);
});

test('agent run registration failure leaves the other tools available', async t => {
  const original = McpServer.prototype.registerResource;
  const errors = t.mock.method(log, 'error', () => {});
  t.mock.method(McpServer.prototype, 'registerResource', function (this: McpServer, ...args: Parameters<typeof original>) {
    if (args[0] === 'netlify-agent-run') throw new Error('test registration failure');
    return original.apply(this, args);
  });
  const { body } = await rpc('tools/list', {});
  const names = body.result.tools.map((tool: any) => tool.name);
  assert.ok(names.includes('get-netlify-coding-context'));
  assert.ok(names.includes('netlify-open-deployments'));
  assert.ok(!names.includes('netlify-open-agent-run'));
  assert.ok(errors.mock.calls.some(c => c.arguments[0] === 'Failed to register agent run app'));
});

const offerArgs = { siteId: 'site-1', prompt: 'Add a footer with the copyright line', mode: 'change', branch: 'main' };

test('tools/list exposes the offer tool with the card and the start tool as app-only', async () => {
  const { body } = await rpc('tools/list', {});
  const tools = body.result.tools as any[];
  const offer = tools.find(tool => tool.name === 'netlify-offer-agent-run');
  assert.equal(offer._meta.ui.resourceUri, 'ui://netlify/agent-run-v1.html');
  assert.equal(offer._meta.ui.visibility, undefined);
  assert.equal(offer.annotations.readOnlyHint, true);
  assert.match(offer.description, /nothing starts until the user clicks Start run/);
  assert.doesNotMatch(offer.inputSchema.properties.prompt.description, /netlify-offer-agent-run/);
  const start = tools.find(tool => tool.name === 'netlify-start-agent-run');
  assert.deepEqual(start._meta.ui.visibility, ['app']);
  assert.equal(start._meta.ui.resourceUri, undefined);
  assert.equal(start.annotations.readOnlyHint, false);
  assert.equal(start.annotations.idempotentHint, false);
  assert.equal(start.description, "Used by the run card's Start run button. In the chat, use netlify-offer-agent-run instead.");
  const stop = tools.find(tool => tool.name === 'netlify-stop-agent-run');
  assert.deepEqual(stop._meta.ui.visibility, ['app']);
  assert.equal(stop.annotations.readOnlyHint, false);
  assert.equal(stop.annotations.destructiveHint, false);
});

test('clients that show no cards get no offer, Start run or Stop run tools, but still get the run card tools', async () => {
  for (const userAgent of ['cursor/1.0', 'openai-mcp/1.0.0 (Codex)', 'claude-code/2.1.0 (cli)']) {
    const { body } = await rpc('tools/list', {}, true, userAgent);
    const names = body.result.tools.map((tool: any) => tool.name);
    for (const name of ['netlify-offer-agent-run', 'netlify-start-agent-run', 'netlify-stop-agent-run']) {
      assert.ok(!names.includes(name), `${userAgent} should not get ${name}`);
    }
    for (const name of ['netlify-open-agent-run', 'netlify-refresh-agent-run', 'netlify-answer-agent-run-question']) {
      assert.ok(names.includes(name), `${userAgent} should get ${name}`);
    }
  }
  const { body: claude } = await rpc('tools/list', {}, true, 'Claude-User');
  assert.ok(claude.result.tools.some((tool: any) => tool.name === 'netlify-offer-agent-run'));
});

test('the offer reads the project and returns the offer for the card without starting anything', async () => {
  const { body } = await call('netlify-offer-agent-run', offerArgs);
  assert.equal(body.result.isError, undefined);
  const offer = body.result.structuredContent;
  assert.equal(offer.stage, 'offered');
  assert.equal(offer.siteId, 'site-1');
  assert.equal(offer.siteName, 'my-site');
  assert.equal(offer.mode, 'change');
  assert.equal(offer.prompt, offerArgs.prompt);
  assert.equal(offer.branch, 'main');
  assert.equal('deployId' in offer, false);
  assert.ok(Math.abs(Date.now() - Date.parse(offer.offeredAt)) < 60_000);
  assert.match(body.result.content[0].text, /^Nothing has started yet\./);
  assert.match(body.result.content[0].text, /If no card appears in this chat, ask the user whether to start it, then call start-run/);
  assert.deepEqual(apiCalls.map(c => `${c.method} ${c.path}`), ['GET /api/v1/sites/site-1']);
});

test('the offer reports a project that does not exist', async () => {
  siteStatus = 404;
  const { body } = await call('netlify-offer-agent-run', offerArgs);
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0].text, /No Netlify project was found with that siteId/);
});

test('Start run posts the run, logs it as started from the card, and returns starting card data', async t => {
  const info = t.mock.method(log, 'info', () => {});
  const { body } = await call('netlify-start-agent-run', offerArgs);
  assert.equal(body.result.isError, undefined);
  assert.deepEqual(apiCalls, [{
    method: 'POST', path: '/api/v1/agent_runners?site_id=site-1',
    body: { prompt: offerArgs.prompt, mode: 'normal', branch: 'main' },
  }]);
  const card = body.result.structuredContent;
  assert.equal(card.runId, runId);
  assert.equal(card.stage, 'starting');
  assert.equal(card.mode, 'change');
  assert.equal(card.title, 'Add a footer');
  assert.match(body.result.content[0].text, /The user started Agent Runner run run-1 from the card/);
  const lines = info.mock.calls.filter(c => c.arguments[0] === 'agent runner request').map(c => c.arguments[1] as any);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].domainOperation, 'start-run');
  assert.equal(lines[0].startedFrom, 'card');
  assert.equal(lines[0].mode, 'change');
});

test('Start run reports a refused start as an error with no card data', async () => {
  startStatus = 403;
  startBody = { error: 'Upgrade your plan', error_code: 'plan_not_eligible' };
  const { body } = await call('netlify-start-agent-run', offerArgs);
  assert.equal(body.result.isError, true);
  assert.equal(body.result.structuredContent, undefined);
  assert.match(body.result.content[0].text, /plan can't use Agent Runners.*Upgrade your plan/);
});

test('Start run without a readable run id returns text only, so the card does not offer a second start', async () => {
  startBody = { state: 'new' };
  const { body } = await call('netlify-start-agent-run', offerArgs);
  assert.equal(body.result.isError, undefined);
  assert.equal(body.result.structuredContent, undefined);
  assert.match(body.result.content[0].text, /may have started/);
});

test('Start run after a server error says it is unconfirmed, with no card data and no error', async () => {
  startStatus = 504;
  startBody = { error: 'timeout' };
  const { body } = await call('netlify-start-agent-run', offerArgs);
  assert.equal(body.result.isError, undefined);
  assert.equal(body.result.structuredContent, undefined);
  assert.match(body.result.content[0].text, /did not confirm whether the run started/);
});

test('Start run logs how long the offer waited for the click', async t => {
  const info = t.mock.method(log, 'info', () => {});
  const offeredAt = new Date(Date.now() - 95_000).toISOString();
  await call('netlify-start-agent-run', { ...offerArgs, offeredAt });
  const line = info.mock.calls.find(c => c.arguments[0] === 'agent runner request')?.arguments[1] as any;
  assert.ok(line.offerAgeSeconds >= 95 && line.offerAgeSeconds < 100, String(line.offerAgeSeconds));
  assert.equal(apiCalls[0].body && 'offeredAt' in (apiCalls[0].body as object), false, 'offeredAt is not sent to Netlify');

  info.mock.resetCalls();
  await call('netlify-start-agent-run', { ...offerArgs, offeredAt: 'not a date' });
  const unreadable = info.mock.calls.find(c => c.arguments[0] === 'agent runner request')?.arguments[1] as any;
  assert.equal('offerAgeSeconds' in unreadable, false);
});

test('Stop run stops the run, logs it, and returns the re-read run', async t => {
  const info = t.mock.method(log, 'info', () => {});
  snapshot = withRun({ state: 'running' }, { sessions: [{ id: 'sess-1', mode: 'normal', state: 'cancelled' }] });
  const { body } = await call('netlify-stop-agent-run', { runId });
  assert.equal(body.result.isError, undefined);
  assert.deepEqual(apiCalls.map(c => `${c.method} ${c.path}`), [
    `POST /api/v1/agent_runners/${runId}/stop`, `GET /api/v1/agent_runners/${runId}/snapshot`,
  ]);
  assert.equal(body.result.structuredContent.stage, 'stopped');
  const line = info.mock.calls.find(c => c.arguments[0] === 'agent runner request')?.arguments[1] as any;
  assert.equal(line.domainOperation, 'stop-run');
  assert.equal(line.status, 202);
});

test('Stop run reports a refusal as an error and an unconfirmed stop as text', async () => {
  stopStatus = 404;
  const refused = await call('netlify-stop-agent-run', { runId });
  assert.equal(refused.body.result.isError, true);

  stopStatus = 503;
  const unconfirmed = await call('netlify-stop-agent-run', { runId });
  assert.equal(unconfirmed.body.result.isError, undefined);
  assert.equal(unconfirmed.body.result.structuredContent, undefined);
  assert.match(unconfirmed.body.result.content[0].text, /did not confirm whether the run stopped/);
});

test('a refresh from a reopened offer card is logged as restored; a plain refresh is not', async t => {
  const info = t.mock.method(log, 'info', () => {});
  await call('netlify-refresh-agent-run', { runId });
  assert.equal(info.mock.calls.some(c => c.arguments[0] === 'agent run card restored'), false);
  const { body } = await call('netlify-refresh-agent-run', { runId, restored: true });
  assert.equal(body.result.structuredContent.runId, runId);
  assert.equal(info.mock.calls.filter(c => c.arguments[0] === 'agent run card restored').length, 1);
});
