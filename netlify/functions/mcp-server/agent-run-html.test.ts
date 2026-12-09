import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { agentRunHtml } from './agent-run-html.ts';

const MINUTE = 60 * 1000;

// Run the shipped script against a tiny host/DOM, with controllable time and RPC replies.
function host() {
  const messages: any[] = [];
  const timers = new Map<number, { callback: () => void; delay: number }>();
  const listeners: Record<string, (event: any) => void> = {};
  const nodes = new Map<string, any>();
  const links: any[] = [];
  let nextTimer = 0;
  let now = 0;
  const element = (tag?: string) => {
    const node: any = {
      textContent: '', value: '', disabled: false, hidden: false, dataset: {}, children: [],
      append(...children: any[]) { node.children.push(...children); }, replaceChildren() { node.children = []; },
      addEventListener(type: string, callback: any) {
        node[type] = () => callback({ preventDefault() {} });
      },
    };
    if (tag === 'a') links.push(node);
    return node;
  };
  const parent = { postMessage: (message: any) => messages.push(message) };
  const document = {
    hidden: false, body: { offsetHeight: 200 }, createElement: element,
    querySelector(selector: string) {
      if (!nodes.has(selector)) nodes.set(selector, element());
      return nodes.get(selector);
    },
    addEventListener: (type: string, callback: any) => { listeners[type] = callback; },
  };
  runInNewContext(agentRunHtml.match(/<script>([\s\S]*?)<\/script>/)![1], {
    document, window: { parent, addEventListener: document.addEventListener },
    ResizeObserver: class { observe() {} },
    performance: { now: () => now },
    setTimeout: (callback: () => void, delay: number) => {
      timers.set(++nextTimer, { callback, delay });
      return nextTimer;
    },
    clearTimeout: (id: number) => timers.delete(id),
  });
  const textOf = (node: any): string => node.textContent + (node.children ?? []).map(textOf).join('');
  return {
    messages, document, nodes, links,
    advance: (milliseconds: number) => { now += milliseconds; },
    // Only meaningful while no request is in flight: requests hold their own timeout timer.
    delays: () => [...timers.values()].map(t => t.delay),
    text: (selector: string) => textOf(nodes.get(selector)),
    link: (label: string) => links.findLast(node => node.textContent === label),
    async send(data: object) {
      listeners.message({ source: parent, data: { jsonrpc: '2.0', ...data } });
      await new Promise(setImmediate);
    },
    // Let the one pending check timer elapse, advancing the clock by its delay.
    async fire() {
      const [id, timer] = [...timers][0];
      assert.equal(timers.size, 1);
      now += timer.delay;
      timers.delete(id);
      timer.callback();
      await new Promise(setImmediate);
    },
    lastCall: () => messages.findLast(m => m.method === 'tools/call'),
    async reply(data: any) { await this.send({ id: messages.at(-1).id, ...data }); },
    visibility(hidden: boolean) { document.hidden = hidden; listeners.visibilitychange({}); },
  };
}
type Host = ReturnType<typeof host>;
// Objects built inside the vm context are not reference-equal to local ones.
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

const card = (overrides: Record<string, unknown> = {}) => ({
  runId: 'run-1', title: 'Add a footer', siteName: 'my-site', mode: 'change', stage: 'working', state: 'running',
  previewState: null, hasResultDiff: null, currentTask: 'Editing the layout', steps: [], answer: null,
  failureReason: null, previewUrl: null, dashboardUrl: 'https://app.netlify.com/projects/my-site/agent-runs/run-1',
  question: null, untrustedFieldsNote: '', ...overrides,
});
const result = (overrides: Record<string, unknown> = {}) => ({ structuredContent: card(overrides) });

async function open(overrides: Record<string, unknown> = {}) {
  const h = host();
  await h.send({ id: h.messages[0].id, result: {} });
  await h.send({ method: 'ui/notifications/tool-result', params: result(overrides) });
  return h;
}

// Fire timers until none is left, answering every check with the same card.
async function walk(h: Host, overrides: Record<string, unknown>) {
  const counts = new Map<number, number>();
  while (h.delays().length) {
    const [delay] = h.delays();
    const before = h.messages.length;
    await h.fire();
    if (h.messages.length === before) break;
    counts.set(delay, (counts.get(delay) ?? 0) + 1);
    assert.equal(h.lastCall().params.name, 'netlify-refresh-agent-run');
    await h.reply({ result: result(overrides) });
  }
  return Object.fromEntries(counts);
}

test('the page is built from text nodes only and never uses interval timers', () => {
  const source = readFileSync(new URL('./agent-run-html.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|setInterval/);
});

test('initializes with the MCP Apps handshake', async () => {
  const h = host();
  assert.equal(h.messages[0].method, 'ui/initialize');
  assert.equal(h.messages[0].params.protocolVersion, '2026-01-26');
  await h.send({ id: h.messages[0].id, result: {} });
  assert.equal(h.messages.at(-1).method, 'ui/notifications/initialized');
});

test('starting checks every 5 seconds and says "Didn\'t start" after 5 minutes without a check', async () => {
  const h = await open({ stage: 'starting', state: 'new', currentTask: null });
  assert.deepEqual(h.delays(), [5000]);
  assert.equal(h.text('#badge'), 'Starting');
  await h.fire();
  assert.equal(h.lastCall().params.name, 'netlify-refresh-agent-run');
  assert.deepEqual(plain(h.lastCall().params.arguments), { runId: "run-1" });
  await h.reply({ result: result({ stage: 'starting', state: 'new' }) });
  assert.deepEqual(h.delays(), [5000]);

  h.advance(5 * MINUTE - 15000);
  await h.fire();
  assert.equal(h.messages.at(-1).method, 'tools/call', 'a check just inside the window still runs');
  await h.reply({ result: result({ stage: 'starting', state: 'new' }) });
  assert.deepEqual(h.delays(), [5000]);
  const count = h.messages.length;
  await h.fire();
  assert.equal(h.messages.length, count, 'no request at 5 minutes');
  assert.deepEqual(h.delays(), [], 'no timer once the 5 minutes are up');
  assert.equal(h.text('#badge'), "Didn't start");
  assert.equal(h.nodes.get('#badge').dataset.tone, 'bad');
  assert.equal(h.nodes.get('#body').hidden, true);
  assert.equal(h.nodes.get('#refresh').disabled, false);
});

test('"Didn\'t start" is shown when the timer lands on the 5-minute mark, with no request', async () => {
  const h = await open({ stage: 'starting', state: 'new' });
  h.advance(5 * MINUTE - 5000);
  const count = h.messages.length;
  await h.fire();
  assert.equal(h.messages.length, count);
  assert.equal(h.text('#badge'), "Didn't start");
  assert.deepEqual(h.delays(), []);
});

test('working and waiting back off 15 s, 30 s, 60 s, 120 s and stop at 60 minutes', async () => {
  for (const stage of ['working', 'waiting']) {
    const h = await open({ stage, state: stage === 'working' ? 'running' : 'await_input' });
    assert.deepEqual(h.delays(), [15000]);
    const counts = await walk(h, { stage, state: 'running' });
    assert.deepEqual(counts, { 15000: 40, 30000: 20, 60000: 10, 120000: 14 }, stage);
    assert.deepEqual(h.delays(), []);
    assert.match(h.text('#notice'), /Automatic updates paused — click Refresh to resume\./);
    assert.equal(h.nodes.get('#refresh').disabled, false);
  }
});

test('each backoff boundary picks the next delay', async () => {
  for (const [elapsed, delay] of [
    [10 * MINUTE - 1, 15000], [10 * MINUTE, 30000], [20 * MINUTE - 1, 30000], [20 * MINUTE, 60000],
    [30 * MINUTE - 1, 60000], [30 * MINUTE, 120000], [60 * MINUTE - 1, 120000],
  ]) {
    const h = await open();
    h.advance(elapsed - 15000);
    await h.fire();
    // Check ran at `elapsed` only when inside the window; the next delay is picked at that age.
    await h.reply({ result: result() });
    assert.deepEqual(h.delays(), [delay], `at ${elapsed}`);
  }
  const h = await open();
  h.advance(60 * MINUTE);
  h.visibility(true);
  h.visibility(false);
  await h.reply({ result: result() });
  assert.deepEqual(h.delays(), [], 'none at 60 minutes');
});

test('ready, failed and ended never schedule a check', async () => {
  for (const stage of ['ready', 'failed', 'ended']) {
    const h = await open({ stage, state: 'done' });
    assert.deepEqual(h.delays(), [], stage);
    h.visibility(true);
    h.visibility(false);
    assert.equal(h.messages.filter(m => m.method === 'tools/call').length, 0, stage);
  }
});

test('hidden means no timer, and becoming visible checks once at once and carries on', async () => {
  const h = await open();
  h.visibility(true);
  assert.deepEqual(h.delays(), []);
  const count = h.messages.length;
  h.visibility(false);
  assert.equal(h.messages.length, count + 1);
  assert.equal(h.lastCall().params.name, 'netlify-refresh-agent-run');
  await h.reply({ result: result() });
  assert.deepEqual(h.delays(), [15000]);
});

test('a response that lands while hidden does not start a timer', async () => {
  const h = await open();
  await h.fire();
  h.visibility(true);
  await h.reply({ result: result() });
  assert.deepEqual(h.delays(), []);
});

test('becoming visible past 60 minutes checks once, then stays paused', async () => {
  const h = await open();
  h.advance(61 * MINUTE);
  h.visibility(true);
  h.visibility(false);
  assert.equal(h.lastCall().params.name, 'netlify-refresh-agent-run');
  await h.reply({ result: result() });
  assert.deepEqual(h.delays(), []);
  assert.match(h.text('#notice'), /Automatic updates paused/);
});

test('becoming visible does not check a finished run or one stopped on an error', async () => {
  const done = await open({ stage: 'ready', state: 'done' });
  done.visibility(true);
  done.visibility(false);
  assert.equal(done.messages.filter(m => m.method === 'tools/call').length, 0);

  const h = await open();
  await h.fire();
  await h.reply({ error: { message: 'Access denied' } });
  const count = h.messages.length;
  h.visibility(true);
  h.visibility(false);
  assert.equal(h.messages.length, count);
  assert.deepEqual(h.delays(), []);
});

test('Refresh checks at once and restarts both windows', async () => {
  const h = await open();
  h.advance(61 * MINUTE);
  await h.fire();
  assert.match(h.text('#notice'), /paused/);
  h.nodes.get('#refresh').click();
  assert.equal(h.lastCall().params.name, 'netlify-refresh-agent-run');
  await h.reply({ result: result() });
  assert.deepEqual(h.delays(), [15000]);
  assert.doesNotMatch(h.text('#notice'), /paused/);
  h.advance(10 * MINUTE - 15000);
  await h.fire();
  await h.reply({ result: result() });
  assert.deepEqual(h.delays(), [30000], 'a fresh 15 s window ran for 10 minutes after Refresh');

  const starting = await open({ stage: 'starting', state: 'new' });
  starting.advance(5 * MINUTE);
  await starting.fire();
  assert.equal(starting.text('#badge'), "Didn't start");
  starting.nodes.get('#refresh').click();
  await starting.reply({ result: result({ stage: 'starting', state: 'new' }) });
  assert.equal(starting.text('#badge'), 'Starting');
  assert.deepEqual(starting.delays(), [5000]);
});

test('a failed check stops automatic checks and shows the error until Refresh', async () => {
  for (const failure of [
    { error: { message: 'Access denied' } },
    { result: { isError: true, content: [{ type: 'text', text: 'Netlify request failed: 403' }] } },
  ]) {
    const h = await open();
    await h.fire();
    await h.reply(failure);
    assert.deepEqual(h.delays(), []);
    assert.match(h.text('#notice'), /Could not update the run\. (Access denied|Netlify request failed: 403)/);
    assert.equal(h.text('#badge'), 'Working', 'the last good card stays');
    assert.equal(h.nodes.get('#refresh').disabled, false);
    await h.send({ method: 'ui/notifications/tool-result', params: result() });
    assert.deepEqual(h.delays(), [], 'a late result does not restart checks');
    h.nodes.get('#refresh').click();
    await h.reply({ result: result() });
    assert.deepEqual(h.delays(), [15000]);
    assert.equal(h.text('#notice'), '');
  }
});

test('teardown acknowledges the host and stops every check', async () => {
  const h = await open();
  await h.fire();
  const refreshId = h.messages.at(-1).id;
  await h.send({ id: refreshId, method: 'ui/resource-teardown', params: {} });
  assert.deepEqual(JSON.parse(JSON.stringify(h.messages.at(-1))), { jsonrpc: '2.0', id: refreshId, result: {} });
  await h.send({ id: refreshId, result: result() });
  assert.deepEqual(h.delays(), []);
  h.visibility(true);
  h.visibility(false);
  assert.equal(h.messages.filter(m => m.method === 'tools/call').length, 1);
  assert.equal(h.nodes.get('#refresh').disabled, true);
});

test('renders the starting, working and waiting stages', async () => {
  const starting = await open({ stage: 'starting', state: 'new', currentTask: null });
  assert.equal(view(starting).badge, 'Starting');
  const working = await open({
    steps: [{ title: 'Read files', message: 'Looked at the layout' }, { title: 'Edit', message: '' }],
  });
  assert.equal(view(working).badge, 'Working');
  assert.equal(working.text('#title'), 'Add a footer');
  assert.equal(working.text('#project'), 'my-site');
  assert.equal(working.text('#task'), 'Editing the layout');
  assert.match(working.text('#steps'), /Read files — Looked at the layout/);
  assert.match(working.text('#steps'), /Edit/);
  const waiting = await open({ stage: 'waiting', state: 'await_input' });
  assert.equal(view(waiting).status, 'Waiting on you');
  assert.deepEqual(waiting.links.map(l => l.textContent), ['Open in Netlify ↗']);
});

function view(host: Host) {
  return { badge: host.text('#badge'), status: host.text('#status') };
}

test('says "Building the preview" while a finished run waits on its preview', async () => {
  const preview = await open({ stage: 'working', state: 'done', previewState: 'building' });
  assert.equal(view(preview).status, 'Building the preview');
  assert.equal(view(await open({ stage: 'working', state: 'running' })).status, 'The run is working.');
});

test('ready shows the preview, publish and dashboard links for a change run', async () => {
  const ready = await open({
    stage: 'ready', state: 'done', previewState: 'ready', hasResultDiff: true, previewUrl: 'https://preview.example.netlify.app',
  });
  assert.equal(view(ready).badge, 'Ready');
  assert.deepEqual(ready.links.map(l => l.textContent), ['Open preview ↗', 'Publish in Netlify ↗', 'Open in Netlify ↗']);
  assert.equal(ready.link('Open preview ↗').href, 'https://preview.example.netlify.app');
  assert.deepEqual(ready.delays(), []);
});

test('ready says "No changes were made" for change and create runs with no diff only', async () => {
  for (const mode of ['change', 'create']) {
    const none = await open({ stage: 'ready', state: 'done', mode, hasResultDiff: false });
    assert.equal(view(none).status, 'No changes were made', mode);
  }
  assert.notEqual(view(await open({ stage: 'ready', state: 'done', mode: 'change', hasResultDiff: true })).status, 'No changes were made');
  assert.notEqual(view(await open({ stage: 'ready', state: 'done', mode: 'change', hasResultDiff: null })).status, 'No changes were made');
  assert.notEqual(view(await open({ stage: 'ready', state: 'done', mode: 'ask', hasResultDiff: false })).status, 'No changes were made');
});

test('ask runs show the answer at ready and no publish link', async () => {
  const ask = await open({ stage: 'ready', state: 'done', mode: 'ask', answer: 'It uses Astro.' });
  assert.equal(ask.text('#answer'), 'It uses Astro.');
  assert.deepEqual(ask.links.map(l => l.textContent), ['Open in Netlify ↗']);
  const change = await open({ stage: 'ready', state: 'done', answer: 'ignored' });
  assert.equal(change.text('#answer'), '');
});

test('failed shows the reason; ended shows the status', async () => {
  const failed = await open({ stage: 'failed', state: 'error', failureReason: 'The preview build failed.' });
  assert.equal(view(failed).badge, 'Failed');
  assert.equal(failed.nodes.get('#badge').dataset.tone, 'bad');
  assert.equal(view(failed).status, 'The preview build failed.');
  assert.equal(view(await open({ stage: 'ended', state: 'archived' })).badge, 'Ended');
});

test('run text is set as text and markup in it stays inert', async () => {
  const markup = '<img src=x onerror=alert(1)>';
  const run = await open({ title: markup, currentTask: markup, steps: [{ title: markup, message: markup }] });
  assert.equal(run.text('#title'), markup);
  assert.equal(run.text('#task'), markup);
  assert.match(run.text('#steps'), /<img/);
});

test('links open through ui/open-link and a rejection is reported without stopping checks', async () => {
  const h = await open({ stage: 'ready', state: 'done', previewUrl: 'https://preview.example.netlify.app' });
  h.link('Open preview ↗').click();
  assert.equal(h.messages.at(-1).method, 'ui/open-link');
  assert.deepEqual(plain(h.messages.at(-1).params), { url: 'https://preview.example.netlify.app' });
  await h.reply({ error: { message: 'Opening links is unavailable' } });
  assert.match(h.text('#link-error'), /Could not open the link\. Opening links is unavailable/);
  h.link('Open in Netlify ↗').click();
  assert.equal(h.text('#link-error'), '');
  assert.deepEqual(plain(h.messages.at(-1).params), { url: 'https://app.netlify.com/projects/my-site/agent-runs/run-1' });

  const live = await open();
  live.link('Open in Netlify ↗').click();
  await live.reply({ error: { message: 'No' } });
  assert.deepEqual(live.delays(), [15000]);
});
