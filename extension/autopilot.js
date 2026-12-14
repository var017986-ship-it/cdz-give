(() => {
  if (globalThis.CdzAutopilot) return;
  const normalize = (value) => String(value ?? '').normalize('NFKC').toLowerCase().replace(/ё/g, 'е').replace(/[‐‑‒–—−]/g, '-').replace(/[«»„“”]/g, '"').replace(/[‘’]/g, "'").replace(/[\u00ad\u200b]/g, '').replace(/\s+/g, ' ').trim();
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const signature = (a) => JSON.stringify([a.answer, a.answer_indexes || [], a.options || []]);
  const finishLabel = /^(завершить|завершить тест|завершить тестирование|завершить прохождение|завершить выполнение|завершить попытку|завершить экзамен|завершить работу|сдать|сдать работу)$/;
  function answerButtons(root, visible) {
    return [...root.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]')]
      .filter(el => visible(el) && /^(ответить|проверить|сохранить ответ)$/.test(normalize(el.innerText || el.value || el.getAttribute('aria-label'))));
  }
  function officialOutcomes(document) {
    const results = new Map();
    for (const el of document.querySelectorAll('[data-task-number], [data-question-number]')) {
      if (el.closest('#cdz-helper-root')) continue;
      const number = Number(el.getAttribute('data-task-number') || el.getAttribute('data-question-number'));
      if (!Number.isInteger(number) || number < 1 || number > 100) continue;
      const flag = el.getAttribute('data-correct');
      const result = normalize(el.getAttribute('data-result'));
      let value = flag === 'true' || result === 'correct' ? true : flag === 'false' || result === 'incorrect' ? false : null;
      if (value === null) continue;
      if (results.has(number) && results.get(number) !== value) results.set(number, null);
      else if (!results.has(number)) results.set(number, value);
    }
    return results;
  }
  function exact(items, value, text = (item) => item.textContent) {
    const matches = items.filter((item) => normalize(text(item)) === normalize(value));
    if (matches.length !== 1) throw new Error(`Неоднозначный элемент для ответа «${String(value).slice(0, 60)}». Заполните его вручную.`);
    return matches[0];
  }
  function create(bridge) {
    let running = false;
    let stopped = false;
    const visible = (el) => el && !el.closest('#cdz-helper-root') && bridge.visible(el);
    function check() { if (stopped || bridge.stopped()) throw new Error('Автопрохождение остановлено.'); }
    function stop() { stopped = true; bridge.stop(); }
    function snapshot() {
      const scan = bridge.scan();
      return normalize(scan.taskRoot?.innerText || '').slice(0, 18000);
    }
    function progress() {
      const m = bridge.pageText?.().match(/(\d+)\s*\/\s*(\d+)\s*отвечено/i);
      return m && { done: Number(m[1]), total: Number(m[2]) };
    }
    function questionId() {
      const { taskRoot, tabsInfo } = bridge.scan();
      const active = tabsInfo.tabs[tabsInfo.activeIndex]?.num;
      const heading = taskRoot?.querySelector('h1,h2,h3,[role="heading"]')?.innerText;
      return JSON.stringify([active, normalize(heading)]);
    }
    const disabled = el => !el || el.matches(':disabled, [aria-disabled="true"]') || Boolean(el.closest('[inert]'));
    async function until(test, timeout = 1600) {
      const start = Date.now();
      do {
        check();
        const value = test();
        if (value) return value;
        await wait(80);
      } while (Date.now() - start < timeout);
      check();
      return false;
    }
    async function point(el, label, surface = el) {
      check();
      if (!el?.isConnected || !visible(surface) || disabled(el)) throw new Error('Элемент задания недоступен. Проверьте страницу.');
      bridge.status(label);
      await bridge.point?.(surface, label);
      check();
      if (!el.isConnected || !visible(surface) || disabled(el)) throw new Error('Элемент изменился перед действием. Проверьте страницу.');
    }
    async function click(el, label, guard) {
      await point(el, label);
      check();
      guard?.();
      el.click();
    }
    function buttons(pattern, root = document, includeDisabled = false) {
      return [...root.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]')].filter(el =>
        visible(el) && (includeDisabled || !disabled(el)) && pattern.test(normalize(el.innerText || el.value || el.getAttribute('aria-label'))));
    }
    function oneButton(pattern, root, includeDisabled) {
      const matches = buttons(pattern, root, includeDisabled);
      if (matches.length > 1) throw new Error('На странице несколько одинаковых кнопок действия. Продолжите вручную.');
      return matches[0];
    }
    function saveButton(scan = bridge.scan()) {
      const local = answerButtons(scan.taskRoot, visible);
      if (local.length > 1) throw new Error('Вижу несколько кнопок ответа. Откройте одно задание.');
      return local[0] || oneButton(/^(ответить|сохранить ответ)$/, document, true);
    }
    function requireTask(scan) {
      if (!scan.taskRoot || scan.taskRoot === document.body || scan.taskRoot === document.documentElement) {
        throw new Error('Не удалось отделить задание от остальной страницы. Откройте один вопрос с вариантами и кнопкой «Ответить».');
      }
      saveButton(scan);
    }
    async function saveAnswer() {
      if (!saveButton()) return;
      const button = await until(() => {
        const current = saveButton();
        return !disabled(current) && current;
      }, 2500);
      if (!button) throw new Error('Кнопка «Ответить» осталась недоступной. Проверьте заполнение задания.');
      const before = snapshot();
      const beforeQuestion = questionId();
      const count = progress();
      await click(button, 'Сохраняю ответ', () => {
        if (saveButton() !== button || snapshot() !== before) throw new Error('Задание изменилось перед сохранением.');
      });
      bridge.status('Жду подтверждения ответа…');
      await wait(300);
      const accepted = await until(() => {
        if (count) {
          const next = progress();
          return (next?.total === count.total && next.done > count.done) ||
            questionId() !== beforeQuestion ||
            (!next && /тест заверш[её]н|работа завершена|итоговый результат|результаты теста/i.test(bridge.pageText()));
        }
        const current = saveButton();
        return !current || disabled(current) ||
          /ответ (?:сохран[её]н|принят)|ответили верно/i.test(bridge.pageText?.() || '') ||
          (!button.isConnected && snapshot() !== before);
      }, count ? 5000 : 2500);
      if (!accepted) throw new Error('Нажал «Ответить», но страница не подтвердила сохранение. Проверьте ответ.');
    }
    async function changed(before, timeout = 6000) {
      const start = Date.now();
      while (Date.now() - start < timeout) { check(); await wait(160); if (snapshot() !== before) return true; }
      return false;
    }
    function control(choice) {
      const selector = 'input[type="radio"],input[type="checkbox"],[role="radio"],[role="checkbox"]';
      if (choice.control) return choice.control;
      if (choice.el.matches(selector)) return choice.el;
      return choice.el.control || choice.el.querySelector(selector);
    }
    const checked = (el) => Boolean(el && (el.matches('input') ? el.checked : el.getAttribute('aria-checked') === 'true'));
    const radio = el => el.matches('input[type="radio"],[role="radio"]');
    async function applyChoices(answer, scan) {
      const indexes = answer.answer_indexes?.length ? answer.answer_indexes : Number.isInteger(answer.answer_index) && answer.answer_index >= 0 ? [answer.answer_index] : [];
      const texts = indexes.length ? indexes.map(index => answer.options?.[index]) : [answer.answer];
      if (!texts.every(normalize)) throw new Error('ИИ не указал варианты для выбора.');
      const choices = scan.choiceEls;
      const find = (list, text) => {
        const direct = list.filter(item => normalize(item.text) === normalize(text));
        if (direct.length === 1) return direct[0];
        if (!direct.length) {
          const stripped = String(text ?? '').replace(/^\s*\d+\s*[.)]\s+/, '');
          if (stripped !== text) return exact(list, stripped, item => item.text);
        }
        return exact(list, text, item => item.text);
      };
      const selected = texts.map(text => find(choices, text));
      const wanted = new Set(selected.map(item => normalize(item.text)));
      const keys = choices.map(item => normalize(item.text));
      if (keys.some(key => !key) || new Set(keys).size !== keys.length) throw new Error('Неоднозначные подписи вариантов. Выберите ответ вручную.');
      if (choices.some(item => disabled(control(item)))) throw new Error('Поле выбора недоступно.');
      const single = radio(control(choices[0]));
      if (choices.some(item => radio(control(item)) !== single)) throw new Error('В одном задании несколько типов выбора. Проверьте ответ вручную.');
      if (single && selected.length !== 1) throw new Error('Модель выбрала несколько ответов для одиночного выбора.');
      const direct = choices.find(item => normalize(item.text) === normalize(answer.answer));
      if (single && direct && !wanted.has(normalize(direct.text))) throw new Error('Номер варианта и текст ответа ИИ расходятся. Проверьте ответ.');
      function freshChoices() {
        const current = bridge.scan().choiceEls;
        if (current.length !== keys.length) return null;
        const byText = new Map(current.map(item => [normalize(item.text), item]));
        if (!keys.every(key => byText.has(key))) return null;
        return byText;
      }
      for (const [index, key] of keys.entries()) {
        check();
        const desired = wanted.has(key);
        if (!desired && single) continue;
        const item = freshChoices()?.get(key);
        if (!item || disabled(control(item))) throw new Error('Варианты ответа изменились. Проверьте задание.');
        const el = control(item);
        if (checked(el) === desired) continue;
        const label = item.label || (item.el.matches('label') && item.el.control === el ? item.el : null);
        const surface = visible(el) ? el : label || item.el;
        const action = (desired ? 'Выбираю вариант ' : 'Снимаю отметку ') + (index + 1);
        await point(el, action, surface);
        check();
        const current = freshChoices()?.get(key);
        if (!current || control(current) !== el || (label && (!label.isConnected || label.control !== el))) throw new Error('Вариант изменился перед нажатием.');
        if (checked(el) !== desired) (label || el).click();
        const confirmed = await until(() => {
          const fresh = freshChoices()?.get(key);
          return fresh && checked(control(fresh)) === desired;
        });
        if (!confirmed) throw new Error('Страница не подтвердила выбор варианта. Проверьте ответ вручную.');
      }
      await wait(120);
      check();
      const final = freshChoices();
      if (!final || keys.some(key => checked(control(final.get(key))) !== wanted.has(key))) {
        throw new Error('Страница не сохранила все отметки. Проверьте ответ вручную.');
      }
    }
    function inputValue(el, value) {
      let native = el.matches('input,textarea,math-field,[contenteditable="true"]') ? el : el.querySelector('input,textarea');
      if (!native || native.disabled || native.readOnly) throw new Error('Неподдерживаемый редактор ответа. Заполните поле вручную.');
      if (native.matches('input') && !['text', 'number', 'search', ''].includes(native.type)) throw new Error('Тип поля не подходит для ответа.');
      native.focus();
      if (native.matches('input,textarea')) {
        const prototype = native.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value').set.call(native, value);
      } else if (native.isContentEditable) native.textContent = value;
      else native.value = value;
      native.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
      native.dispatchEvent(new Event('change', { bubbles: true }));
      native.blur();
      return native;
    }
    async function selectValue(el, value, index = -1) {
      if (el.matches('select')) {
        const option = exact([...el.options], value, (item) => item.text);
        if (disabled(option)) throw new Error('Вариант списка недоступен.');
        await point(el, 'Выбираю значение списка');
        check();
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, option.value);
        el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
        await wait(100);
        if (el.value !== option.value) throw new Error('Список не принял выбранный ответ.');
        return;
      }
      const wanted = normalize(value);
      const currentText = normalize(el.innerText || el.textContent);
      if (currentText === wanted) return;
      const snap = bridge.dropdownSnapshot?.(el);
      await click(el, 'Открываю список');
      let opened = { popup: null, items: [] };
      let retriedMouse = false;
      const started = Date.now();
      const option = await until(() => {
        if (bridge.dropdownOptions && snap) {
          opened = bridge.dropdownOptions(el, snap);
        } else {
          const popup = document.getElementById(el.getAttribute('aria-controls')) || document;
          const items = [...popup.querySelectorAll('[role="option"], [role="menuitemradio"], [role="listbox"] label, [role="listbox"] li')]
            .filter(visible)
            .map(item => ({ el: item, text: item.innerText }));
          opened = { popup: items.length ? popup : null, items };
        }
        if (!opened.items.length) {
          if (!retriedMouse && Date.now() - started >= 260 && el.isConnected) {
            retriedMouse = true;
            el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
            el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
            el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
            el.click();
          }
          return false;
        }
        const matches = opened.items.filter(item => normalize(item.text) === wanted);
        if (matches.length > 1) throw new Error(`Неоднозначный элемент для ответа «${String(value).slice(0, 60)}». Заполните его вручную.`);
        return matches[0]?.el || false;
      }, 2000);
      if (!option) {
        if (opened.popup || opened.items.length) await bridge.closeDropdown?.(el, opened.popup, snap);
        throw new Error(opened.items.length
          ? `Вариант «${String(value).slice(0, 60)}» не найден в открытом списке.`
          : 'Не удалось открыть список вариантов.');
      }
      await click(option, 'Выбираю значение списка');
      const confirmed = await until(() => {
        const target = el.isConnected ? el : (index >= 0 ? bridge.scan().dropdownEls[index]?.el : null);
        if (!target) return false;
        const text = normalize(target.innerText || target.textContent);
        return text === wanted || text.includes(wanted);
      }, 1800);
      if (!confirmed) throw new Error('Не удалось подтвердить значение списка.');
    }
    async function apply(answer) {
      const scan = bridge.scan();
      requireTask(scan);
      if (scan.choiceEls.length && (scan.inputEls.length || scan.dropdownEls.length)) throw new Error('В задании одновременно есть варианты и поля. Проверьте ответ вручную.');
      if (scan.choiceEls.length && !scan.inputEls.length && !scan.dropdownEls.length) return applyChoices(answer, scan);
      const dropdowns = scan.dropdownEls || [];
      const inputs = scan.inputEls || [];
      if (scan.board && !dropdowns.length && !inputs.length) {
        return globalThis.CdzMatching.fill(scan.board, bridge.parseMatching(answer.answer)?.pairs, {
          point, check, until, visible, drag: bridge.drag,
        });
      }
      let pairs = bridge.parseBlanks(answer.answer, dropdowns.length, inputs.length);
      if (!pairs.length && inputs.length === 1 && !dropdowns.length) pairs = [{ kind: 'input', num: 1, value: answer.answer }];
      if (!pairs.length && dropdowns.length === 1 && !inputs.length) pairs = [{ kind: 'dropdown', num: 1, value: answer.answer }];
      if (pairs.length !== inputs.length + dropdowns.length || !pairs.length) throw new Error('Для этого задания нужен другой способ ввода: например, перетаскивание или специальный редактор. Ответ показан в панели; заполните его вручную.');
      const used = new Set();
      for (const pair of pairs) {
        const list = pair.kind === 'input' ? inputs : dropdowns;
        if (!list[pair.num - 1] || used.has(pair.kind + pair.num)) throw new Error('ИИ не сопоставил ответ со всеми полями.');
        used.add(pair.kind + pair.num);
      }
      for (const pair of pairs) {
        check();
        const initialList = pair.kind === 'input' ? inputs : dropdowns;
        const initialEl = initialList[pair.num - 1]?.el;
        let el = initialEl?.isConnected ? initialEl : null;
        if (!el) {
          const fresh = bridge.scan();
          const freshList = pair.kind === 'input' ? fresh.inputEls : fresh.dropdownEls;
          if (freshList.length === initialList.length) el = freshList[pair.num - 1]?.el;
        }
        if (!el) throw new Error('Поля задания изменились во время заполнения.');
        if (pair.kind === 'input') {
          await point(el, 'Заполняю поле ' + pair.num);
          check();
          inputValue(el, pair.value); await wait(100);
          const current = el.isConnected ? el : bridge.scan().inputEls[pair.num - 1]?.el;
          const actual = current?.matches?.('input,textarea,math-field') ? current.value : (current?.textContent ?? bridge.scan().inputEls[pair.num - 1]?.value);
          if (normalize(actual) !== normalize(pair.value)) throw new Error('Страница не приняла введённое значение.');
        } else await selectValue(el, pair.value, pair.num - 1);
      }
    }
    async function run() {
      if (running) { stop(); return; }
      if (bridge.busy()) throw new Error('Дождитесь завершения текущего разбора.');
      running = true; stopped = false; bridge.running(true);
      let completed = 0;
      let allDone = false;
      let platformFinished = false;
      try {
        const config = await bridge.config();
        check();
        if (config.mode === 'byok' && !config.hasKey) throw new Error('Сначала добавьте свой API-ключ в «Ключи и модели».');
        const initial = bridge.scan();
        const { tabs, activeIndex } = initial.tabsInfo;
        const start = progress();
        // Continue from the open question when the platform already reports saved work.
        const resume = activeIndex > 0 && start?.total === tabs.length && start.done > 0;
        const targets = tabs.length ? tabs.slice(resume ? activeIndex : 0)
          .filter(tab => tab.el.getAttribute('data-answered') !== 'true')
          .sort((a, b) => a.num - b.num) : null;
        if (targets && !targets.length) throw new Error('Нет заданий для заполнения. Проверьте уже сохранённые ответы.');
        const count = targets ? Math.min(targets.length, config.maxTasks) : config.maxTasks;
        const seen = new Set();
        for (let step = 0; step < count; step++) {
          check();
          if (targets) {
            const switched = await bridge.navigate(targets[step].num, targets[step].el, click);
            check(); if (!switched.changed) throw new Error('Не удалось открыть следующее задание.');
          }
          requireTask(bridge.scan());
          const before = snapshot();
          const originalQuestion = questionId();
          if (seen.has(before)) throw new Error('Страница осталась на уже обработанном задании.');
          seen.add(before);
          bridge.status(`Автопрохождение · задание ${step + 1}`);
          let result = await bridge.solve();
          check();
          if (!result?.answer) throw new Error('ИИ не смог решить задание.');
          if (snapshot() !== before) throw new Error('Вопрос изменился во время запроса к ИИ. Ответ не будет введён.');
          if (config.verifyBeforeFill) {
            bridge.status('Независимо перепроверяю ответ…');
            result = await bridge.verify(result.answer.id); check(); bridge.accept(result);
          }
          if (snapshot() !== before) throw new Error('Задание изменилось во время перепроверки.');
          if (!(Number(result.answer.confidence) >= 0.8)) throw new Error('Модель не уверена в ответе. Проверьте задание вручную.');
          await apply(result.answer); check();
          if (questionId() !== originalQuestion) throw new Error('Во время заполнения открылся другой вопрос. Проверьте сохранение ответа.');
          const filled = snapshot();
          await saveAnswer(); check();
          bridge.applied(result.answer, signature(result.answer));
          completed++;
          bridge.status(`Заполнено заданий: ${completed}`);
          const pageText = bridge.pageText ? bridge.pageText() : '';
          if (/(тест заверш[её]н|работа завершена|итоговый результат|результаты теста)/i.test(pageText) && !buttons(/^(ответить|далее|следующее задание|следующий вопрос)$/i).length) {
            platformFinished = true; allDone = true; break;
          }
          if (targets) {
            const now = progress();
            allDone = completed === targets.length && (now ? now.done === now.total : targets.length === tabs.length);
            continue;
          }
          if (questionId() !== originalQuestion) continue;
          const next = oneButton(/^(далее|следующее задание|следующий вопрос)$/i);
          if (!next) {
            const now = progress();
            allDone = Boolean(oneButton(finishLabel)) && (!now || now.done === now.total);
            if (!allDone && snapshot() !== filled && saveButton() && !disabled(saveButton())) continue;
            break;
          }
          const current = snapshot();
          await click(next, 'Открываю следующий вопрос');
          if (!(await changed(current))) throw new Error('Следующий вопрос не загрузился.');
        }
        check();
        if (platformFinished) {
          bridge.checkResults();
          bridge.status(`Платформа показала завершение работы. Заполнено ${completed} заданий; проверьте результат.`);
        } else if (allDone && config.autoSubmit) {
          const finish = await until(() => oneButton(finishLabel), 2500);
          if (!finish) throw new Error('Ответы заполнены, но финальная кнопка сдачи не найдена.');
          await click(finish, 'Нажимаю кнопку сдачи', () => {
            const now = progress();
            if (oneButton(finishLabel) !== finish || (now && now.done !== now.total)) throw new Error('Сдача остановлена. Проверьте число сохранённых ответов.');
          });
          await wait(300); check();
          const dialogs = [...document.querySelectorAll('[role="dialog"], dialog[open]')].filter(visible);
          if (dialogs.length === 1) {
            const confirm = oneButton(/^(да|подтвердить|завершить|сдать|сдать работу)$/i, dialogs[0]);
            if (!confirm) throw new Error('Открыто окно сдачи. Подтвердите его вручную.');
            await click(confirm, 'Подтверждаю сдачу');
          }
          await wait(700); bridge.checkResults();
          bridge.status(`Сдача запрошена. Заполнено ${completed} заданий; проверьте результат платформы.`);
        } else {
          bridge.status((allDone ? 'Ответы заполнены. Финальная сдача отключена. Проверьте работу перед сдачей.' :
            'Проход остановлен. Проверьте оставшиеся задания.') + ' Заполнено за этот запуск — ' + completed + '.');
        }
      } catch (error) { bridge.error(error.message); }
      finally { running = false; bridge.running(false); }
    }
    function userInteraction(event) {
      if (event.isTrusted && !event.target.closest?.('#cdz-helper-root')) {
        bridge.invalidate();
        if (running) stop();
      }
    }
    document.addEventListener('keydown', (event) => {
      if (event.isTrusted && event.key === 'Escape' && running) stop();
      else userInteraction(event);
    }, true);
    document.addEventListener('pointerdown', userInteraction, true);
    return { run, stop, apply, get running() { return running; } };
  }
  globalThis.CdzAutopilot = { create, normalize, signature, officialOutcomes, answerButtons };
})();
