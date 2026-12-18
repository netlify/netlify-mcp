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
    #question { margin: 12px 0; display: grid; gap: 12px; }
    .ask p { font-weight: 600; margin: 2px 0 6px; }
    .option { display: flex; align-items: baseline; gap: 6px; margin: 4px 0; }
    .option small { display: block; color: var(--color-text-secondary, GrayText); }
    .option input[type="text"] { flex: 1; font: inherit; padding: 4px 6px; }
    .form-error { color: #e5484d; font-size: 12px; margin: 0; }
    .form-error:empty { display: none; }
    .actions { display: flex; gap: 8px; }
  </style>
</head>
<body>
  <div class="card">
  <header><h2 id="title">Agent Runner run</h2><div class="actions"><button id="stop" type="button" hidden>Stop run</button><button id="refresh" disabled>Refresh</button></div></header>
  <p id="project" class="details"></p>
  <div class="heading"><span id="badge" class="badge"></span><span id="status" role="status">Loading the run…</span></div>
  <p id="notice" role="status"></p>
  <div id="offer" hidden>
    <p id="offer-prompt" class="answer"></p>
    <div class="actions"><button id="start" type="button">Start run</button></div>
    <p id="offer-note" class="details">Runs use your team's Netlify credits.</p>
  </div>
  <main id="body">
    <p id="task"></p>
    <ol id="steps"></ol>
    <p id="answer" class="answer"></p>
    <form id="question" hidden></form>
    <div id="links" class="links"></div>
  </main>
  <div id="retry" hidden><button id="try-again" type="button">Try again</button><p id="retry-note" class="details"></p></div>
  <p id="link-error" role="status"></p>
  </div>
  <script>
    const $ = selector => document.querySelector(selector);
    const nodes = {
      title: $('#title'), project: $('#project'), badge: $('#badge'), status: $('#status'),
      notice: $('#notice'), body: $('#body'), task: $('#task'), steps: $('#steps'),
      answer: $('#answer'), question: $('#question'), links: $('#links'), linkError: $('#link-error'), refresh: $('#refresh'), stop: $('#stop'),
      retry: $('#retry'), tryAgain: $('#try-again'), retryNote: $('#retry-note'),
      offer: $('#offer'), offerPrompt: $('#offer-prompt'), start: $('#start'), offerNote: $('#offer-note'),
    };
    const MINUTE = 60 * 1000;
    // A host replays the offer when a chat is reopened; past this age it no longer shows Start run.
    const OFFER_TTL = 30 * MINUTE;
    const START_WINDOW = 5 * MINUTE;
    const START_INTERVAL = 5000;
    // [stop checking at this age, delay between checks before it]
    const BACKOFF = [[10 * MINUTE, 15000], [20 * MINUTE, 30000], [30 * MINUTE, 60000], [60 * MINUTE, 120000]];
    const LIVE = ['starting', 'working', 'waiting'];

    let data, timer, ready = false, refreshing = false, nextId = 0;
    let stoppedOnError = null;
    // The open question's form, kept while the same refId stays pending; answeredRef is the last refId we sent.
    let form = null, answering = false, answeredRef = null;
    let windowStart = performance.now();
    let lastStage = null, checkedLive = false, finalMessaged = false;
    // The run offer, until the user starts it. startLocked keeps Start run off when a start may have gone through.
    let offer = null, starting = false, startLocked = false, startedHere = false;
    // verified: the run data came from a check this card made. A result from the host can be old (it replays the
    // original one when a chat is reopened), so until a check returns the card shows no status at all.
    let verified = false, stopping = false, actionNote = '';
    const pending = new Map();

    // The card's memory of what its Start run button did, so a reopened chat shows that run instead of Start run.
    // ChatGPT keeps state for each card; elsewhere it is the card's own browser storage, keyed by the offer. Either
    // can be missing or cleared (another device, Claude on iOS), and then the offer's expiry is the only guard.
    const memoryKey = () => 'netlify-agent-run-offer:' + offer.siteId + ':' + offer.offeredAt;
    function recall() {
      try {
        const saved = window.openai?.widgetState?.netlifyAgentRun;
        if (saved?.offeredAt === offer.offeredAt) return saved;
      } catch {}
      try {
        const saved = localStorage.getItem(memoryKey());
        if (saved) return JSON.parse(saved);
      } catch {}
      return null;
    }
    function remember(outcome) {
      const saved = { ...outcome, offeredAt: offer.offeredAt };
      try { window.openai?.setWidgetState?.({ ...(window.openai.widgetState || {}), netlifyAgentRun: saved }); } catch {}
      try { localStorage.setItem(memoryKey(), JSON.stringify(saved)); } catch {}
    }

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

    // Fire-and-forget. Only fixed text and the run's ids, stage and links go to the model, never the run agent's own text.
    function tell(method, params) {
      if (ready) request(method, params).catch(() => {});
    }
    // fromCheck is true for a result this card asked for. The host also replays the original tool result when a chat is reopened,
    // so only a stage this card watched change from live may post a message as the user.
    function inform(run, fromCheck) {
      const watchedLive = fromCheck && checkedLive;
      if (fromCheck && LIVE.includes(run.stage)) checkedLive = true;
      if (run.stage === lastStage) return;
      const stageText = startedHere && lastStage === null
        ? 'The user started Netlify Agent Runner run ' + run.runId + ' from the card. It is ' + run.stage + '.'
        : 'Netlify Agent Runner run ' + run.runId + ' is ' + run.stage + '.';
      lastStage = run.stage;
      tell('ui/update-model-context', {
        structuredContent: { netlifyAgentRun: {
          runId: run.runId, stage: run.stage, state: run.state, previewUrl: run.previewUrl, dashboardUrl: run.dashboardUrl,
        } },
        content: [{ type: 'text', text: stageText }],
      });
      if (!watchedLive || finalMessaged || (run.stage !== 'ready' && run.stage !== 'failed')) return;
      finalMessaged = true;
      const text = run.stage === 'ready'
        ? 'The Netlify Agent Runner run ' + run.runId + ' has finished.' +
          (run.previewUrl ? ' Preview: ' + run.previewUrl + '.' : '') +
          " Check it with get-run and tell me what's next."
        : 'The Netlify Agent Runner run ' + run.runId + ' failed. Check it with get-run and tell me what happened.';
      tell('ui/message', { role: 'user', content: [{ type: 'text', text }] });
    }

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

    const editsCode = run => run.mode === 'change' || run.mode === 'create';
    const views = {
      starting: () => ({ label: 'Starting', status: 'The run is starting.' }),
      working: run => ({ label: 'Working', status: run.state === 'done' ? 'Building the preview' : 'The run is working.' }),
      waiting: () => ({ label: 'Waiting', status: 'Waiting on you' }),
      ready: run => {
        const changed = editsCode(run) && run.hasResultDiff !== false;
        return {
          label: 'Ready', tone: 'good',
          status: editsCode(run) && run.hasResultDiff === false ? 'No changes were made'
            : changed && !run.previewUrl ? 'Finished without a preview' : 'The run is ready.',
          publish: changed && !!run.previewUrl,
        };
      },
      failed: run => ({ label: 'Failed', tone: 'bad', status: run.failureReason || 'The run failed.' }),
      stopped: () => ({ label: 'Stopped', status: 'The run was stopped.' }),
      ended: () => ({ label: 'Ended', status: 'The run has ended.' }),
    };
    const didntStartView = { label: "Didn't start", tone: 'bad', status: "The run didn't start. Click Refresh to check again." };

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

    function buildForm(asked) {
      const controls = [], entries = [], parts = [];
      const add = control => { controls.push(control); return control; };
      const error = element('p', '', 'form-error');
      const skip = add(element('button', 'Skip'));
      skip.type = 'button';
      skip.addEventListener('click', () => answer({ skip: true }));
      const actions = element('div', '', 'actions');

      if (asked.type !== 'question') {
        parts.push(element('p', 'The run needs you to connect a service.'));
        if (data.dashboardUrl) parts.push(link('Connect in Netlify ↗', data.dashboardUrl));
      } else {
        asked.questions.forEach((q, index) => {
          const group = element('div', '', 'ask');
          if (q.header) group.append(element('strong', q.header));
          group.append(element('p', q.question));
          const picks = q.options.map(option => {
            const input = add(document.createElement('input'));
            input.type = q.multiSelect ? 'checkbox' : 'radio';
            input.name = 'q' + index;
            const row = document.createElement('label');
            row.className = 'option';
            row.append(input, element('span', option.label));
            if (option.description) row.append(element('small', option.description));
            group.append(row);
            return { input, label: option.label };
          });
          const other = add(document.createElement('input'));
          other.type = 'text';
          const row = document.createElement('label');
          row.className = 'option';
          row.append(element('span', 'Other'), other);
          group.append(row);
          entries.push({ multiSelect: q.multiSelect, picks, other });
          parts.push(group);
        });
        if (entries.length) {
          const submit = add(element('button', 'Submit'));
          submit.type = 'submit';
          actions.append(submit);
        }
      }
      actions.append(skip);
      parts.push(error, actions);

      // One entry per question: a string, a list for multi-select, or null when left empty.
      const collect = () => entries.map(({ multiSelect, picks, other }) => {
        const chosen = picks.filter(pick => pick.input.checked).map(pick => pick.label);
        const typed = other.value.trim();
        if (multiSelect) return typed ? [...chosen, typed] : chosen.length ? chosen : null;
        return typed || chosen[0] || null;
      });
      return { refId: asked.refId, sessionId: asked.sessionId, controls, error, parts, collect: entries.length ? collect : null };
    }

    function drawQuestion(run) {
      const asked = run.stage === 'waiting' && run.question && run.question.refId !== answeredRef ? run.question : null;
      if (!asked) {
        form = null;
        nodes.question.hidden = true;
        nodes.question.replaceChildren();
      } else if (form?.refId !== asked.refId) {
        form = buildForm(asked);
        nodes.question.hidden = false;
        nodes.question.replaceChildren();
        nodes.question.append(...form.parts);
      }
      setBusy();
    }

    async function answer(extra) {
      if (!ready || !form || answering) return;
      const current = form;
      let refreshAfter = false;
      answering = true;
      clearTimeout(timer);
      setBusy();
      current.error.textContent = '';
      try {
        const result = await request('tools/call', {
          name: 'netlify-answer-agent-run-question',
          arguments: { runId: data.runId, sessionId: current.sessionId, refId: current.refId, ...extra },
        });
        if (result?.isError) render(result);
        answeredRef = current.refId;
        if (result?.structuredContent) render(result, true); else refreshAfter = true;
      } catch (error) {
        current.error.textContent = error.message;
      } finally {
        answering = false;
        setBusy();
        schedule();
      }
      if (refreshAfter) refresh();
    }

    function draw(state) {
      const run = data;
      nodes.title.textContent = run.title || 'Agent Runner run';
      nodes.project.textContent = run.siteName || '';
      if (!verified) {
        // Nothing about the run's status until this card has checked it.
        nodes.badge.textContent = '';
        nodes.badge.hidden = true;
        nodes.status.textContent = stoppedOnError ? '' : 'Checking the run…';
        nodes.notice.textContent = stoppedOnError ? 'Could not check the run. ' + stoppedOnError : '';
        nodes.body.hidden = true;
        nodes.retry.hidden = true;
        nodes.stop.hidden = true;
        return;
      }
      const view = state.didntStart ? didntStartView : (views[run.stage] ?? views.ended)(run);
      nodes.badge.hidden = false;
      nodes.badge.textContent = view.label;
      nodes.badge.dataset.tone = view.tone || '';
      nodes.status.textContent = view.status;
      nodes.notice.textContent = stoppedOnError
        ? 'Could not update the run. ' + stoppedOnError
        : actionNote || (state.paused ? 'Automatic updates paused — click Refresh to resume.' : '');
      nodes.stop.hidden = !LIVE.includes(run.stage) || !!state.didntStart;
      nodes.body.hidden = !!state.didntStart;
      nodes.task.textContent = run.currentTask || '';
      nodes.steps.replaceChildren();
      for (const step of run.steps || []) {
        const item = element('li', '');
        item.append(element('strong', step.title), element('span', step.message ? ' — ' + step.message : ''));
        nodes.steps.append(item);
      }
      nodes.answer.textContent = run.mode === 'ask' && run.stage === 'ready' ? run.answer || '' : '';
      drawQuestion(run);
      nodes.links.replaceChildren();
      if (run.previewUrl) nodes.links.append(link('Open preview ↗', run.previewUrl));
      if (run.dashboardUrl && view.publish) nodes.links.append(link('Publish in Netlify ↗', run.dashboardUrl));
      if (run.dashboardUrl) nodes.links.append(link('Open in Netlify ↗', run.dashboardUrl));
      nodes.retry.hidden = !(state.didntStart || run.stage === 'failed');
      if (nodes.retry.hidden) nodes.retryNote.textContent = '';
    }

    function schedule() {
      clearTimeout(timer);
      if (!data) return;
      if (!verified) {
        draw({});
        if (ready && !stoppedOnError) refresh();
        return;
      }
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
    const resultText = result => result?.content?.find(item => item.type === 'text')?.text || '';
    function render(result, fromCheck) {
      if (result?.isError) throw new Error(resultText(result) || 'Please retry.');
      if (!result?.structuredContent) return;
      if (result.structuredContent.stage === 'offered') {
        // Once a run exists, a replayed offer must not bring Start run back.
        if (!data) {
          offer = result.structuredContent;
          if (ready) showOffer(); else drawOffer();
        }
        return;
      }
      // A host result never replaces what a check returned.
      if (!fromCheck && verified) return;
      data = result.structuredContent;
      verified = !!fromCheck;
      if (verified && !LIVE.includes(data.stage)) actionNote = '';
      nodes.offer.hidden = true;
      nodes.refresh.hidden = false;
      if (verified) inform(data, fromCheck);
      setBusy();
      schedule();
    }
    // Shows the offer, or the run this card already started from it when the card remembers one.
    function showOffer() {
      const saved = recall();
      if (saved?.runId) {
        data = { runId: saved.runId, title: null, siteName: offer.siteName };
        verified = false;
        nodes.offer.hidden = true;
        nodes.refresh.hidden = false;
        setBusy();
        draw({});
        refresh({ restored: true });
        return;
      }
      if (saved?.unconfirmed) {
        startLocked = true;
        nodes.notice.textContent = 'Could not confirm that this run started. Check recent runs in Netlify, or ask in the chat.';
      }
      drawOffer();
    }
    function setBusy() {
      nodes.refresh.disabled = !ready || !data || refreshing;
      nodes.stop.disabled = !ready || !verified || stopping;
      nodes.start.disabled = !ready || !offer || !!data || starting || startLocked;
      if (form) for (const control of form.controls) control.disabled = answering || !ready;
    }

    const offerStatus = {
      ask: 'Ready to answer a question about the project.',
      change: 'Ready to change the code and build a deploy preview.',
      create: 'Ready to build a new site.',
    };
    function drawOffer() {
      const expired = !(Date.now() - Date.parse(offer.offeredAt) <= OFFER_TTL);
      nodes.title.textContent = 'Start an Agent Runner run';
      nodes.project.textContent = offer.siteName || '';
      nodes.badge.hidden = false;
      nodes.badge.textContent = 'Not started';
      nodes.badge.dataset.tone = '';
      nodes.status.textContent = expired
        ? 'This offer has expired. Ask in the chat to offer the run again.'
        : offerStatus[offer.mode] || 'Ready to start.';
      nodes.body.hidden = true;
      nodes.refresh.hidden = true;
      nodes.offer.hidden = false;
      nodes.offerPrompt.textContent = offer.prompt;
      nodes.start.hidden = expired;
      nodes.offerNote.hidden = expired;
      setBusy();
    }
    async function startRun() {
      if (!ready || !offer || data || starting || startLocked) return;
      const { siteId, prompt, mode, branch, deployId, offeredAt } = offer;
      starting = true;
      setBusy();
      nodes.notice.textContent = '';
      try {
        const result = await request('tools/call', {
          name: 'netlify-start-agent-run',
          arguments: { siteId, prompt, mode, offeredAt, ...(branch ? { branch } : {}), ...(deployId ? { deployId } : {}) },
        });
        if (result?.isError) {
          nodes.notice.textContent = 'Could not start the run. ' + (resultText(result) || 'Please retry.');
        } else if (result?.structuredContent) {
          startedHere = true;
          windowStart = performance.now();
          remember({ runId: result.structuredContent.runId });
          if (!result.structuredContent.siteName) result.structuredContent.siteName = offer.siteName;
          render(result, true);
        } else {
          startLocked = true;
          remember({ unconfirmed: true });
          nodes.notice.textContent = resultText(result) || 'The run may have started. Check recent runs in Netlify.';
        }
      } catch (error) {
        // Unknown whether the run started, so don't invite a second one.
        startLocked = true;
        remember({ unconfirmed: true });
        nodes.notice.textContent = 'Could not confirm that the run started. ' + error.message + ' Ask in the chat to check on it.';
      } finally {
        starting = false;
        setBusy();
      }
    }
    async function refresh({ restored = false } = {}) {
      if (!ready || !data || refreshing) return;
      clearTimeout(timer);
      refreshing = true;
      setBusy();
      try {
        render(await request('tools/call', {
          name: 'netlify-refresh-agent-run',
          arguments: { runId: data.runId, ...(restored ? { restored: true } : {}) },
        }), true);
      } catch (error) {
        showError(error);
      } finally {
        refreshing = false;
        setBusy();
      }
    }
    async function stopRun() {
      if (!ready || !data || !verified || stopping) return;
      let refreshAfter = false;
      stopping = true;
      actionNote = '';
      clearTimeout(timer);
      setBusy();
      try {
        const result = await request('tools/call', { name: 'netlify-stop-agent-run', arguments: { runId: data.runId } });
        if (result?.isError) {
          actionNote = 'Could not stop the run. ' + (resultText(result) || 'Please retry.');
        } else if (result?.structuredContent) {
          render(result, true);
        } else {
          actionNote = resultText(result) || 'The run is stopping.';
          refreshAfter = true;
        }
      } catch (error) {
        actionNote = 'Could not confirm that the run stopped. ' + error.message;
        refreshAfter = true;
      } finally {
        stopping = false;
        setBusy();
        schedule();
      }
      if (refreshAfter) refresh();
    }

    nodes.question.addEventListener('submit', event => {
      event.preventDefault();
      if (form?.collect) answer({ answers: form.collect() });
    });
    nodes.tryAgain.addEventListener('click', async () => {
      if (!ready || !data) return;
      const what = data.stage === 'failed' ? 'failed' : "didn't start";
      nodes.retryNote.textContent = '';
      nodes.tryAgain.disabled = true;
      try {
        await request('ui/message', { role: 'user', content: [{ type: 'text', text:
          'The Netlify Agent Runner run ' + data.runId + ' ' + what + '. Check it with get-run, then start it again.' }] });
      } catch {
        nodes.retryNote.textContent = 'Ask me in the chat to try again.';
      } finally {
        nodes.tryAgain.disabled = false;
      }
    });
    nodes.start.addEventListener('click', startRun);
    nodes.stop.addEventListener('click', stopRun);
    nodes.refresh.addEventListener('click', () => {
      stoppedOnError = null;
      windowStart = performance.now();
      refresh();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return clearTimeout(timer);
      if (data && (!verified || LIVE.includes(data.stage)) && !stoppedOnError) refresh();
    });
    window.addEventListener('pagehide', () => clearTimeout(timer));
    request('ui/initialize', {
      appInfo: { name: 'netlify-agent-run', version: '1.0.0' },
      appCapabilities: {}, protocolVersion: '2026-01-26',
    }).then(() => {
      notify('ui/notifications/initialized', {});
      ready = true;
      if (offer && !data) showOffer();
      setBusy();
      schedule();
    }).catch(showError);
    new ResizeObserver(() => notify('ui/notifications/size-changed', {
      height: document.body.offsetHeight,
    })).observe(document.body);
  </script>
</body>
</html>`;
