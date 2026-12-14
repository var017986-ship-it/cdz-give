const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { webcrypto } = require('node:crypto');
const { JSDOM } = require('jsdom');

const sample = { question: 'Выберите чётное число', subject: 'Математика', options: ['3', '4'], answer: '4', answer_indexes: [1], explanation: '4 делится на 2', confidence: 0.95 };
function client(response = sample) {
  const storage = {};
  const calls = [];
  const context = {
    chrome: { runtime: { getURL: (path) => 'chrome-extension://test/' + path }, storage: { local: {
      async get(key) { return { [key]: structuredClone(storage[key]) }; },
      async set(value) { Object.assign(storage, structuredClone(value)); },
      async remove(key) { delete storage[key]; },
    } } },
    crypto: webcrypto, TextEncoder, AbortController, setTimeout, clearTimeout,
    fetch: async (url, options) => { calls.push({ url, options }); return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(response) } }] }) }; },
  };
  vm.createContext(context); vm.runInContext(fs.readFileSync('extension/ai-client.js', 'utf8'), context);
  return { api: context.CdzAI, calls, storage };
}
const trusted = { url: 'chrome-extension://test/options.html' };
const settings = { provider: 'deepseek', model: 'deepseek-flash', apiKey: 'test-secret-placeholder-only' };

test('keys remain private and untrusted pages cannot replace settings', async () => {
  const { api } = client();
  await assert.rejects(api.saveConfig(settings, { url: 'https://school.mos.ru/test' }), /странице расширения/);
  await api.saveConfig(settings, trusted);
  const visible = await api.publicConfig();
  assert.equal(visible.hasKey, true);
  assert.equal(JSON.stringify(visible).includes(settings.apiKey), false);
  assert.equal(await api.sharingAllowed(), false);
});

test('BYOK goes directly to selected provider and caches only confirmed solutions', async () => {
  const { api, calls } = client(); await api.saveConfig(settings, trusted);
  const payload = { text: 'Выберите чётное число: 3 или 4' };
  const first = await api.solve(payload);
  assert.equal(calls[0].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(first.answer.status, 'pending');
  assert.equal(first.answer.local, true);
  await api.solve(payload); assert.equal(calls.length, 2);
  await api.feedback(first.answer.id, true);
  const cached = await api.solve(payload);
  assert.equal(cached.cached, true); assert.equal(calls.length, 2);
  await api.feedback(first.answer.id, false);
  await api.solve(payload); assert.equal(calls.length, 3);
});

test('switching providers never reuses the other provider key', async () => {
  const { api, calls } = client(); await api.saveConfig(settings, trusted);
  await api.saveConfig({ provider: 'openrouter', model: 'openrouter/auto' }, trusted);
  await assert.rejects(api.solve({ text: 'Вычислите два плюс два' }), /собственный API-ключ/);
  assert.equal(calls.length, 0);
});

test('parser rejects invalid indexes, and numeric answers are supported', () => {
  const { api } = client();
  assert.throws(() => api.parseSolution(JSON.stringify({ ...sample, answer_indexes: [8] })), /несуществующий/);
  assert.throws(() => api.parseSolution('not json'), /JSON/);
  assert.equal(api.parseSolution(JSON.stringify({ ...sample, answer: 4 })).answer, '4');
});

function pilot(html) {
  const dom = new JSDOM('<div id="task">' + html + '</div>', { runScripts: 'outside-only', url: 'https://school.mos.ru/test' });
  const win = dom.window;
  Object.defineProperty(win.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
  const root = win.document.getElementById('task');
  let stopped = false;
  const events = [];
  const scan = () => ({ taskRoot: root, tabsInfo: { tabs: [] },
    choiceEls: [...root.querySelectorAll('label')].filter((el) => el.querySelector('input[type="radio"],input[type="checkbox"]')).map((el) => ({ el, text: el.textContent })),
    inputEls: [...root.querySelectorAll('input[type="text"]')].map((el) => ({ el, value: el.value })),
    dropdownEls: [...root.querySelectorAll('select')].map((el) => ({ el })),
  });
  vm.runInContext(fs.readFileSync('extension/autopilot.js', 'utf8'), dom.getInternalVMContext());
  const bridge = {
    scan, visible: () => true, stopped: () => stopped, stop: () => { stopped = true; },
    invalidate() {}, busy: () => false, running: (value) => events.push(['running', value]),
    config: async () => ({ mode: 'byok', hasKey: true, verifyBeforeFill: false, maxTasks: 5, autoSubmit: false }),
    status: (text) => events.push(['status', text]), error: (text) => events.push(['error', text]),
    solve: async () => ({ answer: sample }), verify: async () => ({ answer: sample }), accept() {}, applied() {}, checkResults() {},
    parseBlanks: () => [],
  };
  return { instance: win.CdzAutopilot.create(bridge), dom, root, events, bridge, win };
}

test('choice fill clears incorrect checkbox and preserves math punctuation', async () => {
  const p = pilot('<label><input type="checkbox" checked />-3</label><label><input type="checkbox" />3</label>');
  await p.instance.apply({ options: ['-3', '3'], answer_indexes: [1] });
  const controls = p.root.querySelectorAll('input');
  assert.equal(controls[0].checked, false); assert.equal(controls[1].checked, true);
  p.dom.window.close();
});

test('ambiguous choices stop without entering an answer', async () => {
  const p = pilot('<label><input type="radio" />4</label><label><input type="radio" />4</label>');
  await assert.rejects(p.instance.apply({ options: ['4'], answer_indexes: [0] }), /Неоднозначный/);
  assert.equal(p.root.querySelectorAll('input:checked').length, 0); p.dom.window.close();
});

test('native text field receives input and change events', async () => {
  const p = pilot('<p>Вычислите 2+2</p><input type="text" />');
  const control = p.root.querySelector('input'); const events = [];
  control.addEventListener('input', () => events.push('input')); control.addEventListener('change', () => events.push('change'));
  await p.instance.apply({ answer: '4' });
  assert.equal(control.value, '4'); assert.deepEqual(events, ['input', 'change']); p.dom.window.close();
});

test('unsupported drag task stops and never submits', async () => {
  const p = pilot('<p>Установите соответствие</p><div draggable="true">A</div><button id="submit">Сдать</button>');
  let submitted = false; p.root.querySelector('button').addEventListener('click', () => { submitted = true; });
  await assert.rejects(p.instance.apply({ answer: 'A → B' }), /другой способ ввода/);
  assert.equal(submitted, false); p.dom.window.close();
});

test('question changed during AI request prevents all input', async () => {
  const p = pilot('<p>Выберите число</p><label><input type="radio" />3</label><label><input type="radio" />4</label>');
  p.bridge.solve = async () => { p.root.querySelector('p').textContent = 'Совсем другой вопрос'; return { answer: sample }; };
  await p.instance.run();
  assert.equal(p.root.querySelectorAll('input:checked').length, 0);
  assert.ok(p.events.some((event) => event[0] === 'error' && /изменился/.test(event[1]))); p.dom.window.close();
});

test('full cycle fills choices but leaves final submission disabled', async () => {
  const p = pilot('<p>Выберите число</p><label><input type="radio" />3</label><label><input type="radio" />4</label><button>Сдать работу</button>');
  let submitted = false;
  p.root.querySelector('button').addEventListener('click', () => { submitted = true; });
  await p.instance.run();
  assert.equal(p.root.querySelectorAll('input:checked').length, 1);
  assert.equal(submitted, false);
  assert.ok(p.events.some((event) => event[0] === 'status' && /сдача отключена/.test(event[1])));
  p.dom.window.close();
});

test('explicit result attributes are read without guessing classes or conflicting labels', () => {
  const p = pilot('<div data-task-number="1" data-correct="true"></div><div data-task-number="2" data-result="incorrect"></div><div data-task-number="3" class="success"></div><div data-task-number="4" data-correct="true"></div><div data-task-number="4" data-correct="false"></div>');
  const result = p.win.CdzAutopilot.officialOutcomes(p.win.document);
  assert.equal(result.get(1), true); assert.equal(result.get(2), false);
  assert.equal(result.has(3), false); assert.equal(result.get(4), null);
  p.dom.window.close();
});

test('resume starts at the active question and does not resubmit a previous saved answer', async t => {
  const p = pilot('<h1>Второй вопрос</h1><label><input type="radio" />3</label><label><input type="radio" />4</label><button>Сдать</button>');
  t.after(() => p.win.close());
  const scan = p.bridge.scan;
  const tabs = [1,2].map(num => ({ num, el:p.win.document.createElement('button') }));
  p.bridge.scan = () => ({ ...scan(), tabsInfo:{tabs,activeIndex:1} });
  p.bridge.pageText = () => '1 / 2 отвечено';
  const visited = [];
  p.bridge.navigate = async num => { visited.push(num); return {changed:true}; };
  p.bridge.config = async () => ({ autoSubmit:true, maxTasks:10 });
  let submissions = 0;
  p.root.querySelector('button').onclick = () => submissions++;
  await p.instance.run();
  assert.deepEqual(visited,[2]);
  assert.equal(submissions,0);
  assert.equal(p.root.querySelectorAll(':checked').length,1);
});

test('stop while the pointer is moving cancels the pending click', async t => {
  const p = pilot('<label><input type="radio" />3</label><label><input type="radio" />4</label>');
  t.after(() => p.win.close());
  p.bridge.point = async () => p.instance.stop();
  await p.instance.run();
  assert.equal(p.root.querySelectorAll(':checked').length,0);
  assert.ok(p.events.some(([type,message]) => type === 'error' && /остановлено/.test(message)));
});

test('conflicting answer index and text never change a radio', async t => {
  const p = pilot('<label><input type="radio" />3</label><label><input type="radio" />4</label>');
  t.after(() => p.win.close());
  await assert.rejects(p.instance.apply({...sample, answer:'3'}), /расходятся/);
  assert.equal(p.root.querySelectorAll(':checked').length,0);
});

test('navigation while filling prevents a save on the new question', async t => {
  const p = pilot('<h1>Задание 1</h1><label><input type="radio" />3</label><label><input type="radio" />4</label><button>Ответить</button>');
  t.after(() => p.win.close());
  let saves = 0;
  p.root.querySelector('button').onclick = () => saves++;
  p.root.onchange = () => { p.root.querySelector('h1').textContent = 'Задание 2'; };
  await p.instance.run();
  assert.equal(saves,0);
  assert.ok(p.events.some(([type,message]) => type === 'error' && /другой вопрос/.test(message)));
});

test('capture skips inactive tabs and discards a snapshot if the tab switches during capture', async () => {
  let handler, captures = 0, active = 2, switchDuring = false;
  const ignore = { addListener() {} };
  const context = {
    importScripts() {}, setTimeout, clearTimeout,
    chrome: {
      storage: { local: { setAccessLevel: async () => {}, get: (keys, cb) => cb({}) } },
      contextMenus: { onClicked: ignore }, commands: { onCommand: ignore },
      runtime: { onStartup: ignore, onInstalled: ignore, onMessage: { addListener(fn) { handler = fn; } } },
      tabs: {
        query: async () => [{ id:active }],
        async captureVisibleTab() { captures++; if (switchDuring) active = 2; return 'mock'; },
      },
    },
  };
  vm.runInNewContext(fs.readFileSync('extension/background.js', 'utf8'), context);
  const capture = () => new Promise(resolve => handler({type:'CAPTURE_TAB'}, {tab:{id:1, windowId:3}}, resolve));
  assert.equal((await capture()).ok, false);
  assert.equal(captures,0);
  active = 1; switchDuring = true;
  const interrupted = await capture();
  assert.equal(interrupted.ok, false);
  assert.equal(interrupted.dataUrl, undefined);
  active = 1; switchDuring = false;
  assert.equal((await capture()).dataUrl,'mock');
});
