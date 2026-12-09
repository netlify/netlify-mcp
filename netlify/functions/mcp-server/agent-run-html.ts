// Self-contained so the function bundle needs no asset copying or frontend build.
export const agentRunHtml = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Netlify Agent Runner run</title>
  <style>
    :root { color-scheme: light dark; font: 14px/1.5 system-ui, sans-serif; }
    * { box-sizing: border-box; }
    body { margin: 0; color: var(--color-text-primary, CanvasText); background: var(--color-background-primary, Canvas); }
    .card { padding: 16px; overflow-wrap: anywhere; }
    header, .heading, .links { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    header { justify-content: space-between; }
    h2 { margin: 0; font-size: 17px; }
    [hidden] { display: none !important; }
    button, a { color: inherit; }
    button { border: 1px solid #8886; border-radius: 7px; padding: 6px 12px; background: transparent; cursor: pointer; font: inherit; }
    button:disabled { opacity: .5; cursor: default; }
    #project, #notice, #link-error, .details { color: var(--color-text-secondary, GrayText); font-size: 12px; }
    #notice:empty, #link-error:empty { margin: 0; }
    .heading { margin: 10px 0 4px; }
    .badge { border-radius: 5px; padding: 2px 8px; background: #8882; font-size: 12px; }
    .badge[data-tone="good"] { background: #00ad9f22; }
    .badge[data-tone="bad"] { background: #e5484d22; }
    p { margin: 6px 0; }
    ol { margin: 8px 0; padding-left: 20px; }
    li { margin: 4px 0; }
    .answer { white-space: pre-wrap; }
    .links { margin-top: 10px; font-size: 12px; }
  </style>
</head>
<body>
  <div class="card">
  <header><h2 id="title">Agent Runner run</h2><button id="refresh" disabled>Refresh</button></header>
  <p id="project" class="details"></p>
  <div class="heading"><span id="badge" class="badge"></span><span id="status" role="status">Loading the run…</span></div>
  <p id="notice" role="status"></p>
  <main id="body">
    <p id="task"></p>
    <ol id="steps"></ol>
    <p id="answer" class="answer"></p>
    <div id="links" class="links"></div>
  </main>
  <p id="link-error" role="status"></p>
  </div>
  <script>
    const $ = selector => document.querySelector(selector);
    const nodes = {
      title: $('#title'), project: $('#project'), badge: $('#badge'), status: $('#status'),
      notice: $('#notice'), body: $('#body'), task: $('#task'), steps: $('#steps'),
      answer: $('#answer'), links: $('#links'), linkError: $('#link-error'), refresh: $('#refresh'),
    };
    const MINUTE = 60 * 1000;
    const START_WINDOW = 5 * MINUTE;
    const START_INTERVAL = 5000;
    // [stop checking at this age, delay between checks before it]
    const BACKOFF = [[10 * MINUTE, 15000], [20 * MINUTE, 30000], [30 * MINUTE, 60000], [60 * MINUTE, 120000]];
    const LIVE = ['starting', 'working', 'waiting'];

    let data, timer, ready = false, refreshing = false, nextId = 0;
    let stoppedOnError = null;
    let windowStart = performance.now();
    const pending = new Map();

    // The small standard MCP Apps bridge; all authenticated reads go through the host.
    function notify(method, params) {
      window.parent.postMessage({ jsonrpc: '2.0', method, params }, '*');
    }
    function request(method, params) {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timeout = setTimeout(() => { pending.delete(id); reject(new Error('The host did not respond. Try refreshing.')); }, 15000);
        pending.set(id, { resolve, reject, timeout });
        window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
      });
    }
    window.addEventListener('message', event => {
      if (event.source !== window.parent || event.data?.jsonrpc !== '2.0') return;
      const message = event.data;
      // Requests from the host use an independent ID sequence from our requests.
      const waiting = !message.method && pending.get(message.id);
      if (message.method === 'ui/resource-teardown') {
        ready = false;
        clearTimeout(timer);
        setBusy();
        window.parent.postMessage({ jsonrpc: '2.0', id: message.id, result: {} }, '*');
      } else if (waiting) {
        clearTimeout(waiting.timeout);
        pending.delete(message.id);
        message.error ? waiting.reject(new Error(message.error.message)) : waiting.resolve(message.result);
      } else if (message.method === 'ui/notifications/tool-result') {
        try { render(message.params); } catch (error) { showError(error); }
      }
    });

    function element(tag, text, className) {
      const node = document.createElement(tag);
      node.textContent = text;
      if (className) node.className = className;
      return node;
    }
    function link(label, href) {
      const node = element('a', label);
      node.href = href;
      node.target = '_blank';
      node.rel = 'noopener noreferrer';
      node.addEventListener('click', event => {
        event.preventDefault();
        nodes.linkError.textContent = '';
        request('ui/open-link', { url: href }).catch(error => {
          nodes.linkError.textContent = 'Could not open the link. ' + error.message;
        });
      });
      return node;
    }

    // One entry per stage: the badge, the one-line status, and the links the stage shows.
    const editsCode = run => run.mode === 'change' || run.mode === 'create';
    const views = {
      starting: () => ({ label: 'Starting', status: 'The run is starting.' }),
      working: run => ({ label: 'Working', status: run.state === 'done' ? 'Building the preview' : 'The run is working.' }),
      waiting: () => ({ label: 'Waiting', status: 'Waiting on you' }),
      ready: run => ({
        label: 'Ready', tone: 'good',
        status: editsCode(run) && run.hasResultDiff === false ? 'No changes were made' : 'The run is ready.',
        publish: editsCode(run),
      }),
      failed: run => ({ label: 'Failed', tone: 'bad', status: run.failureReason || 'The run failed.' }),
      ended: () => ({ label: 'Ended', status: 'The run has ended.' }),
    };
    const didntStartView = { label: "Didn't start", tone: 'bad', status: "The run didn't start. Click Refresh to check again." };

    // What the clock allows next: a delay, or no more automatic checks and why.
    function plan() {
      const elapsed = performance.now() - windowStart;
      const stage = data?.stage;
      if (stage === 'starting') return elapsed < START_WINDOW ? { delay: START_INTERVAL } : { didntStart: true };
      if (stage === 'working' || stage === 'waiting') {
        const step = BACKOFF.find(([until]) => elapsed < until);
        return step ? { delay: step[1] } : { paused: true };
      }
      return {};
    }

    function draw(state) {
      const run = data;
      const view = state.didntStart ? didntStartView : (views[run.stage] ?? views.ended)(run);
      nodes.title.textContent = run.title || 'Agent Runner run';
      nodes.project.textContent = run.siteName || '';
      nodes.badge.textContent = view.label;
      nodes.badge.dataset.tone = view.tone || '';
      nodes.status.textContent = view.status;
      nodes.notice.textContent = stoppedOnError
        ? 'Could not update the run. ' + stoppedOnError
        : state.paused ? 'Automatic updates paused — click Refresh to resume.' : '';
      nodes.body.hidden = !!state.didntStart;
      nodes.task.textContent = run.currentTask || '';
      nodes.steps.replaceChildren();
      for (const step of run.steps || []) {
        const item = element('li', '');
        item.append(element('strong', step.title), element('span', step.message ? ' — ' + step.message : ''));
        nodes.steps.append(item);
      }
      nodes.answer.textContent = run.mode === 'ask' && run.stage === 'ready' ? run.answer || '' : '';
      nodes.links.replaceChildren();
      if (run.previewUrl) nodes.links.append(link('Open preview ↗', run.previewUrl));
      if (run.dashboardUrl && view.publish) nodes.links.append(link('Publish in Netlify ↗', run.dashboardUrl));
      if (run.dashboardUrl) nodes.links.append(link('Open in Netlify ↗', run.dashboardUrl));
    }

    function schedule() {
      clearTimeout(timer);
      if (!data) return;
      const next = plan();
      draw(next);
      if (next.delay && ready && !stoppedOnError && !document.hidden) timer = setTimeout(tick, next.delay);
    }
    function tick() {
      if (!ready) return;
      if (plan().delay) refresh(); else schedule();
    }
    function showError(error) {
      clearTimeout(timer);
      stoppedOnError = error.message;
      if (data) draw(plan()); else nodes.status.textContent = 'Could not load the run. ' + error.message;
    }
    function render(result) {
      if (result?.isError) throw new Error(result.content?.find(item => item.type === 'text')?.text || 'Please retry.');
      if (!result?.structuredContent) return;
      data = result.structuredContent;
      setBusy();
      schedule();
    }
    function setBusy() {
      nodes.refresh.disabled = !ready || !data || refreshing;
    }
    async function refresh() {
      if (!ready || !data || refreshing) return;
      clearTimeout(timer);
      refreshing = true;
      setBusy();
      try {
        render(await request('tools/call', { name: 'netlify-refresh-agent-run', arguments: { runId: data.runId } }));
      } catch (error) {
        showError(error);
      } finally {
        refreshing = false;
        setBusy();
      }
    }

    nodes.refresh.addEventListener('click', () => {
      stoppedOnError = null;
      windowStart = performance.now();
      refresh();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return clearTimeout(timer);
      if (data && LIVE.includes(data.stage) && !stoppedOnError) refresh();
    });
    window.addEventListener('pagehide', () => clearTimeout(timer));
    request('ui/initialize', {
      appInfo: { name: 'netlify-agent-run', version: '1.0.0' },
      appCapabilities: {}, protocolVersion: '2026-01-26',
    }).then(() => {
      notify('ui/notifications/initialized', {});
      ready = true;
      setBusy();
      schedule();
    }).catch(showError);
    new ResizeObserver(() => notify('ui/notifications/size-changed', {
      height: document.body.offsetHeight,
    })).observe(document.body);
  </script>
</body>
</html>`;
