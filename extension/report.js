(() => {
  const $ = (id) => document.getElementById(id);
  const element = (tag, className, value) => {
    const node = document.createElement(tag); if (className) node.className = className;
    if (value !== undefined) node.textContent = value; return node;
  };
  function math(node, value) {
    const text = String(value || '').replace(/\f(?=rac)/g, '\\f');
    const expression = /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$|\\\(([\s\S]+?)\\\)|\\\[([\s\S]+?)\\\]/g;
    let end = 0;
    for (const match of text.matchAll(expression)) {
      node.append(document.createTextNode(text.slice(end, match.index)));
      const span = element('span');
      if (window.katex) {
        try { window.katex.render(match[1] || match[2] || match[3] || match[4], span, { displayMode: Boolean(match[1] || match[4]), throwOnError: false, trust: false, maxExpand: 500, maxSize: 10, strict: 'warn', output: 'htmlAndMathml' }); }
        catch { span.textContent = match[0]; }
      } else span.textContent = match[0];
      node.append(span); end = match.index + match[0].length;
    }
    node.append(document.createTextNode(text.slice(end)));
  }
  function renderAnswer(node, value) {
    const parts = value.split(/[;\n]+/).map((part) => part.trim()).filter(Boolean);
    const pairs = parts.map((part) => part.match(/^(.*?)\s*(?:→|->)\s*(.+)$/) || part.match(/^((?:Поле|Пропуск|Шаг)\s*\d+)\s*:\s*(.+)$/i));
    if (parts.length > 1 && pairs.every(Boolean)) {
      for (const pair of pairs) {
        const row = element('div', 'answer-row'); const left = element('span', 'pair-left'); const right = element('span', 'pair-right');
        math(left, pair[1]); math(right, pair[2]); row.append(left, right); node.append(row);
      }
    } else math(node, value);
  }
  function render(report) {
    $('report-title').textContent = report.title;
    document.title = ('РешуЦДЗ — ' + report.title).replace(/[\\/:*?"<>|]/g, ' ').slice(0, 150);
    const date = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'long' }).format(new Date(report.createdAt));
    const count = report.items.length;
    const taskWord = new Intl.PluralRules('ru-RU').select(count);
    const taskLabel = { one: 'задание', few: 'задания', many: 'заданий', other: 'задания' }[taskWord];
    $('report-meta').textContent = `${count} ${taskLabel} · подтверждено: ${report.items.filter((item) => item.confirmed).length} · ${date}`;
    const fragment = document.createDocumentFragment();
    report.items.forEach((item, index) => {
      const article = element('article', 'task');
      const header = element('div', 'task-header'); const identity = element('div');
      identity.append(element('span', 'task-number', `Задание №${item.taskNum ?? index + 1}`));
      if (item.subject) identity.append(element('div', 'task-subject', item.subject));
      header.append(identity, element('span', 'task-status' + (item.confirmed ? ' confirmed' : ''), item.confirmed ? 'Подтверждён' : 'Ответ ИИ · не подтверждён'));
      article.append(header);
      const question = element('div', 'question'); math(question, item.question); article.append(question);
      if (item.image) {
        const figure = element('figure', 'task-photo'); const image = element('img');
        image.src = item.image; image.alt = `Условие задания №${item.taskNum ?? index + 1}`;
        figure.append(image, element('figcaption', '', 'Снимок условия')); article.append(figure);
      }
      if (item.options.length) {
        const options = element('ol', 'options');
        item.options.forEach((value, i) => {
          const selected = item.selected.includes(i); const option = element('li', 'option' + (selected ? ' selected' : ''));
          option.append(element('span', 'option-marker', selected ? '✓' : String(i + 1)));
          const label = element('span'); math(label, value); option.append(label); options.append(option);
        }); article.append(options);
      }
      const shell = element('div', 'answer-shell'); const answer = element('div', 'answer');
      answer.append(element('p', 'block-label', 'Ответ')); const body = element('div', 'answer-body'); renderAnswer(body, item.answer); answer.append(body); shell.append(answer); article.append(shell);
      if (item.explanation) {
        const explanation = element('section', 'explanation'); explanation.append(element('p', 'block-label', 'Ход решения'));
        const text = element('div', 'explanation-body'); math(text, item.explanation); explanation.append(text); article.append(explanation);
      }
      fragment.append(article);
    });
    $('tasks').replaceChildren(fragment); $('report').setAttribute('aria-busy', 'false'); $('print').disabled = false;
    $('status').textContent = report.droppedImages ? `Разбор готов. Не включено фото: ${report.droppedImages} (размер или формат). Ответы сохранены в макете.` : 'Разбор готов. Всё формируется локально, без отправки ответов на сайт.';
  }
  for (const [id, name, inverted] of [['show-explanations', 'no-explanations', true], ['show-images', 'no-images', true], ['one-per-page', 'one-per-page', false]]) {
    $(id).addEventListener('change', () => $('report').classList.toggle(name, inverted ? !$(id).checked : $(id).checked));
  }
  $('print').addEventListener('click', async () => {
    $('print').disabled = true;
    try {
      if (document.fonts?.ready) await document.fonts.ready;
      await Promise.allSettled([...document.images].map((image) => image.decode()));
      window.print();
      $('status').textContent = 'Для сохранения выберите PDF в диалоге печати. Если вы отменили печать, можно попробовать ещё раз.';
    } catch { $('status').textContent = 'Не удалось открыть печать. Используйте Ctrl+P или меню браузера.'; }
    finally { $('print').disabled = false; }
  });
  const id = new URLSearchParams(location.search).get('id');
  chrome.runtime.sendMessage({ type: 'REPORT_GET', id }).then((response) => {
    if (!response?.ok) throw new Error(response?.error || 'Предпросмотр недоступен. Создайте PDF заново из панели расширения.');
    render(response.report);
  }).catch((error) => { $('status').textContent = error.message; $('status').dataset.error = 'true'; $('report').setAttribute('aria-busy', 'false'); });
})();
