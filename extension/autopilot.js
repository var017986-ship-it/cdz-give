(() => {
  if (globalThis.CdzAutopilot) return;
  const normalize = (value) => String(value ?? '').normalize('NFKC').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const signature = (a) => JSON.stringify([a.answer, a.answer_indexes || [], a.options || []]);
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
    function buttons(pattern, root = document) {
      return [...root.querySelectorAll('button, [role="button"], input[type="submit"]')].filter((el) => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' && pattern.test(normalize(el.innerText || el.value || el.getAttribute('aria-label'))));
    }
    function oneButton(pattern, root) {
      const matches = buttons(pattern, root);
      if (matches.length > 1) throw new Error('На странице несколько одинаковых кнопок действия. Продолжите вручную.');
      return matches[0];
    }
    async function changed(before, timeout = 6000) {
      const start = Date.now();
      while (Date.now() - start < timeout) { check(); await wait(160); if (snapshot() !== before) return true; }
      return false;
    }
    function control(choice) {
      if (choice.el.matches('input[type="radio"],input[type="checkbox"],[role="radio"],[role="checkbox"]')) return choice.el;
      return choice.el.querySelector('input[type="radio"],input[type="checkbox"],[role="radio"],[role="checkbox"]');
    }
    const checked = (el) => Boolean(el && (el.matches('input') ? el.checked : el.getAttribute('aria-checked') === 'true'));
    async function applyChoices(answer, scan) {
      const indexes = answer.answer_indexes?.length ? answer.answer_indexes : answer.answer_index >= 0 ? [answer.answer_index] : [];
      if (!indexes.length || !answer.options?.length) throw new Error('ИИ не указал варианты для выбора.');
      const selected = indexes.map((index) => exact(scan.choiceEls, answer.options[index], (choice) => choice.text));
      if (selected.some((choice) => !control(choice))) throw new Error('Не поддерживается элемент выбора.');
      const radios = selected.filter((choice) => control(choice).matches('[type="radio"],[role="radio"]'));
      if (radios.length && selected.length !== 1) throw new Error('Модель выбрала несколько ответов для одиночного выбора.');
      const selectedText = new Set(selected.map((choice) => normalize(choice.text)));
      for (const original of scan.choiceEls) {
        check();
        const fresh = exact(bridge.scan().choiceEls, original.text, (choice) => choice.text);
        const el = control(fresh);
        if (!el || el.disabled) throw new Error('Поле выбора недоступно.');
        const desired = selectedText.has(normalize(original.text));
        if (checked(el) !== desired && (desired || el.matches('[type="checkbox"],[role="checkbox"]'))) {
          el.click(); await wait(100);
        }
      }
      for (const choice of bridge.scan().choiceEls) {
        if (checked(control(choice)) !== selectedText.has(normalize(choice.text))) throw new Error('Страница не подтвердила выбор варианта. Автопрохождение остановлено.');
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
    async function selectValue(el, value) {
      if (el.matches('select')) {
        const option = exact([...el.options], value, (item) => item.text);
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, option.value);
        el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
        await wait(100);
        if (el.value !== option.value) throw new Error('Список не принял выбранный ответ.');
        return;
      }
      el.click(); await wait(200); check();
      const options = [...document.querySelectorAll('[role="option"], [role="menuitemradio"], [role="listbox"] label, [role="listbox"] li')].filter(visible);
      const option = exact(options, value, (item) => item.innerText);
      option.click(); await wait(180);
      const text = normalize(el.innerText || el.textContent);
      if (text !== normalize(value) && !text.includes(normalize(value))) throw new Error('Не удалось подтвердить значение списка.');
    }
    async function apply(answer) {
      const scan = bridge.scan();
      if (!scan.taskRoot || scan.taskRoot === document.body || scan.taskRoot === document.documentElement) throw new Error('Не найден отдельный контейнер задания. Откройте конкретный вопрос.');
      if (scan.choiceEls.length && !scan.inputEls.length && !scan.dropdownEls.length) return applyChoices(answer, scan);
      const dropdowns = scan.dropdownEls || [];
      const inputs = scan.inputEls || [];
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
        check(); const fresh = bridge.scan();
        const el = (pair.kind === 'input' ? fresh.inputEls : fresh.dropdownEls)[pair.num - 1]?.el;
        if (!el) throw new Error('Поля задания изменились во время заполнения.');
        if (pair.kind === 'input') {
          inputValue(el, pair.value); await wait(100);
          const current = bridge.scan().inputEls[pair.num - 1];
          if (normalize(current?.value) !== normalize(pair.value)) throw new Error('Страница не приняла введённое значение.');
        } else await selectValue(el, pair.value);
      }
    }
    async function run() {
      if (running) { stop(); return; }
      if (bridge.busy()) throw new Error('Дождитесь завершения текущего разбора.');
      const config = await bridge.config();
      if (config.mode === 'byok' && !config.hasKey) throw new Error('Сначала добавьте свой API-ключ в «Ключи и модели».');
      running = true; stopped = false; bridge.running(true);
      let completed = 0;
      let allDone = false;
      let platformFinished = false;
      try {
        const initial = bridge.scan();
        const targets = initial.tabsInfo.tabs.length ? [...initial.tabsInfo.tabs].sort((a, b) => a.num - b.num) : null;
        const count = targets ? Math.min(targets.length, config.maxTasks) : config.maxTasks;
        const seen = new Set();
        for (let step = 0; step < count; step++) {
          check();
          if (targets) {
            const switched = await bridge.navigate(targets[step].num, targets[step].el);
            check(); if (!switched.changed) throw new Error('Не удалось открыть следующее задание.');
          }
          const before = snapshot();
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
          if (Number(result.answer.confidence) < 0.8) throw new Error('Модель не уверена в ответе. Проверьте задание вручную.');
          await apply(result.answer); check();
          bridge.applied(result.answer, signature(result.answer));
          const scope = bridge.scan().taskRoot;
          const answerButton = oneButton(/^(ответить|проверить|сохранить ответ)$/i, scope) || oneButton(/^(ответить|сохранить ответ)$/i);
          if (answerButton) { answerButton.click(); await wait(350); check(); }
          completed++;
          bridge.status(`Заполнено заданий: ${completed}`);
          const pageText = bridge.pageText ? bridge.pageText() : '';
          if (/(тест заверш[её]н|работа завершена|итоговый результат|результаты теста)/i.test(pageText) && !buttons(/^(ответить|далее|следующее задание|следующий вопрос)$/i).length) {
            platformFinished = true; allDone = true; break;
          }
          if (targets) { allDone = completed === targets.length; continue; }
          if (snapshot() !== before) continue;
          const next = oneButton(/^(далее|следующее задание|следующий вопрос)$/i);
          if (!next) {
            allDone = Boolean(oneButton(/^(завершить|завершить тест|завершить работу|сдать|сдать работу)$/i));
            break;
          }
          next.click(); if (!(await changed(before))) throw new Error('Следующий вопрос не загрузился.');
        }
        check();
        if (platformFinished) {
          bridge.checkResults();
          bridge.status(`Платформа показала завершение работы. Заполнено ${completed} заданий; проверьте результат.`);
        } else if (allDone && config.autoSubmit) {
          const finish = oneButton(/^(завершить|завершить тест|завершить работу|сдать|сдать работу)$/i);
          if (!finish) throw new Error('Ответы заполнены, но финальная кнопка сдачи не найдена.');
          finish.click(); await wait(300); check();
          const dialogs = [...document.querySelectorAll('[role="dialog"], dialog[open]')].filter(visible);
          if (dialogs.length === 1) {
            const confirm = oneButton(/^(да|подтвердить|завершить|сдать|сдать работу)$/i, dialogs[0]);
            if (!confirm) throw new Error('Открыто окно сдачи. Подтвердите его вручную.');
            confirm.click();
          }
          await wait(700); bridge.checkResults();
          bridge.status(`Сдача запрошена. Заполнено ${completed} заданий; проверьте результат платформы.`);
        } else {
          bridge.status(allDone ? `Заполнено ${completed} заданий. Финальная сдача отключена — проверьте ответы и сдайте работу самостоятельно.` : `Заполнено ${completed} заданий. Достигнут предел или не найдена следующая кнопка; продолжите вручную.`);
        }
      } catch (error) { bridge.error(error.message); }
      finally { running = false; bridge.running(false); }
    }
    function userInteraction(event) {
      if (event.isTrusted && !event.target.closest('#cdz-helper-root')) {
        bridge.invalidate();
        if (running) stop();
      }
    }
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && running) stop();
      else userInteraction(event);
    }, true);
    document.addEventListener('pointerdown', userInteraction, true);
    return { run, stop, apply, get running() { return running; } };
  }
  globalThis.CdzAutopilot = { create, normalize, signature, officialOutcomes };
})();
