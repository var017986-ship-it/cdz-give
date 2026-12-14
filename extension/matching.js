// Two columns of text cards with connection points. Never infer a pair from its row number.
(() => {
  if (globalThis.CdzMatching) return;
  const key = text => globalThis.CdzAutopilot.normalize(text);
  const position = el => {
    const rect = el.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  };
  const handles = '[data-connector], [class*="connector" i], [class*="point" i], [class*="dot" i], [class*="socket" i], [class*="handle" i], [class*="circle" i], [class*="anchor" i], button, [role="button"], circle';
  function scan(root, visible) {
    const points = [...root.querySelectorAll(handles)].filter(el => {
      if (!visible(el) || el.closest('a, nav, footer, form button:not([type="button"]), [role="tab"], label')) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 6 || r.height < 6 || r.width > 48 || r.height > 48 || Math.abs(r.width - r.height) > 8) return false;
      if (!/^\d{0,2}$/.test(el.textContent.trim())) return false;
      if (el.matches('button, [role="button"]') && !el.matches('[data-connector]') &&
          !/connect|point|dot|socket|handle|circle|anchor/i.test(el.className)) return false;
      return true;
    });
    if (points.length < 4 || points.length > 100) return null;
    const items = [];
    for (const el of points) {
      if (points.some(other => other !== el && other.contains(el))) continue;
      let card = el.parentElement;
      for (let depth = 0; depth < 6 && card && card !== root; depth++, card = card.parentElement) {
        if (points.some(other => other !== el && !el.contains(other) && card.contains(other))) break;
        // Only use the caption outside the point, which may display a live counter.
        const text = [...card.childNodes].filter(node => node !== el && !node.contains(el))
          .map(node => node.innerText ?? node.textContent).join(' ').replace(/\s+/g, ' ').trim();
        if (!text) continue;
        items.push({ el, text, key: key(text), ...position(el) });
        break;
      }
    }
    if (items.length < 4) return null;
    const min = Math.min(...items.map(item => item.x));
    const max = Math.max(...items.map(item => item.x));
    if (max - min < 32) return null;
    const left = items.filter(item => item.x - min < 12).sort((a,b) => a.y - b.y);
    const right = items.filter(item => max - item.x < 12).sort((a,b) => a.y - b.y);
    if (left.length < 2 || right.length < 2 || left.length + right.length !== items.length) return null;
    return { root, left, right };
  }

  function plan(board, pairs) {
    const { left, right } = board;
    const from = right.length >= left.length ? right : left;
    const to = from === right ? left : right;
    const all = [...from, ...to];
    if (new Set(all.map(item => item.key)).size !== all.length || pairs?.length !== from.length) {
      throw new Error('Для соединения нужны уникальные подписи и ответ для каждой карточки.');
    }
    const links = new Map();
    for (const pair of pairs) {
      const keys = [key(pair.left), key(pair.right)];
      const source = from.find(item => keys.includes(item.key));
      const target = to.find(item => keys.includes(item.key));
      if (!source || !target || links.has(source.key)) throw new Error('Не удалось однозначно сопоставить карточки и ответ ИИ.');
      links.set(source.key, target.key);
    }
    if (new Set(links.values()).size !== to.length) throw new Error('ИИ указал связи не для всех групп. Проверьте ответ.');
    return links;
  }

  function connections(board, from, to) {
    const current = new Map();
    function record(a, b) {
      if (!a || !b) return;
      if (current.has(a.key) && current.get(a.key) !== b.key) throw new Error('У карточки несколько связей. Проверьте их вручную.');
      current.set(a.key, b.key);
    }
    for (const source of from) {
      const targetId = source.el.getAttribute('data-connected-to');
      if (targetId) record(source, to.find(item => item.el.id === targetId));
    }
    // Map both ends of a rendered wire into viewport coordinates, including SVG transforms.
    const near = (items, p) => {
      const matches = items.filter(item => Math.hypot(item.x - p.x, item.y - p.y) <= 16);
      return matches.length === 1 ? matches[0] : null;
    };
    for (const wire of board.root.querySelectorAll('svg line, svg path, svg polyline')) {
      if (!wire.getTotalLength || wire.closest('defs, marker, symbol')) continue;
      const matrix = wire.getScreenCTM();
      if (!matrix || wire.getTotalLength() < 12) continue;
      const a = wire.getPointAtLength(0).matrixTransform(matrix);
      const b = wire.getPointAtLength(wire.getTotalLength()).matrixTransform(matrix);
      record(near(from, a), near(to, b));
      record(near(from, b), near(to, a));
    }
    return current;
  }

  async function fill(board, pairs, { check, point, drag, until, visible }) {
    const links = plan(board, pairs);
    const read = () => {
      const fresh = scan(board.root, visible);
      if (!fresh) throw new Error('Карточки изменились во время соединения.');
      const from = board.right.length >= board.left.length ? fresh.right : fresh.left;
      const to = from === fresh.right ? fresh.left : fresh.right;
      if (from.length !== links.size || !from.every(item => links.has(item.key)) ||
          to.length !== new Set(links.values()).size || !to.every(item => [...links.values()].includes(item.key))) {
        throw new Error('Состав карточек изменился.');
      }
      const current = connections(fresh, from, to);
      for (const [source, target] of current) {
        if (links.get(source) !== target) throw new Error('На странице уже есть другая связь. Проверьте её вручную.');
      }
      return { from, to, current };
    };
    let number = 0;
    for (const [source, target] of links) {
      check();
      number++;
      const { from, to, current } = read();
      if (current.has(source)) continue;
      const start = from.find(item => item.key === source).el;
      const end = to.find(item => item.key === target).el;
      const label = 'Соединяю ' + number + ' из ' + links.size;
      await point(start, label);
      check();
      if (!start.isConnected || !end.isConnected || !visible(end) || end.matches(':disabled,[aria-disabled="true"]')) throw new Error('Точка соединения недоступна.');
      await drag(start, end, label, check);
      if (!await until(() => read().current.get(source) === target)) throw new Error('Страница не подтвердила линию между карточками. Соедините их вручную.');
    }
    if (read().current.size !== links.size) throw new Error('Сохранены не все связи. Проверьте задание.');
  }

  globalThis.CdzMatching = { scan, plan, fill };
})();
