const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');

const question = 'Выберите правильное утверждение из предложенных вариантов.';
const correct = 'Союзные слова – это местоимения и наречия.';
const options = ['Другой ответ', correct];
const answer = { id: 21, question, answer: correct, options, answer_indexes: [1], confidence: 0.96, local: true };
const choices = '<input hidden type="radio" name="r" id="a"><label for="a">Другой ответ</label>' +
  '<input hidden type="radio" name="r" id="b"><label for="b">Союзные слова — это <em>местоимения и наречия.</em></label>';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function panel(t, html, result = answer) {
  const dom = new JSDOM('<main><h1>' + question + '</h1>' + html + '</main>', {
    runScripts: 'outside-only', url: 'https://preview.invalid/', pretendToBeVisual: true
  });
  const w = dom.window;
  t.after(() => w.close());
  const doc = w.document;
  const scrolls = [], calls = [];
  w.scrollTo = () => {};
  w.matchMedia = () => ({ matches: true });
  w.HTMLElement.prototype.scrollIntoView = function() { scrolls.push(this); };
  Object.defineProperty(w.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
  w.Element.prototype.getBoundingClientRect = function() {
    if (this.hidden) return new w.DOMRect();
    if (this.matches('.dot')) return new w.DOMRect(this.id[0] === 'l' ? 280 : 370, Number(this.id[1]) * 60, 18, 18);
    if (this.matches('main')) return new w.DOMRect(80, 20, 700, 500);
    if (this.matches('input,select')) return new w.DOMRect(80, 240, 120, 40);
    return new w.DOMRect(80, 120, 320, 48);
  };
  const exec = file => vm.runInContext(fs.readFileSync(file, 'utf8'), dom.getInternalVMContext(), { filename: file });
  exec('tests/fixtures/ui-chrome.js');
  const fallback = w.chrome.runtime.sendMessage;
  w.chrome.runtime.sendMessage = (msg, callback) => {
    calls.push(msg);
    if (msg.type === 'AI_GET_CONFIG') return callback({ ok: true, config: { hasKey: true, verifyBeforeFill: true, maxTasks: 5 } });
    if (['API_SOLVE', 'API_RETRY'].includes(msg.type)) return callback({ ok: true, data: { answer: result } });
    return fallback(msg, callback);
  };
  for (const file of JSON.parse(fs.readFileSync('extension/manifest.json')).content_scripts[0].js) exec('extension/' + file);
  const panel = doc.querySelector('#cdz-helper-root').shadowRoot;
  const ui = id => panel.getElementById(id);
  await sleep(15);
  const run = async () => {
    ui('btn-autopilot').click();
    await sleep(10);
    for (let i = 0; i < 250 && /Остановить/.test(ui('btn-autopilot').textContent); i++) await sleep(25);
    assert.doesNotMatch(ui('btn-autopilot').textContent, /Остановить/, 'Автопрохождение зависло');
    return ui('err-box').textContent;
  };
  return { w, doc, ui, calls, scrolls, run };
}

test('panel goes from verified answer to a hidden radio with external label, then waits for Ответить', async t => {
  const p = await panel(t, choices + '<button disabled>Ответить</button><button>Сдать работу</button>');
  const save = p.doc.querySelector('button');
  const actions = [];
  p.doc.addEventListener('change', e => {
    actions.push([e.target.id, !p.ui('auto-pointer')?.hidden]);
    setTimeout(() => { save.disabled = false; }, 270);
  });
  save.onclick = () => { actions.push(['save', !p.ui('auto-pointer')?.hidden]); save.disabled = true; };
  save.nextElementSibling.onclick = () => actions.push(['submit']);
  assert.equal(await p.run(), '');
  assert.deepEqual(actions, [['b', true], ['save', true]]);
  assert.ok(p.calls.some(m => m.type === 'API_RETRY'));
  assert.ok(p.calls.find(m => m.type === 'API_SOLVE').payload.text.includes('2) Союзные слова'));
  assert.ok(p.scrolls.includes(p.doc.querySelector('label[for=b]')));
  assert.equal(p.ui('auto-pointer').hidden, true);
  assert.equal(p.ui('btn-stop-now').hidden, true);
});

test('panel reports an unsupported task and clears stale progress', async t => {
  const p = await panel(t, '<div draggable="true">Переместите карточку</div><button>Ответить</button>');
  let clicks = 0;
  p.doc.querySelector('button').onclick = () => clicks++;
  assert.match(await p.run(), /другой способ ввода/);
  assert.equal(clicks, 0);
  assert.equal(p.ui('status-box').hidden, true);
});

test('ordinary aria choices wait for asynchronous changes without option indexes', async t => {
  const p = await panel(t, '<div role="radio" aria-checked="false">Река</div><div role="radio" aria-checked="false">Море</div>',
    { ...answer, options: [], answer_indexes: [], answer: 'Море' });
  const second = p.doc.querySelectorAll('[role=radio]')[1];
  second.onclick = () => setTimeout(() => second.setAttribute('aria-checked', 'true'), 260);
  assert.equal(await p.run(), '');
  assert.equal(second.getAttribute('aria-checked'), 'true');
});

test('opening a dropdown during inspection can send Escape without cancelling the run', async t => {
  const p = await panel(t, '<button role="combobox" aria-controls="list">Выберите ответ</button>' +
    '<div role="listbox" id="list" hidden><div role="option">Море</div><div role="option">Озеро</div></div>',
    { ...answer, answer: 'Пропуск 1: Озеро', answer_indexes: [], options: [] });
  const box = p.doc.querySelector('button');
  const list = p.doc.getElementById('list');
  let closed = 0;
  box.onclick = () => { list.hidden = false; };
  p.doc.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !list.hidden) { closed++; list.hidden = true; }
  });
  list.onclick = e => { box.textContent = e.target.textContent; list.hidden = true; };
  assert.equal(await p.run(), '');
  assert.ok(closed > 0);
  assert.equal(box.textContent, 'Озеро');
});

const cards = '<p>Распределите слова на группы.</p>' +
  '<div>Существительные<i class="dot" id="l1"></i></div><div>Глаголы<i class="dot" id="l2"></i></div>' +
  '<div><i class="dot" id="r1" data-connected-to="l1"></i>Река</div><div><i class="dot" id="r2"></i>Бежать</div>' +
  '<div><i class="dot" id="r3"></i>Море</div><button disabled>Ответить</button>';
const groupAnswer = { ...answer, answer: 'Река → Существительные; Глаголы → Бежать; Море → Существительные', options: [], answer_indexes: [] };
test('matching connects every remaining card, confirms each wire and only then presses Ответить', async t => {
  const p = await panel(t, cards, groupAnswer);
  const events = [];
  const save = p.doc.querySelector('button');
  let start;
  p.doc.onpointerdown = e => { start = e.target; };
  p.doc.onpointerup = e => {
    events.push(start.id + '-' + e.target.id);
    start.dataset.connectedTo = e.target.id;
    if (events.length === 2) save.disabled = false;
  };
  save.onclick = () => { events.push('save'); save.disabled = true; };
  assert.equal(await p.run(), '');
  assert.deepEqual(events, ['r2-l2', 'r3-l1', 'save']);
  assert.match(p.calls.find(m => m.type === 'API_SOLVE').payload.text, /Слева:[\s\S]*Справа:/);
});

test('partial mapping produces no drags or saves', async t => {
  const p = await panel(t, cards, { ...groupAnswer, answer: 'Река → Существительные; Глаголы → Бежать' });
  let interactions = 0;
  p.doc.addEventListener('pointerdown', () => interactions++);
  p.doc.querySelector('button').onclick = () => interactions++;
  assert.match(await p.run(), /каждой карточки/);
  assert.equal(interactions, 0);
});

test('unconfirmed wire aborts before the next connection or save', async t => {
  const p = await panel(t, cards, groupAnswer);
  let drags = 0, saves = 0;
  p.doc.addEventListener('pointerdown', () => drags++);
  const save = p.doc.querySelector('button');
  save.disabled = false;
  save.onclick = () => saves++;
  assert.match(await p.run(), /не подтвердила линию/);
  assert.equal(drags, 1);
  assert.equal(saves, 0);
});
