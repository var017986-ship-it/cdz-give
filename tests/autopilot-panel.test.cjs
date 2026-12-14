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

async function panel(t, html, result = answer, { raw = false, autoSubmit = false } = {}) {
  const dom = new JSDOM(raw ? html : '<main><h1>' + question + '</h1>' + html + '</main>', {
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
    if (this.closest('[hidden]')) return new w.DOMRect();
    if (this.matches('nav button')) return new w.DOMRect(30, 80 + Number(this.textContent) * 55, 46, 46);
    if (this.matches('nav')) return new w.DOMRect(20, 130, 64, 230);
    if (this.matches('.dot')) return new w.DOMRect(this.id[0] === 'l' ? 280 : 370, Number(this.id[1]) * 60, 18, 18);
    if (this.matches('main, .layout, .paper')) return new w.DOMRect(80, 20, 700, 500);
    if (this.matches('input,select')) return new w.DOMRect(80, 240, 120, 40);
    return new w.DOMRect(80, 120, 320, 48);
  };
  const exec = file => vm.runInContext(fs.readFileSync(file, 'utf8'), dom.getInternalVMContext(), { filename: file });
  exec('tests/fixtures/ui-chrome.js');
  const fallback = w.chrome.runtime.sendMessage;
  w.chrome.runtime.sendMessage = (msg, callback) => {
    calls.push(msg);
    if (msg.type === 'AI_GET_CONFIG') return callback({ ok: true, config: { hasKey: true, verifyBeforeFill: true, maxTasks: 5, autoSubmit } });
    if (['API_SOLVE', 'API_RETRY'].includes(msg.type)) return callback({ ok: true, data: { answer: typeof result === 'function' ? result(msg) : result } });
    return fallback(msg, callback);
  };
  for (const file of JSON.parse(fs.readFileSync('extension/manifest.json')).content_scripts[0].js) exec('extension/' + file);
  const panel = doc.querySelector('#cdz-helper-root').shadowRoot;
  const ui = id => panel.getElementById(id);
  await sleep(15);
  const run = async () => {
    ui('btn-autopilot').click();
    await sleep(10);
    for (let i = 0; i < 640 && /Остановить/.test(ui('btn-autopilot').textContent); i++) await sleep(25);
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

test('four unnamed div questions: restrict input to five checkboxes, confirm each save, then finish only when enabled', async t => {
  const captions = ['Озеро у дороги.', 'Река впадает в море.', 'На юге есть горы.', 'На севере лес.', 'Канал в центре.'];
  const steps = [[1,2], [0,4], [2,3], [0,1]];
  const tabs = steps.map((_, i) => '<button aria-selected="' + (i === 0) + '">' + (i + 1) + '</button>').join('');
  const layout = '<div class="layout"><header>Профиль ученика</header><nav>' + tabs + '</nav>' +
    '<aside><label><input id="other" type="checkbox" checked>Уведомления</label></aside>' +
    '<div class="paper"></div><footer><span>0 / 4 отвечено</span><button>Завершить досрочно</button></footer></div>';
  let step = 0;
  const saves = [], submitted = [], statuses = [];
  const p = await panel(t, layout, () => ({ ...answer, id: 100 + step, options: captions,
    answer_indexes: steps[step], answer: steps[step].map(i => captions[i]).join('; ') }),
    { raw: true, autoSubmit: true });
  const paper = p.doc.querySelector('.paper');
  const finish = p.doc.querySelector('footer button');
  finish.onclick = () => submitted.push(saves.length);
  function render() {
    const variants = captions.map((value, i) => '<div><input hidden type="checkbox" id="c' + i +
      '"><label for="c' + i + '">' + value + '</label></div>').join('');
    paper.innerHTML = '<div>Задание ' + (step + 1) + '. Изучите карту и выберите два утверждения.</div>' +
      '<div><div>' + variants + '</div><div><button disabled><span>Ответить</span></button></div></div>';
    const button = paper.querySelector('button');
    paper.onchange = () => { button.disabled = paper.querySelectorAll(':checked').length !== 2; };
    button.onclick = () => {
      statuses.push(p.ui('task-bar').querySelector('[data-task-num="' + (step + 1) + '"]').title);
      saves.push([step, ...[...paper.querySelectorAll(':checked')].map(el => el.id)]);
      button.disabled = true;
      const count = saves.length;
      setTimeout(() => {
        p.doc.querySelector('footer span').textContent = count + ' / 4 отвечено';
        if (count === 4) finish.textContent = 'Завершить тест';
      }, count === 4 ? 640 : 90);
    };
  }
  render();
  p.doc.querySelector('nav').onclick = e => {
    step = Number(e.target.textContent) - 1;
    for (const tab of p.doc.querySelectorAll('nav button')) tab.setAttribute('aria-selected', String(tab === e.target));
    render();
  };
  assert.equal(await p.run(), '');
  assert.deepEqual(saves, steps.map((pair, i) => [i, ...pair.map(n => 'c' + n)]));
  assert.deepEqual(submitted, [4]);
  assert.deepEqual(statuses, Array(4).fill('Есть разбор'));
  assert.equal(p.ui('task-bar').querySelectorAll('[title="Заполнено"]').length, 4);
  assert.ok(p.doc.querySelector('#other').checked);
  const solves = p.calls.filter(msg => msg.type === 'API_SOLVE');
  assert.equal(solves.length, 4);
  for (const [i, msg] of solves.entries()) {
    assert.ok(msg.payload.text.includes('Задание ' + (i + 1)));
    assert.doesNotMatch(msg.payload.text, /Профиль|Уведомления|отвечено/);
  }
});

test('a detached response bar works with a bounded group of hidden radio inputs', async t => {
  const p = await panel(t, '<div class="paper"><div>' + question + '</div>' + choices +
    '</div><footer><button disabled>Ответить</button></footer>', answer, {raw: true});
  const button = p.doc.querySelector('footer button');
  let saved = 0;
  p.doc.onchange = () => { button.disabled = false; };
  button.onclick = () => { saved++; button.disabled = true; };
  assert.equal(await p.run(), '');
  assert.equal(p.doc.querySelector('#b').checked,true);
  assert.equal(saved,1);
});

test('two unrelated answer forms never trigger a model call or a checkbox click', async t => {
  const block = id => '<div><label><input type="checkbox">' + id + '</label><label><input type="checkbox">Б</label><button>Ответить</button></div>';
  const p = await panel(t, block('Первый') + block('Второй'), answer, {raw: true});
  assert.ok(await p.run());
  assert.equal(p.calls.filter(m => ['CAPTURE_TAB','API_SOLVE','API_RETRY'].includes(m.type)).length, 0);
  assert.equal(p.doc.querySelectorAll(':checked').length, 0);
});

test('options with punctuation and quotes still climb to include the prompt and match numbered AI options', async t => {
  const opt1 = 'Был ли подписан «Туркманчайский договор»?';
  const opt2 = 'Укажите дату входа в состав империи?';
  const layout = '<div class="layout"><header>МЭШ</header>' +
    '<div class="paper"><div><img alt="Карта" width="320" height="200"></div><div>Задание 1. Изучите схему.</div>' +
    '<div><div><input hidden type="checkbox" id="q1"><label for="q1">' + opt1 + '</label>' +
    '<input hidden type="checkbox" id="q2"><label for="q2">' + opt2 + '</label></div>' +
    '<div><button disabled><span>Ответить</span></button></div></div></div>' +
    '<div class="bar"><span>0 / 1 отвечено</span><button>Завершить досрочно</button></div></div>';
  const p = await panel(t, layout, {
    ...answer,
    options: ['1) Был ли подписан "Туркманчайский договор"?', '2) ' + opt2],
    answer_indexes: [0],
    answer: 'Был ли подписан "Туркманчайский договор"?',
  }, { raw: true });
  const btn = p.doc.querySelector('.paper button');
  let saved = 0;
  p.doc.querySelector('.paper').onchange = () => { btn.disabled = !p.doc.querySelector('#q1').checked; };
  btn.onclick = () => {
    saved++;
    btn.disabled = true;
    p.doc.querySelector('.bar span').textContent = '1 / 1 отвечено';
  };
  assert.equal(await p.run(), '');
  assert.equal(saved, 1);
  assert.equal(p.doc.querySelector('#q1').checked, true);
  assert.equal(p.doc.querySelector('#q2').checked, false);
  const solveText = p.calls.find(m => m.type === 'API_SOLVE').payload.text;
  assert.ok(solveText.includes('Изучите схему'));
  assert.doesNotMatch(solveText, /Завершить досрочно|отвечено/);
});

test('detached response bar works for a single text input question', async t => {
  const layout = '<div class="layout"><div class="paper"><div>Задание 1. Сколько букв в слове «река»?</div>' +
    '<input type="text" aria-label="Ответ"></div><footer><button disabled>Ответить</button></footer></div>';
  const p = await panel(t, layout, { ...answer, options: [], answer_indexes: [], answer: '4' }, { raw: true });
  const input = p.doc.querySelector('input');
  const btn = p.doc.querySelector('footer button');
  let saved = 0;
  input.oninput = () => { btn.disabled = input.value !== '4'; };
  btn.onclick = () => { saved++; btn.disabled = true; };
  assert.equal(await p.run(), '');
  assert.equal(input.value, '4');
  assert.equal(saved, 1);
});

test('div-based custom dropdowns with answered tabs resume from question 3 and fill portal popups', async t => {
  const layout = '<div class="layout"><header>МЭШ</header><nav>' +
    '<button class="styles_answered__1">1</button><button class="styles_answered__2">2</button>' +
    '<button aria-selected="true">3</button><button>4</button></nav>' +
    '<div class="paper"></div>' +
    '<div class="bar"><button>Завершить досрочно</button><span>2 / 4 отвечено</span></div></div>';
  let step = 3;
  const filled = [];
  const p = await panel(t, layout, () => step === 3
    ? { ...answer, id: 303, options: [], answer_indexes: [], answer: 'Пропуск 1: адреналин; Пропуск 2: кальция; Пропуск 3: калия' }
    : { ...answer, id: 304, options: ['Да', 'Нет'], answer_indexes: [0], answer: 'Да' },
    { raw: true });
  const paper = p.doc.querySelector('.paper');
  const statusSpan = p.doc.querySelector('.bar span');
  const dropdownChoices = [['адреналин', 'инсулин'], ['кальция', 'натрия'], ['калия', 'железа']];
  let portal = null;
  const closePortal = () => { portal?.remove(); portal = null; };
  p.doc.addEventListener('keydown', e => { if (e.key === 'Escape') closePortal(); });
  function renderQ3() {
    paper.innerHTML = '<div><img alt="Сердце" width="320" height="200"></div>' +
      '<div>Прочитайте текст "Регуляция деятельности сердца" и вставьте пропущенные слова.</div>' +
      '<div>Гормон <div class="dd0">Ответ не указан...</div>, ионы <div class="dd1">Ответ не указан...</div> и <div class="dd2">Ответ не указан...</div>.</div>' +
      '<div><button disabled><span>Ответить</span></button></div>';
    const save = paper.querySelector('button');
    const triggers = [0, 1, 2].map(i => paper.querySelector('.dd' + i));
    triggers.forEach((tr, idx) => {
      tr.onclick = () => {
        closePortal();
        portal = p.doc.createElement('div');
        portal.className = 'popover-portal';
        portal.innerHTML = '<ul>' + dropdownChoices[idx].map(opt => '<li>' + opt + '</li>').join('') + '</ul>';
        portal.onclick = e => {
          const li = e.target.closest('li');
          if (!li) return;
          tr.textContent = li.textContent;
          tr.className = 'filled-dd-' + idx;
          closePortal();
          if (triggers.every(t => !/Ответ не указан/.test(t.textContent))) save.disabled = false;
        };
        p.doc.body.append(portal);
      };
    });
    save.onclick = () => {
      filled.push(triggers.map(t => t.textContent));
      save.disabled = true;
      statusSpan.textContent = '3 / 4 отвечено';
    };
  }
  function renderQ4() {
    closePortal();
    paper.innerHTML = '<div>Задание 4. Выберите верный вариант.</div>' +
      '<div><input hidden type="radio" name="q4" id="y"><label for="y">Да</label>' +
      '<input hidden type="radio" name="q4" id="n"><label for="n">Нет</label></div>' +
      '<div><button disabled><span>Ответить</span></button></div>';
    const save = paper.querySelector('button');
    paper.onchange = () => { save.disabled = false; };
    save.onclick = () => {
      filled.push(['Да']);
      save.disabled = true;
      statusSpan.textContent = '4 / 4 отвечено';
    };
  }
  renderQ3();
  p.doc.querySelector('nav').onclick = e => {
    const btn = e.target.closest('button');
    if (!btn) return;
    step = Number(btn.textContent);
    for (const tab of p.doc.querySelectorAll('nav button')) tab.setAttribute('aria-selected', String(tab === btn));
    if (step === 3) renderQ3();
    else if (step === 4) renderQ4();
  };
  assert.equal(await p.run(), '');
  assert.deepEqual(filled, [['адреналин', 'кальция', 'калия'], ['Да']]);
  assert.equal(statusSpan.textContent, '4 / 4 отвечено');
  const q3Solve = p.calls.find(m => m.type === 'API_SOLVE').payload.text;
  assert.match(q3Solve, /адреналин \| инсулин/);
  assert.match(q3Solve, /калия \| железа/);
});
