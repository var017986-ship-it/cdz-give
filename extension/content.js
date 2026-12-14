(() => {
  if (window.__CDZ_HELPER_LOADED__) return;
  window.__CDZ_HELPER_LOADED__ = true;

  const MAX_SIDE = 1280;
  const STITCH_MAX_HEIGHT = 2600;
  const STITCH_MAX_FRAMES = 5;
  const WALK_SCROLL_MAX_STEPS = 8;
  const WATCH_DEBOUNCE_MS = 1300;
  const STORAGE_SESSIONS_KEY = 'cdz_sessions_v2';
  const STORAGE_LOCAL_SESSIONS_KEY = 'cdz_local_sessions_v3';
  const STORAGE_LOCAL_UI_KEY = 'cdz_local_ui_v3';

  const GROUP_PALETTE = ['#2563EB', '#D97706', '#7C3AED', '#0D9488', '#E11D48', '#0284C7'];

  const FORBIDDEN_CLICK_RE =
    /(ответить|проверить|завершить|сдать|отправить|далее|назад|пропустить|справка|подсказка|сбросить|очистить|отмена|закрыть|начать|продолжить|подтвердить)/i;
  const DROPDOWN_PLACEHOLDER_RE =
    /^(ответ не указан.*|выберите(\s+ответ|\s+вариант|\s+значение)?\.{0,3}|не выбрано|выбрать ответ\.{0,3}|—|-|\.{3})$/i;
  const DROPDOWN_SIGNAL_TEXT_RE =
    /(ответ не указан|выберите(\s+ответ|\s+вариант|\s+значение)?|не выбрано|выбрать ответ)/i;
  const UI_BOILERPLATE_RE =
    /^(завершить(\s+досрочно)?|ответить|проверить|сдать|далее|назад|пропустить|библиотека|справка|подсказка|\d+\s*\/\s*\d+\s*отвечено|цифровое домашнее задание|ваш ответ|отображение медиа|вы не сохранили ответ|ученик|профиль|выйти)$/i;
  const QUESTION_NEEDS_IMAGE_RE =
    /(рисун|схем|график|диаграмм|карт[аеуы]|таблиц|фото|изображен|обозначен|цифр|букв|стрелк|координат|чертеж|чертёж)/i;
  const MATCHING_QUESTION_RE =
    /(установите соответствие|распределите.{0,90}?(?:по|на) (?:группы|группам|столбцы|столбцам)|соотнесите|сопоставьте|соедините)/i;
  const ORDERING_QUESTION_RE =
    /(последовательность|в порядке возрастания|в порядке убывания|хронологическом порядке|расставьте по порядку|расположите в правильном порядке)/i;

  const DEFAULT_SETTINGS = {
    mode: 'normal',
    autoHints: true,
    autoSheetSync: false,
    autoTgPush: false,
    autoVerifyOn100: true,
  };

  const state = {
    open: false,
    collapsed: false,
    view: 'main',
    panelRect: null,
    dark: window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches,
    busy: false,
    stopFlag: false,
    solveGen: 0,
    pausedUntil: 0,
    pauseTimer: null,
    lastUserScrollAt: 0,
    lastUserInteractAt: 0,
    lastWatchTaskNum: null,
    scrollRunning: false,
    watchEnabled: false,
    watchTimer: null,
    lastWatchFingerprint: '',
    currentAnswer: null,
    currentMeta: null,
    sessionItems: [], // [{ taskNum, taskFp, previewImg, cardThumbs, dropdownCount, autoVerified, payload, updatedAt }]
    allTestsSummary: [],
    sheet: null, // { code, url, txtUrl }
    sheetSyncPromise: null,
    perfectVerified: false,
    autoProof: new Map(),
    processedOutcomes: new Set(),
    outcomesInFlight: false,
    perfectCheckTimer: null,
    settings: { ...DEFAULT_SETTINGS },
    tg: {
      paired: false,
      tgUsername: '',
      pending: false,
      deepLink: '',
      claimTimer: null,
      pollTimer: null,
      pollInFlight: false,
      seenCmdIds: new Set(),
    },
    remainingLimit: null,
    dailyLimit: null,
    lastScan: null,
    lastActiveTabNum: null,
    hintsVisible: false,
    activeHints: [],
  };

  // --- Утилиты, нормализация и парсеры ответов (CSP-safe) ------------------

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function normSpace(value) {
    return String(value ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function normText(value) {
    return String(value || '')
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  }

  function textSimilarity(a, b) {
    if (!a || !b) return 0;
    const sa = new Set(a.split(' ').filter((w) => w.length > 2));
    const sb = new Set(b.split(' ').filter((w) => w.length > 2));
    if (sa.size === 0 || sb.size === 0) return 0;
    let common = 0;
    for (const w of sa) {
      if (sb.has(w)) common++;
    }
    return common / Math.max(sa.size, sb.size);
  }

  function replaceLatexCommand(str, cmd, builder) {
    let out = str;
    let guard = 0;
    while (guard++ < 30) {
      const idx = out.indexOf(cmd);
      if (idx === -1) break;
      const rest = out.slice(idx + cmd.length);
      const args = [];
      let cursor = rest;
      const expected = cmd === '\\frac{' ? 2 : 1;
      let ok = true;
      for (let a = 0; a < expected; a++) {
        if (a > 0) {
          if (!cursor.startsWith('{')) {
            ok = false;
            break;
          }
          cursor = cursor.slice(1);
        }
        let depth = 1;
        let end = -1;
        for (let i = 0; i < cursor.length; i++) {
          if (cursor[i] === '{') depth++;
          else if (cursor[i] === '}') {
            depth--;
            if (depth === 0) {
              end = i;
              break;
            }
          }
        }
        if (end === -1) {
          ok = false;
          break;
        }
        args.push(cursor.slice(0, end));
        cursor = cursor.slice(end + 1);
      }
      if (!ok) break;
      out = out.slice(0, idx) + builder(args) + cursor;
    }
    return out;
  }

  function cleanTexString(rawTex) {
    return String(rawTex || '')
      .replace(/&amp;gt;|&gt;|\\gt(?![A-Za-z])/gi, '>')
      .replace(/&amp;lt;|&lt;|\\lt(?![A-Za-z])/gi, '<')
      .replace(/&amp;/gi, '&')
      .replace(/\\(?:displaystyle|textstyle|scriptstyle|limits)\b\s*/g, '')
      .replace(/\\[,;!]|\\quad\b|\\qquad\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function repairBrokenLatex(raw) {
    return String(raw || '')
      .replace(/\f(?=rac\b|orall\b)/gi, '\\f')
      .replace(/\t(?=imes\b|ext\b|frac\b|heta\b|an\b|o(?![a-zа-яё]))/gi, '\\t')
      .replace(/\r(?=ight\b|ho\b|oot\b)/gi, '\\r')
      .replace(/\u0008(?=eta\b|inom\b|ar\b|egin\b)/gi, '\\b')
      .replace(/[\u000c\u0008]/g, '');
  }

  function applyCommonMathTokens(s, { plain = false } = {}) {
    let out = String(s || '')
      .replace(/&amp;gt;|&gt;|\\gt(?![A-Za-z])/gi, plain ? '>' : '&gt;')
      .replace(/&amp;lt;|&lt;|\\lt(?![A-Za-z])/gi, plain ? '<' : '&lt;')
      .replace(/\\(?:displaystyle|textstyle|scriptstyle|limits)\b\s*/g, '')
      .replace(/\\[,;!]|\\quad\b|\\qquad\b/g, ' ')
      .replace(/\\dfrac\{/g, '\\frac{')
      .replace(/\\tfrac\{/g, '\\frac{')
      .replace(/\\cdot/g, '·')
      .replace(/\\times/g, '×')
      .replace(/\\leq?/g, '≤')
      .replace(/\\geq?/g, '≥')
      .replace(/\\neq/g, '≠')
      .replace(/\\approx/g, '≈')
      .replace(/\\pm/g, '±')
      .replace(/\\pi/g, 'π')
      .replace(/\\alpha/g, 'α')
      .replace(/\\beta/g, 'β')
      .replace(/\\gamma/g, 'γ')
      .replace(/\\infty/g, '∞')
      .replace(/\\rightarrow|\\to/g, '→')
      .replace(/\\left|\\right/g, '');

    out = replaceLatexCommand(out, '\\text{', ([inner]) => inner);
    out = replaceLatexCommand(out, '\\mathrm{', ([inner]) => inner);
    out = replaceLatexCommand(out, '\\mathbf{', ([inner]) => inner);
    if (plain) {
      out = replaceLatexCommand(out, '\\frac{', ([num, den]) => {
        const n = /[+\-\s]/.test(num.trim()) ? `(${num.trim()})` : num.trim();
        const d = /[+\-\s]/.test(den.trim()) ? `(${den.trim()})` : den.trim();
        return `${n}/${d}`;
      });
      out = replaceLatexCommand(out, '\\sqrt{', ([inner]) => `√(${inner})`);
      return out.replace(/\s+/g, ' ').trim();
    }
    out = replaceLatexCommand(
      out,
      '\\frac{',
      ([num, den]) => `<span class="cdz-frac"><span>${num}</span><span>${den}</span></span>`,
    );
    out = replaceLatexCommand(out, '\\sqrt{', ([inner]) => `√(${inner})`);
    out = out.replace(/\^\{([^}]+)\}/g, '<sup>$1</sup>');
    out = out.replace(/\^([A-Za-z0-9+-]+)/g, '<sup>$1</sup>');
    out = out.replace(/_\{([^}]+)\}/g, '<sub>$1</sub>');
    out = out.replace(/_([A-Za-z0-9]+)/g, '<sub>$1</sub>');
    return out;
  }

  function formatTexInline(tex) {
    return `<span class="cdz-math">${applyCommonMathTokens(tex, { plain: false })}</span>`;
  }

  function formatMathPlainText(raw) {
    const pre = repairBrokenLatex(raw)
      .replace(/&amp;gt;|&gt;/gi, '>')
      .replace(/&amp;lt;|&lt;/gi, '<')
      .replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => t)
      .replace(/\$([^$\n]+?)\$/g, (_, t) => t);
    return applyCommonMathTokens(pre, { plain: true });
  }

  function formatMathHtml(raw) {
    const preCleaned = repairBrokenLatex(raw)
      .replace(/&amp;gt;|&gt;/gi, '>')
      .replace(/&amp;lt;|&lt;/gi, '<')
      .replace(/\\(?:displaystyle|textstyle|scriptstyle|limits)\b\s*/g, '');
    const escaped = esc(preCleaned);
    const tokens = [];
    let lastIdx = 0;
    const re = /\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g;
    let m;
    while ((m = re.exec(escaped)) !== null) {
      if (m.index > lastIdx) {
        const plainSeg = escaped.slice(lastIdx, m.index);
        tokens.push(applyCommonMathTokens(plainSeg, { plain: false }));
      }
      tokens.push(formatTexInline((m[1] ?? m[2] ?? '').trim()));
      lastIdx = re.lastIndex;
    }
    if (lastIdx < escaped.length) {
      tokens.push(applyCommonMathTokens(escaped.slice(lastIdx), { plain: false }));
    }
    return tokens.join('');
  }

  function isOptionCorrect(answer, index) {
    if (Array.isArray(answer.answer_indexes) && answer.answer_indexes.length > 0) {
      return answer.answer_indexes.includes(index);
    }
    return index === answer.answer_index;
  }

  function parseBlankPairs(answerText, dropdownCount = 0, inputCount = 0) {
    const raw = String(answerText || '').trim();
    if (!raw) return [];
    const parts = raw
      .split(/[;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const pairs = [];
    for (const part of parts) {
      const dm = part.match(/^пропуск\s*(\d+)\s*:\s*(.+)$/i);
      if (dm) {
        pairs.push({
          kind: 'dropdown',
          num: Number(dm[1]),
          label: `Пропуск ${dm[1]}`,
          value: dm[2].trim(),
        });
        continue;
      }
      const im = part.match(/^поле\s*(\d+)\s*:\s*(.+)$/i);
      if (im) {
        pairs.push({
          kind: 'input',
          num: Number(im[1]),
          label: `Поле ${im[1]}`,
          value: im[2].trim(),
        });
      }
    }
    if (pairs.length >= 2 || (pairs.length === 1 && /^(пропуск|поле)\s*1\s*:/i.test(raw))) {
      return pairs;
    }

    const totalFields = (dropdownCount || 0) + (inputCount || 0);
    if (
      totalFields >= 2 &&
      parts.length >= 2 &&
      parts.length <= Math.max(totalFields + 2, 12) &&
      !parts.some((p) => /(→|->|\s—\s|\s–\s)/.test(p))
    ) {
      const allNumbered = parts.every((val, idx) => new RegExp(`^${idx + 1}\\s*[.):-]\\s+`).test(val));
      return parts.map((val, idx) => ({
        kind: dropdownCount > 0 ? 'dropdown' : 'input',
        num: idx + 1,
        label: dropdownCount > 0 ? `Пропуск ${idx + 1}` : `Поле ${idx + 1}`,
        value: allNumbered ? val.replace(/^\d+\s*[.):-]\s+/, '').trim() : val,
      }));
    }
    return [];
  }

  function matchThumbForText(text, cardThumbs = []) {
    const n = normText(text);
    if (!n || !Array.isArray(cardThumbs) || cardThumbs.length === 0) return '';
    const exact = cardThumbs.find((c) => normText(c.text) === n);
    if (exact?.src) return exact.src;
    if (n.length >= 4) {
      const fuzzy = cardThumbs.find((c) => {
        const cn = normText(c.text);
        return cn.length >= 4 && (cn.includes(n) || n.includes(cn));
      });
      if (fuzzy?.src) return fuzzy.src;
    }
    return '';
  }

  function parseMatchingAnswer(answerText, cardThumbs = []) {
    const raw = String(answerText || '').trim();
    if (!raw || /^(пропуск|поле)\s*\d+\s*:/i.test(raw) || /^шаг\s*1\s*:/i.test(raw)) return null;

    const segments = raw
      .split(/[;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (segments.length < 2) return null;

    const pairs = [];
    for (const seg of segments) {
      let left = '';
      let right = '';
      for (const re of [/^(.*?)\s*→\s*(.+)$/, /^(.*?)\s*->\s*(.+)$/, /^(.*?)\s+[—–]\s+(.+)$/]) {
        const m = seg.match(re);
        if (m && m[1].trim() && m[2].trim()) {
          left = m[1].trim();
          right = m[2].trim();
          break;
        }
      }
      if (!left || !right) return null;
      pairs.push({ left, right });
    }

    if (pairs.length < 2) return null;

    const rightGroupsMap = new Map();
    const leftGroupsMap = new Map();
    for (const p of pairs) {
      const rk = normText(p.right) || p.right;
      if (!rightGroupsMap.has(rk)) rightGroupsMap.set(rk, { name: p.right, items: [] });
      rightGroupsMap.get(rk).items.push(p.left);

      const lk = normText(p.left) || p.left;
      if (!leftGroupsMap.has(lk)) leftGroupsMap.set(lk, { name: p.left, items: [] });
      leftGroupsMap.get(lk).items.push(p.right);
    }

    if (rightGroupsMap.size >= 2 && rightGroupsMap.size <= 6 && pairs.length > rightGroupsMap.size) {
      const groups = Array.from(rightGroupsMap.values()).map((g, idx) => ({
        name: g.name,
        items: g.items,
        color: GROUP_PALETTE[idx % GROUP_PALETTE.length],
        imgSrc: matchThumbForText(g.name, cardThumbs),
      }));
      return { mode: 'groups', groups, pairs };
    }

    if (leftGroupsMap.size >= 2 && leftGroupsMap.size <= 6 && pairs.length > leftGroupsMap.size) {
      const groups = Array.from(leftGroupsMap.values()).map((g, idx) => ({
        name: g.name,
        items: g.items,
        color: GROUP_PALETTE[idx % GROUP_PALETTE.length],
        imgSrc: matchThumbForText(g.name, cardThumbs),
      }));
      return { mode: 'groups', groups, pairs };
    }

    return {
      mode: 'pairs',
      pairs: pairs.map((p, idx) => ({
        ...p,
        color: GROUP_PALETTE[idx % GROUP_PALETTE.length],
      })),
    };
  }

  function parseSequenceAnswer(answerText, questionText = '') {
    const raw = String(answerText || '').trim();
    if (!raw || /^пропуск\s*\d+\s*:/i.test(raw)) return null;

    const semiParts = raw
      .split(/[;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const stepMatches = semiParts.map((p) => p.match(/^шаг\s*\d+\s*:\s*(.+)$/i)).filter(Boolean);
    if (stepMatches.length >= 2 && stepMatches.length === semiParts.length) {
      return stepMatches.map((m) => m[1].trim());
    }

    const numMatches = semiParts.map((p) => p.match(/^\d+\s*[\).]\s*(.+)$/)).filter(Boolean);
    if (numMatches.length >= 2 && numMatches.length === semiParts.length) {
      return numMatches.map((m) => m[1].trim());
    }

    if (ORDERING_QUESTION_RE.test(questionText)) {
      if (raw.includes('→')) {
        const arrowParts = raw
          .split('→')
          .map((s) => s.trim())
          .filter(Boolean);
        if (arrowParts.length >= 2) return arrowParts;
      }
      if (semiParts.length >= 2 && !semiParts.some((p) => /\s+[—–]\s+/.test(p))) {
        return semiParts;
      }
    }

    return null;
  }

  // --- Запросы к background.js ---------------------------------------------

  function bgCall(message) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          const err = chrome.runtime.lastError;
          if (err) {
            reject(new Error(err.message || 'Расширение перезагружается — обновите вкладку.'));
            return;
          }
          if (!response) {
            reject(new Error('Нет ответа от сервиса расширения.'));
            return;
          }
          if (!response.ok) {
            reject(new Error(response.error || 'Ошибка запроса'));
            return;
          }
          resolve(response);
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  // --- Двухслойное хранилище ответов (localStorage + serialized storage.local) ---

  function getLegacyTestStorageKey() {
    return `${location.origin}${location.pathname}`;
  }

  function getTestStorageKey() {
    const path = location.pathname.replace(/\/+$/, '');
    const m = path.match(/\/(?:exam\/challenge|challenge|test|homework|assignment)\/(\d+)/i);
    if (m) {
      return `${location.origin}${m[0].toLowerCase()}`;
    }
    try {
      const sp = new URLSearchParams(location.search);
      const act = (sp.get('activityId') || '').trim();
      const actNum = act.match(/(\d{4,})/);
      if (actNum) {
        return `${location.origin}/cdz/${actNum[1]}`;
      }
    } catch {
      /* ignore */
    }
    const cleanPath = path.replace(/\/(?:task|question|step)\/\d+$/i, '') || '/';
    return `${location.origin}${cleanPath}`;
  }

  function getTestTitle() {
    const h = document.querySelector('h1, [class*="title" i] h2');
    const hText = normSpace(h?.innerText || '');
    if (hText && hText.length >= 4 && hText.length <= 120 && !/^задание\s*\d/i.test(hText)) {
      return hText;
    }
    const dt = normSpace(document.title || '')
      .replace(/\s*[|·—-]\s*(Библиотека\s*)?МЭШ.*$/i, '')
      .trim();
    return dt && dt.length >= 3 ? dt.slice(0, 120) : 'Тест МЭШ';
  }

  function compactItemForLocal(it) {
    if (!it || !it.payload || !it.payload.answer) return null;
    const a = it.payload.answer;
    return {
      taskNum: it.taskNum ?? null,
      taskFp: String(it.taskFp || '').slice(0, 300),
      dropdownCount: it.dropdownCount || 0,
      inputCount: it.inputCount || 0,
      autoVerified: Boolean(it.autoVerified),
      updatedAt: it.updatedAt || Date.now(),
      payload: {
        cached: Boolean(it.payload.cached || a.cached),
        score: it.payload.score ?? 1,
        elapsed_ms: it.payload.elapsed_ms ?? 0,
        answer: {
          id: a.id,
          question: a.question,
          subject: a.subject || '',
          options: Array.isArray(a.options) ? a.options : [],
          answer: a.answer,
          answer_index: a.answer_index ?? -1,
          answer_indexes: Array.isArray(a.answer_indexes) ? a.answer_indexes : [],
          explanation: a.explanation || '',
          confidence: a.confidence ?? 0.8,
          cached: Boolean(a.cached),
          status: a.status || 'pending',
        },
      },
    };
  }

  const USELESS_ANSWER_RE =
    /(недостаточно\s+(информации|данных)|нет\s+условия|условие\s+(задачи\s+|задания\s+)?отсутствует|не\s+удалось\s+(определить|распознать)\s+(задание|вопрос|условие)|невозможно\s+(ответить|решить|определить))/i;

  function isUselessAnswer(ans) {
    if (!ans) return true;
    const text = String(ans.answer || '').trim();
    return !text || USELESS_ANSWER_RE.test(text);
  }

  const STUDENT_PROFILE_HEADER_RE =
    /^(?:[А-ЯЁA-Z]{1,3}\s+[А-ЯЁA-Z][а-яёa-z]+\s+Ученик|Ученик|Время на попытку|Срок доступа к испытанию|Количество попыток|Заданий в прохождении|Продолжить прохождение\b.*|Начать заново\b.*|Открыть историю прохождений\b.*)$/i;

  function isNonTaskLobbyScreen(rawText) {
    const t = normSpace(rawText);
    if (!t) return true;
    const lobbyHits =
      (/Время на попытку/i.test(t) ? 1 : 0) +
      (/Срок доступа к испытанию/i.test(t) ? 1 : 0) +
      (/Количество попыток/i.test(t) ? 1 : 0) +
      (/Заданий в прохождении/i.test(t) ? 1 : 0) +
      (/Продолжить прохождение|Начать заново|Открыть историю прохождений/i.test(t) ? 2 : 0);
    const hasQuestionCue =
      /задание\s*\d+|выберите|установите|прочитайте|решите|вычислите|вставьте|ответ:/i.test(t);
    return lobbyHits >= 2 && !hasQuestionCue;
  }

  function hasRealTaskOnPage(tabsInfo = null) {
    const info = tabsInfo || findTaskTabs();
    const taskRoot = findTaskContainer(info);
    const raw = normSpace(taskRoot?.innerText || '');
    if (!raw || raw.length < 18) return false;
    if (info.tabs.length === 0 && isNonTaskLobbyScreen(raw)) return false;
    if (
      info.tabs.length > 0 &&
      /Продолжить прохождение:\s*попытка/i.test(raw) &&
      !/задание\s*\d+/i.test(raw)
    ) {
      return false;
    }
    return true;
  }

  function cleanQuestionForDisplay(raw) {
    let noDump = repairBrokenLatex(raw).split(/Выпадающие списки:/i)[0];
    noDump = noDump.split(/Поля для ввода ответа:/i)[0].trim();
    let lines = noDump
      .split('\n')
      .map((l) => l.replace(/[ \t]+/g, ' ').trim())
      .filter((l) => l.length > 0);
    const taskIdx = lines.slice(0, 8).findIndex((l) => /^задание\s+\d+\b/i.test(l));
    if (taskIdx >= 0) {
      lines = lines.slice(taskIdx + 1);
    }
    lines = lines.filter(
      (l) =>
        !UI_BOILERPLATE_RE.test(l) &&
        !STUDENT_PROFILE_HEADER_RE.test(l) &&
        !/^выберите подходящий вариант в выпадающем списке$/i.test(l),
    );
    let cleaned = lines
      .join('\n')
      .replace(/^(?:задание\s*№?\s*\d+\s*)?\b\d{4,7}\s+DIF:\s*\d+\s+GRP:\s*\d+\s*/i, '')
      .replace(/&amp;gt;|&gt;/gi, '>')
      .replace(/&amp;lt;|&lt;/gi, '<')
      .replace(/\\(?:displaystyle|textstyle|scriptstyle|limits)\b\s*/g, '')
      .replace(/\[Пропуск\s+(\d+)\s*:[^\]]*\]/gi, '[Пропуск $1]')
      .replace(/\[Поле\s+(\d+)\s*:[^\]]*\]/gi, '[Поле $1]')
      .trim();
    return cleaned || String(raw || '').trim();
  }

  function itemIdentityKey(it) {
    if (it.taskNum != null) return `n:${it.taskNum}`;
    const id = it.payload?.answer?.id;
    if (id) return `id:${id}`;
    return `q:${normText(it.payload?.answer?.question || '').slice(0, 140)}`;
  }

  function mergeSessionItems(listA = [], listB = []) {
    const byKey = new Map();
    const ingest = (list) => {
      for (const raw of list) {
        if (!raw || !raw.payload || !raw.payload.answer || !raw.payload.answer.answer) continue;
        if (isUselessAnswer(raw.payload.answer)) continue;
        const k = itemIdentityKey(raw);
        const prev = byKey.get(k);
        if (!prev) {
          byKey.set(k, { ...raw });
          continue;
        }
        const newer = (raw.updatedAt || 0) >= (prev.updatedAt || 0) ? raw : prev;
        const older = newer === raw ? prev : raw;
        const mergedCached = Boolean(
          newer.payload.cached || older.payload.cached || newer.payload.answer.cached || older.payload.answer.cached,
        );
        byKey.set(k, {
          ...newer,
          taskFp: newer.taskFp || older.taskFp || '',
          previewImg: newer.previewImg || older.previewImg || null,
          cardThumbs:
            newer.cardThumbs && newer.cardThumbs.length > 0 ? newer.cardThumbs : older.cardThumbs || [],
          dropdownCount: Math.max(newer.dropdownCount || 0, older.dropdownCount || 0),
          inputCount: Math.max(newer.inputCount || 0, older.inputCount || 0),
          autoVerified: Boolean(newer.autoVerified || older.autoVerified),
          payload: {
            ...newer.payload,
            cached: mergedCached,
            answer: {
              ...newer.payload.answer,
              cached: mergedCached,
              status: mergedCached ? 'verified' : newer.payload.answer.status,
            },
          },
        });
      }
    };
    ingest(listA);
    ingest(listB);
    return Array.from(byKey.values()).slice(0, 100);
  }

  function sortSessionItems() {
    state.sessionItems.sort((a, b) => {
      const an = a.taskNum != null ? a.taskNum : 99999;
      const bn = b.taskNum != null ? b.taskNum : 99999;
      if (an !== bn) return an - bn;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  }

  function readLocalSessionsMap() {
    try {
      const raw = localStorage.getItem(STORAGE_LOCAL_SESSIONS_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveLocalSessionSync({ allowEmpty = false } = {}) {
    try {
      const testKey = getTestStorageKey();
      const map = readLocalSessionsMap();
      if (state.sessionItems.length === 0 && !allowEmpty) {
        return;
      }
      if (state.sessionItems.length === 0 && allowEmpty) {
        delete map[testKey];
      } else {
        map[testKey] = {
          updatedAt: Date.now(),
          title: getTestTitle(),
          perfectVerified: state.perfectVerified,
          sheetCode: state.sheet?.code || '',
          sheetUrl: state.sheet?.url || '',
          items: state.sessionItems.slice(0, 100).map(compactItemForLocal).filter(Boolean),
        };
      }
      const keys = Object.keys(map).sort((a, b) => (map[b]?.updatedAt || 0) - (map[a]?.updatedAt || 0));
      for (const stale of keys.slice(12)) {
        delete map[stale];
      }
      localStorage.setItem(STORAGE_LOCAL_SESSIONS_KEY, JSON.stringify(map));
    } catch {
      /* ignore localStorage quota */
    }
  }

  function saveTestSession({ allowEmpty = false } = {}) {
    saveLocalSessionSync({ allowEmpty });
    const testKey = getTestStorageKey();
    bgCall({
      type: 'STORAGE_SAVE_TEST',
      testKey,
      title: getTestTitle(),
      items: state.sessionItems.slice(0, 100),
      perfectVerified: state.perfectVerified,
      sheetCode: state.sheet?.code || '',
      sheetUrl: state.sheet?.url || '',
      allowEmpty,
    })
      .then((res) => {
        if (Array.isArray(res?.allTestsSummary)) {
          state.allTestsSummary = res.allTestsSummary;
          if (typeof renderHistoryBox === 'function') renderHistoryBox();
        }
      })
      .catch(() => {});
  }

  function restoreFromLocalSync() {
    try {
      const map = readLocalSessionsMap();
      const entry = map[getTestStorageKey()] || map[getLegacyTestStorageKey()];
      if (!entry || !Array.isArray(entry.items)) return;
      state.sessionItems = mergeSessionItems(state.sessionItems, entry.items);
      sortSessionItems();
      if (entry.perfectVerified) state.perfectVerified = true;
      if (entry.sheetCode && entry.sheetUrl && !state.sheet) {
        state.sheet = {
          code: entry.sheetCode,
          url: entry.sheetUrl,
          txtUrl: `${entry.sheetUrl}/txt`,
        };
      }
    } catch {
      /* ignore */
    }
  }

  function loadTestSession(callback = null) {
    restoreFromLocalSync();
    if (typeof renderSessionList === 'function') renderSessionList();
    if (typeof renderTaskBar === 'function') renderTaskBar();
    if (typeof updateCollapsedPill === 'function') updateCollapsedPill();

    const testKey = getTestStorageKey();
    const legacyKey = getLegacyTestStorageKey();
    bgCall({ type: 'STORAGE_LOAD_TEST', testKey, legacyKey })
      .then((res) => {
        const entry = res?.entry;
        let trimmedJunk = false;
        if (entry && Array.isArray(entry.items) && entry.items.length > 0) {
          const validCount = entry.items.filter((it) => !isUselessAnswer(it?.payload?.answer)).length;
          if (validCount < entry.items.length) trimmedJunk = true;
          state.sessionItems = mergeSessionItems(state.sessionItems, entry.items);
          sortSessionItems();
          if (entry.perfectVerified) state.perfectVerified = true;
        }
        if (res?.sheet?.code && res?.sheet?.url) {
          state.sheet = res.sheet;
        } else if (entry?.sheetCode && entry?.sheetUrl) {
          state.sheet = { code: entry.sheetCode, url: entry.sheetUrl, txtUrl: `${entry.sheetUrl}/txt` };
        }
        if (Array.isArray(res?.allTestsSummary)) {
          state.allTestsSummary = res.allTestsSummary;
        }
        if (trimmedJunk) {
          saveTestSession({ allowEmpty: true });
        } else if (state.sessionItems.length > 0) {
          saveLocalSessionSync();
        }
        if (typeof renderSessionList === 'function') renderSessionList();
        if (typeof renderTaskBar === 'function') renderTaskBar();
        if (typeof renderSheetBar === 'function') renderSheetBar();
        if (typeof renderHistoryBox === 'function') renderHistoryBox();
        if (typeof updateCollapsedPill === 'function') updateCollapsedPill();
        if (typeof renderPerfectBanner === 'function') renderPerfectBanner();
        if (callback) callback();
      })
      .catch(() => {
        if (callback) callback();
      });
  }

  function clearTestSession() {
    state.sessionItems = [];
    state.perfectVerified = false;
    state.sheet = null;
    saveTestSession({ allowEmpty: true });
    renderSessionList();
    renderTaskBar();
    if (typeof renderSheetBar === 'function') renderSheetBar();
    if (typeof renderPerfectBanner === 'function') renderPerfectBanner();
    if (typeof updateCollapsedPill === 'function') updateCollapsedPill();
  }

  // --- Поиск задания и реального контейнера прокрутки ---------------------

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest('#cdz-helper-root')) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  }

  function isNarrowSidebar(el) {
    const r = el.getBoundingClientRect();
    return r.width < Math.max(220, window.innerWidth * 0.28) && r.left < 180;
  }

  function measureStickyInsets() {
    let stickyTop = 0;
    let stickyBottom = 0;
    const candidates = document.querySelectorAll(
      'header, footer, [style*="fixed"], [style*="sticky"], [class*="header" i], [class*="navbar" i], [class*="footer" i], [class*="bottom" i], [class*="bar" i]',
    );
    for (const el of candidates) {
      if (!isVisible(el)) continue;
      const style = getComputedStyle(el);
      if (style.position !== 'fixed' && style.position !== 'sticky') continue;
      const r = el.getBoundingClientRect();
      if (r.width < window.innerWidth * 0.5) continue;
      if (r.height > 155 || r.height < 22) continue;
      if (r.top <= 45 && r.bottom < window.innerHeight * 0.4) {
        stickyTop = Math.max(stickyTop, Math.ceil(r.bottom));
      } else if (r.bottom >= window.innerHeight - 45 && r.top > window.innerHeight * 0.55) {
        stickyBottom = Math.max(stickyBottom, Math.ceil(window.innerHeight - r.top));
      }
    }
    return {
      stickyTop: Math.min(stickyTop, 180),
      stickyBottom: Math.min(stickyBottom, 180),
    };
  }

  function countTaskControls(el) {
    return el.querySelectorAll(
      'input[type="radio"], input[type="checkbox"], select, textarea, [role="combobox"], [role="radio"], [role="checkbox"], [aria-haspopup], [class*="dropdown" i], [class*="select" i]',
    ).length;
  }

  // Some quiz pages render the entire question as anonymous divs. Start at the
  // answer action (including a disabled one), never at the page-wide app shell.
  function findAnswerArea({ stripRoot, tabs }) {
    const excluded = '#cdz-helper-root, header, nav, aside, [hidden], [inert], [aria-hidden="true"], [role="menu"], [role="dialog"]';
    const actions = globalThis.CdzAutopilot.answerButtons(document, isVisible)
      .filter(el => !el.closest(excluded));
    if (actions.length > 1) return null;
    const action = actions[0];
    const allowed = el => el && el !== document.body && el !== document.documentElement &&
      !el.closest(excluded) && !el.querySelector('header, nav, aside, input[type="password"], [role="navigation"]') &&
      !(stripRoot && (el.contains(stripRoot) || stripRoot.contains(el))) &&
      !tabs.some(tab => el.contains(tab.el)) && isVisible(el);
    const editable = 'input:not([type]),input[type="text"],input[type="number"],textarea,select,math-field,[contenteditable="true"],[role="textbox"],[role="combobox"]';
    const dropdownsIn = el => listDropdownTriggersLight(el).filter(item => !item.el.closest(excluded + ', footer'));
    const hasField = el => [...el.querySelectorAll(editable)].some(isVisible) || dropdownsIn(el).length > 0;
    const choices = el => collectChoiceElements(el, new Map());
    let scope = action?.parentElement;
    // Locate the nearest shared wrapper of the fields and their action.
    while (allowed(scope)) {
      if (choices(scope).length || hasField(scope) ||
          (MATCHING_QUESTION_RE.test(normSpace(scope.innerText).slice(0, 700)) && globalThis.CdzMatching.scan(scope, isVisible))) break;
      scope = scope.parentElement;
    }
    if (!allowed(scope)) {
      // Some layouts put the action in a separate bar. Require one bounded
      // group and independent evidence of a quiz before using it.
      const group = choices(document.body).filter(item => !item.el.closest(excluded + ', footer'));
      if (group.length >= 2) {
        scope = findCommonAncestor(group.flatMap(item => [item.el, item.control]), 32);
      } else if (action || tabs.length) {
        const dds = dropdownsIn(document.body).map(item => item.el);
        const inputs = [...document.body.querySelectorAll(editable)]
          .filter(el => isVisible(el) && !el.closest(excluded + ', footer'));
        const fields = [...new Set([...dds, ...inputs])];
        if (fields.length) scope = fields.length === 1 ? fields[0].parentElement : findCommonAncestor(fields, 32);
      }
      if (!allowed(scope) || (!action && !tabs.length && !/задание\s*№?\s*\d|выберите|отметьте/i.test(scope.innerText))) return null;
    }
    // A picture or question often sits one level above the list of answers.
    // Stop before crossing into another form, navigation or progress bar.
    const initialCount = countTaskControls(scope);
    const initialDropdowns = dropdownsIn(scope).length;
    const hasMediaOrHeading = (el, inChoice) =>
      [...el.querySelectorAll('h1,h2,h3,[role="heading"],canvas')].some(node => isVisible(node) && !inChoice(node)) ||
      [...el.querySelectorAll('img,svg')].some(img => isVisible(img) && !inChoice(img) && img.getBoundingClientRect().width >= 100);
    const ownPromptState = (el) => {
      const optEls = choices(el).map(item => item.el);
      const inChoice = node => optEls.some(opt => opt === node || opt.contains(node)) ||
        (action && (action === node || action.contains(node)));
      const media = hasMediaOrHeading(el, inChoice);
      const optLen = optEls.reduce((sum, opt) => sum + normSpace(opt.innerText).length, 0) +
        (action ? normSpace(action.innerText).length : 0);
      const ownLen = normSpace(el.innerText).length - optLen;
      return { media, hasPrompt: media || ownLen >= 16 };
    };
    const canClimb = (parent) =>
      allowed(parent) &&
      !parent.querySelector('footer, [role="contentinfo"]') &&
      countTaskControls(parent) === initialCount &&
      dropdownsIn(parent).length === initialDropdowns &&
      globalThis.CdzAutopilot.answerButtons(parent, isVisible).length <= 1 &&
      !/\d+\s*\/\s*\d+\s*отвечено|завершить\s+досрочно/i.test(parent.innerText);
    for (let step = 0; step < 6; step++) {
      const state = ownPromptState(scope);
      const parent = scope.parentElement;
      if (!canClimb(parent)) break;
      const next = ownPromptState(parent);
      if (!state.hasPrompt || (!state.media && next.media)) {
        scope = parent;
        continue;
      }
      break;
    }
    return scope;
  }

  function findTaskContainer(tabsInfo = null) {
    const resolvedTabs = tabsInfo || findTaskTabs();
    const stripRoot = resolvedTabs?.stripRoot || null;
    const allControlsCount = countTaskControls(document.body);
    const candidates = document.querySelectorAll(
      '[class*="task" i], [class*="question" i], [class*="challenge" i], [class*="exercise" i], main, [role="main"], article, section',
    );
    let best = null;
    let bestScore = -1;

    for (const el of candidates) {
      if (!isVisible(el)) continue;
      if (el.matches('header, nav, footer, aside')) continue;
      if (el.closest('header, nav, footer')) continue;
      if (stripRoot && (el === stripRoot || stripRoot.contains(el))) continue;
      if (isNarrowSidebar(el)) continue;

      const r = el.getBoundingClientRect();
      if (r.width < 320 || r.height < 110) continue;

      const text = normSpace(el.innerText || '');
      if (text.length < 20) continue;

      const ctrls = countTaskControls(el);
      const hasTaskMarker =
        /(?:^|\s)задание\s*\d+/i.test(text) || /выберите\s+(один|несколько|три|два|все)/i.test(text);
      let score = 0;
      if (hasTaskMarker) score += 40;
      if (ctrls > 0) score += 25 + Math.min(ctrls, 8) * 3;
      if (allControlsCount > 0 && ctrls === allControlsCount) score += 20;
      if (el.matches('main, [role="main"]')) score += 10;
      if (el.matches('[class*="task" i], [class*="question" i], [class*="challenge" i]')) score += 15;
      if (stripRoot && el.contains(stripRoot)) score -= 35;
      score -= Math.min(20, Math.floor((r.width * r.height) / 150000));

      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }

    if (best && countTaskControls(best) && (!stripRoot || !best.contains(stripRoot))) return best;
    return findAnswerArea(resolvedTabs) || best ||
      document.querySelector('main, [role="main"], article') || document.body;
  }

  function makeWindowScroller() {
    const docEl = document.scrollingElement || document.documentElement;
    return {
      isWindow: true,
      el: docEl,
      height: window.innerHeight,
      getTop: () => window.scrollY,
      maxScroll: () => Math.max(0, (docEl ? docEl.scrollHeight : 0) - window.innerHeight),
      setTop: (y) => {
        const max = Math.max(0, (docEl ? docEl.scrollHeight : 0) - window.innerHeight);
        window.scrollTo({ top: Math.max(0, Math.min(max, y)), behavior: 'auto' });
      },
      rect: () => ({
        left: 0,
        top: 0,
        right: window.innerWidth,
        bottom: window.innerHeight,
        width: window.innerWidth,
        height: window.innerHeight,
      }),
    };
  }

  function makeElementScroller(el) {
    return {
      isWindow: false,
      el,
      height: el.clientHeight,
      getTop: () => el.scrollTop,
      maxScroll: () => Math.max(0, el.scrollHeight - el.clientHeight),
      setTop: (y) => {
        const max = Math.max(0, el.scrollHeight - el.clientHeight);
        el.scrollTop = Math.max(0, Math.min(max, y));
      },
      rect: () => el.getBoundingClientRect(),
    };
  }

  function isScrollableOverflow(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    const style = getComputedStyle(el);
    return (
      (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay') &&
      el.scrollHeight - el.clientHeight > 30 &&
      el.clientHeight >= 200 &&
      el.clientWidth >= 300
    );
  }

  function findScrollTarget(taskRoot) {
    let bestAncestor = null;
    let cursor = taskRoot;
    while (cursor && cursor !== document.body && cursor !== document.documentElement) {
      if (isVisible(cursor) && isScrollableOverflow(cursor) && !isNarrowSidebar(cursor)) {
        bestAncestor = cursor;
        break;
      }
      cursor = cursor.parentElement;
    }
    if (bestAncestor) return makeElementScroller(bestAncestor);

    const docEl = document.scrollingElement || document.documentElement;
    const winDelta = docEl ? docEl.scrollHeight - window.innerHeight : 0;

    let bestEl = null;
    let bestDelta = 30;
    for (const el of document.querySelectorAll('main, section, article, div')) {
      if (!isVisible(el) || isNarrowSidebar(el)) continue;
      if (!isScrollableOverflow(el)) continue;
      const delta = el.scrollHeight - el.clientHeight;
      if (delta > bestDelta) {
        bestDelta = delta;
        bestEl = el;
      }
    }

    if (bestEl && (winDelta <= 30 || bestDelta > winDelta + 20)) {
      return makeElementScroller(bestEl);
    }
    return makeWindowScroller();
  }

  // --- Сбор скриншотов и миниатюр -----------------------------------------

  function loadImage(dataUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('Не удалось загрузить изображение.'));
      img.src = dataUrl;
    });
  }

  function resizeDataUrl(dataUrl, cropRectPx = null) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const sx = cropRectPx ? Math.max(0, Math.round(cropRectPx.x)) : 0;
        const sy = cropRectPx ? Math.max(0, Math.round(cropRectPx.y)) : 0;
        const sw = cropRectPx ? Math.min(img.width - sx, Math.round(cropRectPx.w)) : img.width;
        const sh = cropRectPx ? Math.min(img.height - sy, Math.round(cropRectPx.h)) : img.height;
        if (sw < 12 || sh < 12) {
          reject(new Error('Слишком маленькая область выделения.'));
          return;
        }
        const scale = Math.min(1, MAX_SIDE / Math.max(sw, sh));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(sw * scale));
        canvas.height = Math.max(1, Math.round(sh * scale));
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', 0.86));
      };
      img.onerror = () => reject(new Error('Не удалось обработать снимок экрана.'));
      img.src = dataUrl;
    });
  }

  async function createThumbnail(dataUrl, maxWidth = 640, quality = 0.72) {
    try {
      const img = await loadImage(dataUrl);
      const scale = Math.min(1, maxWidth / Math.max(1, img.width), 1100 / Math.max(1, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', quality);
    } catch {
      return null;
    }
  }

  async function createTaskPhoto(dataUrl) {
    if (!dataUrl) return null;
    let photo = await createThumbnail(dataUrl, 960, 0.80);
    if (photo && photo.length > 210000) {
      photo = await createThumbnail(dataUrl, 780, 0.72);
    }
    if (photo && photo.length > 260000) {
      photo = await createThumbnail(dataUrl, 640, 0.65);
    }
    return photo || null;
  }

  function applyCleanCaptureMask(taskRoot, dropdownList = [], inputList = []) {
    if (!taskRoot) return () => {};
    const markedInputs = [];
    const markedGlows = [];
    const markedDds = [];
    const markedChoices = [];

    const markGlow = (el) => {
      if (!el || el === taskRoot || el.closest('#cdz-helper-root')) return;
      if (el.getAttribute('data-cdz-mask-glow') === '1') return;
      el.setAttribute('data-cdz-mask-glow', '1');
      markedGlows.push(el);
    };

    for (const fld of inputList || []) {
      const el = fld?.el;
      if (!el || !document.contains(el)) continue;
      el.setAttribute('data-cdz-mask-input', '1');
      markedInputs.push(el);

      let p = el.parentElement;
      for (let d = 0; d < 3 && p && p !== taskRoot; d++) {
        const pr = p.getBoundingClientRect();
        if (pr.width > 540 || pr.height > 140) break;
        const cs = getComputedStyle(p);
        const cls = typeof p.className === 'string' ? p.className : '';
        if (
          (cs.boxShadow && cs.boxShadow !== 'none') ||
          /(error|wrong|incorrect|invalid|valid|correct|success|warning)/i.test(cls)
        ) {
          markGlow(p);
        }
        p = p.parentElement;
      }
    }

    for (const el of taskRoot.querySelectorAll(
      '[class*="error" i], [class*="wrong" i], [class*="incorrect" i], [class*="invalid" i], [class*="valid" i], [class*="correct" i], [class*="success" i]',
    )) {
      if (!isVisible(el) || el.closest('#cdz-helper-root')) continue;
      if (el.querySelector('table, tr, td')) continue;
      const r = el.getBoundingClientRect();
      if (r.width >= 20 && r.width <= 540 && r.height >= 16 && r.height <= 140) {
        markGlow(el);
      }
    }

    for (const dd of dropdownList || []) {
      const el = dd?.el;
      if (!el || !document.contains(el)) continue;
      let valText = '';
      if (el.tagName === 'SELECT') {
        const opt = el.options?.[el.selectedIndex];
        valText = normSpace(opt?.textContent || '');
      } else {
        valText = normSpace(el.innerText || el.textContent || '');
      }
      if (valText && !DROPDOWN_PLACEHOLDER_RE.test(valText) && !/^[?—–\-]+$/.test(valText)) {
        el.setAttribute('data-cdz-mask-dd', '1');
        markedDds.push(el);
      }
    }

    for (const ctrl of taskRoot.querySelectorAll('input[type="radio"]:checked, input[type="checkbox"]:checked')) {
      if (ctrl.closest('#cdz-helper-root')) continue;
      ctrl.setAttribute('data-cdz-mask-choice', '1');
      markedChoices.push(ctrl);
    }

    const styleEl = document.createElement('style');
    styleEl.id = 'cdz-clean-snap-style';
    styleEl.textContent = `
      [data-cdz-mask-input="1"],
      [data-cdz-mask-input="1"] input,
      [data-cdz-mask-input="1"] textarea,
      [data-cdz-mask-input="1"] [contenteditable] {
        color: transparent !important;
        -webkit-text-fill-color: transparent !important;
        caret-color: transparent !important;
        box-shadow: none !important;
        outline: none !important;
        background-color: #FFFFFF !important;
        border-color: #CBD5E1 !important;
      }
      [data-cdz-mask-input="1"] .mq-root-block,
      [data-cdz-mask-input="1"] .mq-root-block *,
      [data-cdz-mask-input="1"] .mathquill-rendered-math,
      [data-cdz-mask-input="1"] .mathquill-rendered-math *,
      [data-cdz-mask-input="1"] .mq-cursor {
        visibility: hidden !important;
        color: transparent !important;
      }
      [data-cdz-mask-glow="1"] {
        box-shadow: none !important;
        outline: none !important;
        border-color: #CBD5E1 !important;
      }
      [data-cdz-mask-dd="1"] {
        color: transparent !important;
        -webkit-text-fill-color: transparent !important;
        text-shadow: none !important;
        box-shadow: none !important;
        outline: none !important;
        background-color: #FFFFFF !important;
        border-color: #CBD5E1 !important;
      }
      [data-cdz-mask-dd="1"] *:not(svg):not(path):not(polyline):not(polygon):not(line):not(circle):not(rect) {
        color: transparent !important;
        -webkit-text-fill-color: transparent !important;
      }
      [data-cdz-mask-dd="1"] svg {
        color: #64748B !important;
        -webkit-text-fill-color: initial !important;
      }
      [data-cdz-mask-choice="1"] {
        accent-color: #CBD5E1 !important;
        opacity: 0.35 !important;
        box-shadow: none !important;
      }
    `;
    (document.head || document.documentElement).appendChild(styleEl);

    return () => {
      styleEl.remove();
      for (const el of markedInputs) el.removeAttribute('data-cdz-mask-input');
      for (const el of markedGlows) el.removeAttribute('data-cdz-mask-glow');
      for (const el of markedDds) el.removeAttribute('data-cdz-mask-dd');
      for (const el of markedChoices) el.removeAttribute('data-cdz-mask-choice');
    };
  }

  async function captureScreenClean(cropViewportRect = null) {
    host.style.visibility = 'hidden';
    await sleep(90);
    try {
      const res = await bgCall({ type: 'CAPTURE_TAB' });
      if (!cropViewportRect) {
        return await resizeDataUrl(res.dataUrl);
      }
      const probe = await loadImage(res.dataUrl);
      const rx = probe.width / Math.max(1, window.innerWidth);
      const ry = probe.height / Math.max(1, window.innerHeight);
      return await resizeDataUrl(res.dataUrl, {
        x: cropViewportRect.x * rx,
        y: cropViewportRect.y * ry,
        w: cropViewportRect.w * rx,
        h: cropViewportRect.h * ry,
      });
    } finally {
      host.style.visibility = 'visible';
    }
  }

  async function captureFullTaskStitched(taskRoot, scroller, stripRoot = null, opts = {}) {
    const { stickyTop, stickyBottom } = measureStickyInsets();
    const sRect = scroller.rect();
    const tRect0 = taskRoot.getBoundingClientRect();

    let bandTop = Math.max(stickyTop, scroller.isWindow ? 0 : Math.ceil(sRect.top));
    let bandBottom = Math.min(
      window.innerHeight - stickyBottom,
      scroller.isWindow ? window.innerHeight : Math.floor(sRect.bottom),
    );
    if (bandBottom - bandTop < 180) {
      bandTop = stickyTop;
      bandBottom = window.innerHeight - stickyBottom;
      if (bandBottom - bandTop < 180) {
        bandTop = 0;
        bandBottom = window.innerHeight;
      }
    }
    const bandHeight = Math.max(120, Math.floor(bandBottom - bandTop));

    let bandLeft = 0;
    let bandRight = window.innerWidth;
    if (tRect0.width >= 320 && tRect0.width < window.innerWidth - 20) {
      bandLeft = Math.max(0, Math.floor(tRect0.left - 14));
      bandRight = Math.min(window.innerWidth, Math.ceil(tRect0.right + 14));
    }
    if (stripRoot && isVisible(stripRoot)) {
      const sr = stripRoot.getBoundingClientRect();
      if (sr.right < window.innerWidth * 0.35 && bandLeft < sr.right + 4) {
        bandLeft = Math.min(bandRight - 160, Math.ceil(sr.right + 4));
      }
    }
    const bandWidth = Math.max(160, bandRight - bandLeft);

    const origTop = typeof opts.restoreTop === 'number' ? opts.restoreTop : scroller.getTop();
    const scanStartedAt = typeof opts.scanStartedAt === 'number' ? opts.scanStartedAt : Date.now();
    const slices = [];
    let didScroll = false;

    const restoreMask = opts.cleanMask
      ? applyCleanCaptureMask(
          taskRoot,
          opts.cleanMask.dropdownList || [],
          opts.cleanMask.inputList || [],
        )
      : null;

    host.style.visibility = 'hidden';
    await sleep(90);
    try {
      const fitsSingleFrame =
        tRect0.height >= 40 &&
        tRect0.top >= bandTop - 4 &&
        tRect0.bottom <= bandBottom + 4;

      if (fitsSingleFrame) {
        const cap = await bgCall({ type: 'CAPTURE_TAB' });
        const curRect = taskRoot.getBoundingClientRect();
        const sliceLeft =
          curRect.width >= 320 && curRect.width < window.innerWidth - 20
            ? Math.max(0, Math.floor(curRect.left - 12))
            : bandLeft;
        const sliceRight =
          curRect.width >= 320 && curRect.width < window.innerWidth - 20
            ? Math.min(window.innerWidth, Math.ceil(curRect.right + 12))
            : bandRight;
        const sliceTop = Math.max(0, Math.floor(curRect.top - 8));
        const sliceBottom = Math.min(window.innerHeight, Math.ceil(curRect.bottom + 8));
        slices.push({
          dataUrl: cap.dataUrl,
          cssX: sliceLeft,
          cssY: sliceTop,
          cssW: Math.max(160, sliceRight - sliceLeft),
          cssH: Math.max(48, sliceBottom - sliceTop),
        });
      } else {
        didScroll = true;
        const alignDelta = tRect0.top - bandTop;
        scroller.setTop(scroller.getTop() + alignDelta);
        await sleep(160);

        for (let step = 0; step < STITCH_MAX_FRAMES; step++) {
          if (state.stopFlag) break;

          if (step > 0) {
            const prevTop = scroller.getTop();
            scroller.setTop(prevTop + Math.floor(bandHeight * 0.85));
            await sleep(180);
            const newTop = scroller.getTop();
            const actualDelta = newTop - prevTop;
            if (actualDelta < 16) break;

            const cap = await bgCall({ type: 'CAPTURE_TAB' });
            const curRect = taskRoot.getBoundingClientRect();
            const sliceTop = Math.max(bandTop, bandBottom - actualDelta);
            const sliceBottom = Math.min(bandBottom, Math.ceil(curRect.bottom + 8));
            if (sliceBottom - sliceTop < 12) break;

            slices.push({
              dataUrl: cap.dataUrl,
              cssX: bandLeft,
              cssY: sliceTop,
              cssW: bandWidth,
              cssH: sliceBottom - sliceTop,
            });
            if (curRect.bottom <= bandBottom + 4) break;
          } else {
            const cap = await bgCall({ type: 'CAPTURE_TAB' });
            const curRect = taskRoot.getBoundingClientRect();
            let sliceTop = Math.max(bandTop, Math.floor(curRect.top - 6));
            let sliceBottom = Math.min(bandBottom, Math.ceil(curRect.bottom + 6));
            if (sliceBottom - sliceTop < 48) {
              sliceTop = bandTop;
              sliceBottom = bandBottom;
            }
            slices.push({
              dataUrl: cap.dataUrl,
              cssX: bandLeft,
              cssY: sliceTop,
              cssW: bandWidth,
              cssH: sliceBottom - sliceTop,
            });
            if (curRect.bottom <= bandBottom + 4) break;
          }
        }
      }
    } finally {
      if (restoreMask) restoreMask();
      if (didScroll && state.lastUserScrollAt < scanStartedAt) {
        scroller.setTop(origTop);
      }
      host.style.visibility = 'visible';
    }

    if (slices.length === 0) {
      return await captureScreenClean(null);
    }

    const loaded = [];
    for (const slice of slices) {
      const img = await loadImage(slice.dataUrl);
      const rx = img.width / Math.max(1, window.innerWidth);
      const ry = img.height / Math.max(1, window.innerHeight);
      const sx = Math.max(0, Math.round(slice.cssX * rx));
      const sy = Math.max(0, Math.round(slice.cssY * ry));
      const sw = Math.max(1, Math.min(img.width - sx, Math.round(slice.cssW * rx)));
      const sh = Math.max(1, Math.min(img.height - sy, Math.round(slice.cssH * ry)));
      loaded.push({ img, sx, sy, sw, sh });
    }

    const baseWidth = loaded[0].sw;
    const totalHeight = loaded.reduce((acc, s) => acc + s.sh, 0);
    const scale = Math.min(1, MAX_SIDE / baseWidth, STITCH_MAX_HEIGHT / Math.max(1, totalHeight));

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(baseWidth * scale));
    canvas.height = Math.max(1, Math.round(totalHeight * scale));
    const ctx = canvas.getContext('2d');

    let dy = 0;
    for (const s of loaded) {
      const dh = Math.max(1, Math.round(s.sh * scale));
      ctx.drawImage(s.img, s.sx, s.sy, s.sw, s.sh, 0, dy, canvas.width, dh);
      dy += dh;
    }
    return canvas.toDataURL('image/jpeg', 0.86);
  }

  // --- Чтение выпадающих списков (строго без выбора и отправки) ----------

  function triggerClassSig(el) {
    const cls = typeof el.className === 'string' ? el.className.trim().replace(/\s+/g, ' ') : '';
    return cls ? `${el.tagName}|${cls}` : '';
  }

  function findCustomDropdownTriggers(taskRoot) {
    const rawSet = new Set(
      taskRoot.querySelectorAll(
        'button, [role="combobox"], [role="button"], [aria-haspopup], [aria-expanded], [tabindex], [class*="select" i], [class*="dropdown" i], [class*="combobox" i]',
      ),
    );
    // Also detect anonymous <div>/<span> dropdown triggers (e.g. "Ответ не указан...")
    // that use hashed CSS classes without explicit ARIA roles or tabindex.
    for (const el of taskRoot.querySelectorAll('div, span')) {
      if (rawSet.has(el) || !isVisible(el)) continue;
      if (el.closest('#cdz-helper-root, header, nav, footer, select, [role="listbox"], [role="menu"], [role="dialog"]')) continue;
      const text = normSpace(el.innerText || el.textContent || '');
      if (!text || text.length > 65 || !DROPDOWN_PLACEHOLDER_RE.test(text)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 48 || r.width > 540 || r.height < 20 || r.height > 92) continue;
      let target = el;
      let cur = el.parentElement;
      for (let d = 0; d < 2 && cur && cur !== taskRoot; d++, cur = cur.parentElement) {
        if (!isVisible(cur) || normSpace(cur.innerText || cur.textContent || '') !== text) break;
        const cr = cur.getBoundingClientRect();
        if (cr.width < 48 || cr.width > 540 || cr.height < 20 || cr.height > 92) break;
        if (cur.querySelector('svg') || getComputedStyle(cur).cursor === 'pointer') target = cur;
      }
      rawSet.add(target);
    }
    const raw = Array.from(rawSet);

    const eligible = [];
    const primarySet = new Set();
    const classSigs = new Set();

    for (const el of raw) {
      if (!isVisible(el)) continue;
      if (el.closest('#cdz-helper-root')) continue;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      if (el.closest('select, [role="listbox"], [role="menu"], [role="radiogroup"], [role="dialog"]')) continue;
      if (el.matches('input, label, [role="radio"], [role="checkbox"]') || el.closest('label, [role="radio"], [role="checkbox"]')) continue;
      if (el.querySelector('input[type="radio"], input[type="checkbox"]')) continue;

      const r = el.getBoundingClientRect();
      if (r.width < 48 || r.width > 540 || r.height < 20 || r.height > 92) continue;

      const text = normSpace(el.innerText || el.textContent || '');
      if (FORBIDDEN_CLICK_RE.test(text) || UI_BOILERPLATE_RE.test(text)) continue;

      const role = el.getAttribute('role') || '';
      const hasPopup = el.getAttribute('aria-haspopup') || '';
      const cls = typeof el.className === 'string' ? el.className : '';
      const hasSvg = Boolean(el.querySelector('svg'));

      eligible.push({ el, text, role, hasPopup, cls, hasSvg, height: r.height });

      let isPrimary = false;
      if (DROPDOWN_SIGNAL_TEXT_RE.test(text) && text.length <= 65) isPrimary = true;
      else if (role === 'combobox') isPrimary = true;
      else if (/^(listbox|menu|true|dialog)$/i.test(hasPopup)) isPrimary = true;
      else if (el.hasAttribute('aria-expanded') && text.length <= 75) isPrimary = true;
      else if (/(select|dropdown|combobox)/i.test(cls) && !/(option|menu|popover|list)/i.test(cls)) {
        if ((hasSvg || text.length <= 55) && text.length <= 75) isPrimary = true;
      }

      if (isPrimary) {
        primarySet.add(el);
        const sig = triggerClassSig(el);
        if (sig) classSigs.add(sig);
      }
    }

    // Добрасываем уже заполненные пропуски с тем же классом или встроенной шеврон-кнопкой
    const candidates = [];
    for (const item of eligible) {
      if (primarySet.has(item.el)) {
        candidates.push(item.el);
        continue;
      }
      const sig = triggerClassSig(item.el);
      if (sig && classSigs.has(sig) && item.text.length <= 75) {
        candidates.push(item.el);
        continue;
      }
      if (
        item.hasSvg &&
        item.height <= 64 &&
        item.text.length >= 2 &&
        item.text.length <= 65 &&
        item.el.matches('button, [role="button"], [tabindex]')
      ) {
        const parentText = normSpace(item.el.parentElement?.innerText || '');
        if (parentText.length > item.text.length + 18) {
          candidates.push(item.el);
        }
      }
    }

    const innerOnly = candidates.filter(
      (outer) => !candidates.some((inner) => inner !== outer && outer.contains(inner)),
    );

    innerOnly.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      if (Math.abs(ra.top - rb.top) < 16) return ra.left - rb.left;
      return ra.top - rb.top;
    });

    return innerOnly.slice(0, 20);
  }

  function listDropdownTriggersLight(taskRoot) {
    const nativeSelects = Array.from(taskRoot.querySelectorAll('select')).filter((el) => isVisible(el));
    const customTriggers = findCustomDropdownTriggers(taskRoot);
    return [...nativeSelects, ...customTriggers]
      .sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        if (Math.abs(ra.top - rb.top) < 16) return ra.left - rb.left;
        return ra.top - rb.top;
      })
      .map((el, idx) => ({ el, index: idx + 1, options: [] }));
  }

  const POPUP_SELECTOR =
    '[role="listbox"], [role="menu"], [role="radiogroup"], [role="dialog"], [class*="popover" i], [class*="menu" i], [class*="dropdown" i], [class*="listbox" i], [class*="options" i], [class*="popup" i]';
  const OPTION_ITEM_SELECTOR =
    'input[type="radio"], input[type="checkbox"], [role="radio"], [role="option"], [role="menuitemradio"], [role="menuitem"]';

  function snapshotVisibleOptionNodes(triggerEl = null) {
    const set = new Set();
    for (const el of document.querySelectorAll(OPTION_ITEM_SELECTOR)) {
      if (el.closest('#cdz-helper-root')) continue;
      if (triggerEl && triggerEl.contains(el)) continue;
      if (isVisible(el)) set.add(el);
    }
    return set;
  }

  function snapshotVisiblePopupMap(triggerEl) {
    const map = new Map();
    for (const el of document.querySelectorAll(POPUP_SELECTOR)) {
      if (el === triggerEl || triggerEl.contains(el) || el.contains(triggerEl)) continue;
      if (el.closest('#cdz-helper-root')) continue;
      if (isVisible(el)) map.set(el, normSpace(el.innerText || ''));
    }
    for (const child of document.body.children) {
      if (child.id === 'cdz-helper-root') continue;
      if (isVisible(child)) map.set(child, normSpace(child.innerText || ''));
    }
    return map;
  }

  function findPopupFromNewOptionNodes(triggerEl, preOptionNodes) {
    const fresh = [];
    for (const node of document.querySelectorAll(OPTION_ITEM_SELECTOR)) {
      if (node.closest('#cdz-helper-root') || triggerEl.contains(node)) continue;
      if (!isVisible(node) || preOptionNodes.has(node)) continue;
      fresh.push(node);
    }
    if (fresh.length === 0) return null;

    let cur = fresh[0].parentElement;
    let best = null;
    for (let depth = 0; depth < 9 && cur && cur !== document.body; depth++) {
      if (cur.contains(triggerEl)) break;
      if (fresh.every((n) => cur.contains(n))) {
        const r = cur.getBoundingClientRect();
        if (r.height > 16 && r.height <= 560 && r.width >= 48 && r.width <= 680) {
          best = cur;
          if (normSpace(cur.innerText || '').length > 0) break;
        }
      }
      cur = cur.parentElement;
    }
    return best || fresh[0].closest('ul, [role="listbox"], [role="menu"], [role="radiogroup"], div') || fresh[0].parentElement;
  }

  function findOpenedPopup(triggerEl, preOptionNodes, prePopupMap) {
    const radioContainer = findPopupFromNewOptionNodes(triggerEl, preOptionNodes);
    if (radioContainer) {
      return radioContainer;
    }

    const controlledId = triggerEl.getAttribute('aria-controls') || triggerEl.getAttribute('aria-owns');
    if (controlledId) {
      for (const id of controlledId.split(/\s+/)) {
        const target = id ? document.getElementById(id) : null;
        if (target && isVisible(target) && normSpace(target.innerText || '').length > 0) {
          return target;
        }
      }
    }

    const tr = triggerEl.getBoundingClientRect();
    const candidates = [];

    const checkEl = (el) => {
      if (!el || el === triggerEl || triggerEl.contains(el) || el.contains(triggerEl)) return;
      if (el.closest('#cdz-helper-root') || el.closest('header, nav')) return;
      if (!isVisible(el)) return;
      const text = normSpace(el.innerText || '');
      if (!text) return;

      const wasPresent = prePopupMap.has(el);
      const textChanged = !wasPresent || prePopupMap.get(el) !== text;
      if (!textChanged) return;

      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 20 || r.height > 540 || r.width > 720) return;

      const dy = Math.max(0, r.top - tr.bottom, tr.top - r.bottom);
      const dx = Math.max(0, r.left - tr.right, tr.left - r.right);
      const role = el.getAttribute('role') || '';
      const nearTrigger = dy <= 340 && dx <= 320;
      const explicitMenu = /^(listbox|menu|radiogroup|dialog)$/i.test(role);
      if (nearTrigger || explicitMenu) {
        candidates.push({ el, dist: dy + dx, explicit: explicitMenu ? 0 : 1 });
      }
    };

    for (const el of document.querySelectorAll(POPUP_SELECTOR)) {
      checkEl(el);
    }
    for (const child of document.body.children) {
      if (child.id === 'cdz-helper-root') continue;
      if (isVisible(child)) {
        const inner = child.querySelector(POPUP_SELECTOR);
        if (inner && isVisible(inner)) checkEl(inner);
        else checkEl(child);
      }
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.explicit - b.explicit || a.dist - b.dist);
    return candidates[0].el;
  }

  function readPopupOptions(popupEl, triggerEl = null, preOptionNodes = null) {
    const out = [];
    const seen = new Set();
    const pushText = (raw) => {
      const cleaned = normSpace(String(raw || ''))
        .replace(/^[○●◉◯•·✓✔]\s*/, '')
        .trim();
      if (!cleaned || cleaned.length > 180) return;
      if (DROPDOWN_PLACEHOLDER_RE.test(cleaned) || FORBIDDEN_CLICK_RE.test(cleaned)) return;
      const key = normText(cleaned);
      if (!key || seen.has(key)) return;
      seen.add(key);
      out.push(cleaned);
    };

    if (preOptionNodes) {
      for (const node of document.querySelectorAll(OPTION_ITEM_SELECTOR)) {
        if (node.closest('#cdz-helper-root')) continue;
        if (triggerEl && triggerEl.contains(node)) continue;
        if (!isVisible(node) || preOptionNodes.has(node)) continue;
        const row = node.closest('label, [role="radio"], [role="option"], [role="menuitemradio"], li, div') || node;
        pushText(row.innerText || row.textContent || '');
      }
      if (out.length > 0) return out;
    }

    if (!popupEl) return out;

    const rawItems = Array.from(
      popupEl.querySelectorAll(
        '[role="option"], [role="menuitem"], [role="menuitemradio"], [role="radio"], label, li, button, [class*="option" i], [class*="item" i]',
      ),
    ).filter((el) => isVisible(el));

    const leafItems = rawItems.filter(
      (outer) => !rawItems.some((inner) => inner !== outer && outer.contains(inner)),
    );

    let texts = leafItems
      .map((el) => normSpace(el.innerText || el.textContent || ''))
      .filter((t) => t.length > 0 && t.length <= 180);

    if (texts.length === 0) {
      texts = (popupEl.innerText || '')
        .split('\n')
        .map((line) => normSpace(line))
        .filter((t) => t.length > 0 && t.length <= 180);
    }

    for (const raw of texts) pushText(raw);
    return out;
  }

  function hasFreshOpenOption(triggerEl, preOptionNodes) {
    for (const node of document.querySelectorAll(OPTION_ITEM_SELECTOR)) {
      if (node.closest('#cdz-helper-root')) continue;
      if (triggerEl && triggerEl.contains(node)) continue;
      if (isVisible(node) && !preOptionNodes.has(node)) return true;
    }
    return false;
  }

  async function closePopupSafely(triggerEl, popupEl, preOptionNodes = new Set()) {
    const sendEsc = (target) => {
      if (!target) return;
      target.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }),
      );
      target.dispatchEvent(
        new KeyboardEvent('keyup', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }),
      );
    };

    const isStillOpen = () =>
      (triggerEl && triggerEl.getAttribute('aria-expanded') === 'true') ||
      (popupEl && document.contains(popupEl) && isVisible(popupEl)) ||
      hasFreshOpenOption(triggerEl, preOptionNodes);

    const waitClosed = async (maxMs = 150) => {
      const started = Date.now();
      while (Date.now() - started < maxMs) {
        if (!isStillOpen()) return true;
        await sleep(35);
      }
      return !isStillOpen();
    };

    sendEsc(document.activeElement);
    sendEsc(popupEl);
    sendEsc(triggerEl);
    sendEsc(document);
    if (await waitClosed(140)) return;

    if (triggerEl) {
      triggerEl.click();
      if (await waitClosed(150)) return;
    }

    document.body.dispatchEvent(
      new MouseEvent('mousedown', { clientX: 4, clientY: 4, bubbles: true, cancelable: true }),
    );
    document.body.dispatchEvent(
      new MouseEvent('mouseup', { clientX: 4, clientY: 4, bubbles: true, cancelable: true }),
    );
    document.body.dispatchEvent(
      new MouseEvent('click', { clientX: 4, clientY: 4, bubbles: true, cancelable: true }),
    );
    await waitClosed(180);
  }

  async function inspectDropdowns(taskRoot, onProgress) {
    const dropdownMap = new Map();
    const dropdownList = [];

    const nativeSelects = Array.from(taskRoot.querySelectorAll('select')).filter((el) => isVisible(el));
    const customTriggers = findCustomDropdownTriggers(taskRoot);

    const entries = [
      ...nativeSelects.map((el) => ({ kind: 'native', el })),
      ...customTriggers.map((el) => ({ kind: 'custom', el })),
    ].sort((a, b) => {
      const ra = a.el.getBoundingClientRect();
      const rb = b.el.getBoundingClientRect();
      if (Math.abs(ra.top - rb.top) < 16) return ra.left - rb.left;
      return ra.top - rb.top;
    });

    const baselineOptions = snapshotVisibleOptionNodes(null);

    for (let i = 0; i < entries.length; i++) {
      if (state.stopFlag) break;
      const idx = i + 1;
      const entry = entries[i];
      if (entry.kind === 'native') {
        const opts = Array.from(entry.el.options)
          .map((o) => normSpace(o.textContent || ''))
          .filter((t) => t && !DROPDOWN_PLACEHOLDER_RE.test(t));
        const info = { el: entry.el, index: idx, options: opts };
        dropdownMap.set(entry.el, info);
        dropdownList.push(info);
        continue;
      }

      if (onProgress) {
        onProgress(`Смотрю список ${idx} из ${entries.length} (ответ не выбираю)…`);
      }

      const triggerEl = entry.el;
      const tr = triggerEl.getBoundingClientRect();
      if (tr.top < 84 || tr.bottom > window.innerHeight - 96) {
        triggerEl.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
        await sleep(60);
      }

      // Закрываем возможный зависший предыдущий поповер перед открытием следующего
      if (hasFreshOpenOption(triggerEl, baselineOptions)) {
        await closePopupSafely(null, null, baselineOptions);
        await sleep(40);
      }

      const preOptionNodes = snapshotVisibleOptionNodes(triggerEl);
      const prePopupMap = snapshotVisiblePopupMap(triggerEl);

      if (autopilot.running) await pointAt(triggerEl, 'Читаю список ' + idx);
      if (state.stopFlag || !triggerEl.isConnected) break;
      triggerEl.click();

      let popup = null;
      let retriedMouse = false;
      const startedAt = Date.now();
      while (Date.now() - startedAt < 700) {
        if (state.stopFlag) break;
        popup = findOpenedPopup(triggerEl, preOptionNodes, prePopupMap);
        if (popup) break;
        if (!retriedMouse && Date.now() - startedAt >= 180) {
          retriedMouse = true;
          triggerEl.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
          triggerEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
          triggerEl.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true }));
          triggerEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
          triggerEl.click();
        }
        await sleep(40);
      }

      const opts = popup || hasFreshOpenOption(triggerEl, preOptionNodes)
        ? readPopupOptions(popup, triggerEl, preOptionNodes)
        : [];
      if (autopilot.running) pointer.hidden = true;
      await closePopupSafely(triggerEl, popup, preOptionNodes);
      await sleep(45);

      const info = { el: triggerEl, index: idx, options: opts };
      dropdownMap.set(triggerEl, info);
      dropdownList.push(info);
    }

    if (hasFreshOpenOption(null, baselineOptions)) {
      await closePopupSafely(null, null, baselineOptions);
      await sleep(60);
    }

    return { dropdownMap, dropdownList };
  }

  // --- Извлечение задания, карточек и миниатюр из DOM ---------------------

  function collectChoiceElements(taskRoot, dropdownMap) {
    const selector = 'input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"]';
    const out = [];
    const used = new Set();
    for (const ctrl of taskRoot.querySelectorAll(selector)) {
      if (ctrl.closest('#cdz-helper-root, [role="listbox"], [role="menu"]')) continue;
      if ([...dropdownMap.keys()].some(el => el.contains(ctrl))) continue;
      if (ctrl.matches('input') && ctrl.parentElement.closest('[role="radio"],[role="checkbox"]')) continue;
      // The visible label and its native control may live in different branches.
      const labels = [...(ctrl.labels || [])].filter(el => taskRoot.contains(el) && isVisible(el));
      const label = labels.find(el => normSpace(el.innerText)) || labels[0];
      const ariaText = (ctrl.getAttribute('aria-labelledby') || '').split(/\s+/)
        .map(id => id && document.getElementById(id)).filter(el => el && taskRoot.contains(el))
        .map(el => el.innerText).join(' ');
      let box = label && normSpace(label.innerText) ? label : null;
      if (!box && ctrl.matches('[role="radio"],[role="checkbox"]') && normSpace(ctrl.innerText)) box = ctrl;
      if (!box) {
        let cur = ctrl.parentElement;
        for (let step = 0; step < 5 && cur && cur !== taskRoot; step++) {
          if (cur.querySelectorAll(selector).length > 1) break;
          if (isVisible(cur) && (normSpace(cur.innerText) || cur.querySelector('img'))) {
            box = cur;
            break;
          }
          cur = cur.parentElement;
        }
      }
      if (!box && label) box = label;
      if (!box && !isVisible(ctrl)) continue;
      if (!box) box = ctrl;
      if (used.has(box)) continue;
      used.add(box);
      const img = box.querySelector('img');
      const imgSrc = img ? img.currentSrc || img.src || '' : '';
      const text = normSpace(box.innerText) || normSpace(ariaText) || normSpace(ctrl.getAttribute('aria-label'));
      out.push({ el: box, control: ctrl, label, text, imgSrc });
    }
    return out.length >= 2 ? out : [];
  }

  function collectInteractiveCards(taskRoot, ignoreRoot, tabElsSet, choiceEls) {
    const cards = [];
    const seenEl = new Set();
    const addCard = (el, text, imgSrc = '') => {
      if (!el || seenEl.has(el)) return;
      if (ignoreRoot && (el === ignoreRoot || ignoreRoot.contains(el))) return;
      if (tabElsSet && tabElsSet.has(el)) return;
      const cleanText = normSpace(text);
      if (!cleanText && !imgSrc) return;
      if (UI_BOILERPLATE_RE.test(cleanText)) return;
      seenEl.add(el);
      cards.push({ el, text: cleanText, imgSrc });
    };

    for (const c of choiceEls) {
      addCard(c.el, c.text, c.imgSrc || '');
    }

    // Карточки с картинками
    for (const img of taskRoot.querySelectorAll('img')) {
      if (!isVisible(img)) continue;
      if (ignoreRoot && (img === ignoreRoot || ignoreRoot.contains(img))) continue;
      const r = img.getBoundingClientRect();
      if (r.width < 40 || r.height < 30) continue;
      const src = img.currentSrc || img.src || '';
      if (!src || src.startsWith('blob:')) continue;

      let card = img.parentElement;
      let chosen = img;
      for (let d = 0; d < 4 && card && card !== taskRoot; d++) {
        if (card.querySelectorAll('img').length > 1) break;
        const cr = card.getBoundingClientRect();
        const ct = normSpace(card.innerText || '');
        if (cr.width <= 620 && cr.height <= 360 && ct.length <= 220) {
          chosen = card;
          if (ct.length > 0) break;
        }
        card = card.parentElement;
      }
      addCard(chosen, chosen.innerText || '', src);
    }

    // Текстовые карточки (напр. в соответствиях / сортировке)
    for (const el of taskRoot.querySelectorAll(
      '[draggable="true"], [class*="card" i], [class*="item" i], [class*="tile" i], [class*="match" i], li, button',
    )) {
      if (!isVisible(el)) continue;
      if (ignoreRoot && (el === ignoreRoot || ignoreRoot.contains(el))) continue;
      if (tabElsSet && tabElsSet.has(el)) continue;
      if (el.closest('header, nav, footer')) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 60 || r.width > 620 || r.height < 22 || r.height > 260) continue;
      const txt = normSpace(el.innerText || '');
      if (txt.length < 2 || txt.length > 220 || UI_BOILERPLATE_RE.test(txt)) continue;
      if (FORBIDDEN_CLICK_RE.test(txt) && txt.length < 25) continue;
      const img = el.querySelector('img');
      addCard(el, txt, img ? img.currentSrc || img.src || '' : '');
    }

    // Оставляем более точные вложенные карточки, если внешние содержат их
    return cards.filter((outer) => !cards.some((inner) => inner !== outer && outer.el.contains(inner.el)));
  }

  const BLOCK_TAGS = new Set([
    'DIV',
    'P',
    'SECTION',
    'ARTICLE',
    'LI',
    'H1',
    'H2',
    'H3',
    'H4',
    'H5',
    'H6',
    'TR',
    'HEADER',
  ]);

  function collectInputFields(taskRoot, dropdownMap = new Map()) {
    const rawBoxes = [];
    const seen = new Set();
    const dropdownEls = Array.from(dropdownMap.keys());

    const overlapsDropdown = (el) =>
      dropdownEls.some((d) => d === el || d.contains(el) || el.contains(d));

    const tryAddBox = (el) => {
      if (!el || seen.has(el)) return;
      if (el.closest('#cdz-helper-root') || el.closest('header, nav, footer')) return;
      if (!isVisible(el)) return;
      if (el.matches('select, button, a, table, thead, tbody, tr, td, th, label')) {
        if (!el.matches('[role="textbox"], [contenteditable="true"], [contenteditable=""]')) return;
      }
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return;
      if (overlapsDropdown(el)) return;
      const r = el.getBoundingClientRect();
      if (r.width < 28 || r.width > 480 || r.height < 18 || r.height > 120) return;
      seen.add(el);
      rawBoxes.push(el);
    };

    // 1. Обычные input / textarea / math-field / contenteditable (включая скрытый textarea внутри MathQuill)
    for (const ctrl of taskRoot.querySelectorAll(
      'input:not([type="hidden"]):not([type="radio"]):not([type="checkbox"]):not([type="button"]):not([type="submit"]), textarea, math-field, [contenteditable="true"], [contenteditable=""], [role="textbox"]',
    )) {
      if (ctrl.closest('#cdz-helper-root')) continue;
      if (isVisible(ctrl)) {
        const r = ctrl.getBoundingClientRect();
        if (r.width >= 28 && r.height >= 18) {
          tryAddBox(ctrl);
          continue;
        }
      }
      // MathQuill прячет textarea с нулевыми размерами внутри видимой обёртки
      let wrap = ctrl.parentElement;
      for (let step = 0; step < 5 && wrap && wrap !== taskRoot; step++) {
        if (isVisible(wrap) && !overlapsDropdown(wrap)) {
          const wr = wrap.getBoundingClientRect();
          if (wr.width >= 32 && wr.width <= 460 && wr.height >= 20 && wr.height <= 110) {
            tryAddBox(wrap);
            break;
          }
        }
        wrap = wrap.parentElement;
      }
    }

    // 2. Явные контейнеры формульных редакторов (01Math / MathQuill / custom formula inputs)
    for (const mf of taskRoot.querySelectorAll(
      '.mq-editable-field, .mathquill-editable, [class*="mq-editable" i], [class*="math-input" i], [class*="math_input" i], [class*="mathfield" i], [class*="formula-input" i], [class*="formula_input" i], [class*="answer-input" i], [class*="answer_input" i], [class*="input-answer" i], [class*="input_answer" i], [class*="input-box" i], [class*="input_box" i]',
    )) {
      tryAddBox(mf);
    }

    // 3. Поиск рамочных ячеек ввода рядом со знаком < / > в таблицах и строках (например на 01Math)
    if (rawBoxes.length === 0 && dropdownEls.length > 0) {
      for (const dd of dropdownEls) {
        const scope = dd.closest('td, [class*="row" i], [class*="cell" i], p, div') || dd.parentElement;
        if (!scope || scope === taskRoot) continue;
        for (const cand of scope.querySelectorAll('div, span')) {
          if (!isVisible(cand) || overlapsDropdown(cand)) continue;
          if (cand.querySelector('input[type="radio"], [role="combobox"], select')) continue;
          const cr = cand.getBoundingClientRect();
          if (cr.width < 36 || cr.width > 340 || cr.height < 22 || cr.height > 72) continue;
          const txt = normSpace(cand.innerText || '');
          if (txt.length > 24 || FORBIDDEN_CLICK_RE.test(txt)) continue;
          const cs = getComputedStyle(cand);
          const hasBorder =
            parseFloat(cs.borderTopWidth) >= 1 ||
            parseFloat(cs.borderBottomWidth) >= 1 ||
            (cs.boxShadow && cs.boxShadow !== 'none');
          const hasIcon = Boolean(cand.querySelector('svg, img'));
          if (hasBorder || (hasIcon && txt.length <= 12)) {
            tryAddBox(cand);
          }
        }
      }
    }

    // Оставляем самые точные внутренние поля, сортируем в порядке чтения
    const innerBoxes = rawBoxes.filter(
      (outer) => !rawBoxes.some((inner) => inner !== outer && outer.contains(inner)),
    );
    innerBoxes.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      if (Math.abs(ra.top - rb.top) < 16) return ra.left - rb.left;
      return ra.top - rb.top;
    });

    const inputMap = new Map();
    const inputList = innerBoxes.slice(0, 20).map((el, idx) => {
      let val = '';
      if ('value' in el && typeof el.value === 'string') {
        val = normSpace(el.value);
      } else {
        const innerInput = el.querySelector('input, textarea');
        val = innerInput && typeof innerInput.value === 'string'
          ? normSpace(innerInput.value)
          : normSpace(el.innerText || '');
      }
      const info = { el, index: idx + 1, value: val };
      inputMap.set(el, info);
      return info;
    });

    return { inputMap, inputList };
  }

  function extractTaskFromDom(
    taskRoot,
    dropdownMap = new Map(),
    dropdownList = [],
    ignoreRoot = null,
    tabElsSet = null,
  ) {
    const choiceEls = collectChoiceElements(taskRoot, dropdownMap);
    const allCardEls = collectInteractiveCards(taskRoot, ignoreRoot, tabElsSet, choiceEls);
    const cardThumbs = allCardEls
      .filter((c) => c.imgSrc && c.text)
      .slice(0, 12)
      .map((c) => ({ text: c.text, src: c.imgSrc }));
    const { inputMap, inputList } = collectInputFields(taskRoot, dropdownMap);

    const quickStem = normSpace(taskRoot?.innerText || '').slice(0, 700);
    const taskKind = MATCHING_QUESTION_RE.test(quickStem)
      ? 'matching'
      : ORDERING_QUESTION_RE.test(quickStem)
        ? 'ordering'
        : dropdownList.length > 0
          ? 'dropdown'
          : choiceEls.length >= 2
            ? 'choice'
            : 'text';

    // Для соответствий и порядка НЕ вырезаем карточки и НЕ оформляем их как 1) ... 2) ... выбор
    const excludeChoicesFromStem = taskKind === 'choice';
    const optionContainerSet = excludeChoicesFromStem ? new Set(choiceEls.map((c) => c.el)) : new Set();
    const parts = [];

    function walk(node) {
      if (!node) return;
      if (node.nodeType === Node.TEXT_NODE) {
        parts.push(node.nodeValue || '');
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;

      const el = node;
      if (el.id === 'cdz-helper-root' || el.closest('#cdz-helper-root')) return;
      if (ignoreRoot && (el === ignoreRoot || ignoreRoot.contains(el))) return;
      if (tabElsSet && tabElsSet.has(el)) return;
      if (el.matches('script, style, noscript, header, nav, footer, aside')) return;
      if (el.matches('[role="listbox"], [role="menu"], [role="radiogroup"], [role="dialog"]')) return;
      if (el !== taskRoot && el.matches('[class*="profile" i], [class*="avatar" i], [class*="student" i], [class*="user-info" i]')) return;
      if (
        el.matches(
          '.katex-html, .katex-mathml, annotation, .MathJax_Preview, .MJX_Assistive_MathML, mjx-assistive-mml, .sr-only',
        )
      ) {
        return;
      }
      if (!isVisible(el)) return;
      if (el !== taskRoot && !el.closest('label')) {
        const er = el.getBoundingClientRect();
        if (er.top >= 0 && er.bottom <= 68 && er.height <= 64) return;
      }
      if (optionContainerSet.has(el)) return;

      if (el.matches('button, [role="button"]')) {
        const btnText = normSpace(el.innerText || '');
        if (UI_BOILERPLATE_RE.test(btnText)) return;
      }

      if (dropdownMap.has(el)) {
        const info = dropdownMap.get(el);
        const summary = info.options.length > 0 ? `: ${info.options.join(' | ')}` : '';
        parts.push(` [Пропуск ${info.index}${summary}] `);
        return;
      }

      if (inputMap.has(el)) {
        const info = inputMap.get(el);
        parts.push(` [Поле ${info.index}] `);
        return;
      }

      if (el.classList && el.classList.contains('katex')) {
        const ann = el.querySelector('annotation[encoding="application/x-tex"], annotation');
        if (ann && ann.textContent) {
          const tex = cleanTexString(ann.textContent);
          if (tex) {
            parts.push(` $${tex}$ `);
            return;
          }
        }
      }

      if (
        el.matches('mjx-container, .MathJax, math') &&
        !el.querySelector('select, input, textarea, table, tr, td')
      ) {
        const ann = el.querySelector('annotation[encoding="application/x-tex"], annotation, script[type*="math/tex"]');
        if (ann && ann.textContent) {
          const tex = cleanTexString(ann.textContent);
          if (tex) {
            parts.push(` $${tex}$ `);
            return;
          }
        }
      }

      if (el.tagName === 'TD' || el.tagName === 'TH') {
        parts.push(' ');
        for (const child of el.childNodes) {
          walk(child);
        }
        parts.push(' | ');
        return;
      }

      if (el.tagName === 'SUP' || el.tagName === 'SUB') {
        const inner = normSpace(el.textContent || '');
        if (inner && inner.length <= 24) {
          parts.push(el.tagName === 'SUP' ? `^{${inner}}` : `_{${inner}}`);
          return;
        }
      }

      if (el.tagName === 'BR') {
        parts.push('\n');
        return;
      }

      const isBlock = BLOCK_TAGS.has(el.tagName);
      if (isBlock) parts.push('\n');
      for (const child of el.childNodes) {
        walk(child);
      }
      if (isBlock) parts.push('\n');
    }

    walk(taskRoot);

    let rawLines = parts
      .join('')
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').replace(/\s*\|\s*$/, '').trim())
      .filter((line) => line.length > 0 && !UI_BOILERPLATE_RE.test(line) && !STUDENT_PROFILE_HEADER_RE.test(line));

    const taskHeaderIdx = rawLines.slice(0, 8).findIndex((l) => /^задание\s+\d+\b/i.test(l));
    if (taskHeaderIdx > 0) {
      rawLines = rawLines.slice(taskHeaderIdx);
    }

    let text = rawLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    const board = taskKind === 'matching' && globalThis.CdzMatching.scan(taskRoot, isVisible);
    if (board) {
      const captions = column => column.map(item => item.text).join('\n');
      text += '\n\nСлева:\n' + captions(board.left) + '\nСправа:\n' + captions(board.right);
    }
    text = text.replace(/^(?:задание\s*№?\s*\d+\s*)?\b\d{4,7}\s+DIF:\s*\d+\s+GRP:\s*\d+\s*/i, '');

    if (dropdownList.length > 0) {
      const ddSummary = dropdownList
        .map((d) =>
          d.options.length > 0 ? `Пропуск ${d.index}: ${d.options.join(' | ')}` : `Пропуск ${d.index}: (пусто)`,
        )
        .join('\n');
      text = `${text}\n\nВыпадающие списки:\n${ddSummary}`.trim();
    } else if (excludeChoicesFromStem) {
      const validChoices = choiceEls.map((c) => c.text).filter((t) => t.length > 0);
      if (validChoices.length >= 2) {
        text = `${text}\n\n${validChoices.map((c, idx) => `${idx + 1}) ${c}`).join('\n')}`.trim();
      }
    }

    if (inputList.length > 0) {
      const fieldSummary = inputList.map((f) => `Поле ${f.index}`).join(', ');
      text = `${text}\n\nПоля для ввода ответа: ${fieldSummary} (обязательно укажи точное значение для каждого поля в формате «Поле N: ...»).`.trim();
    }

    return {
      text: text.slice(0, 5800),
      taskKind,
      choiceEls,
      cardEls: allCardEls,
      cardThumbs,
      dropdownList,
      inputList,
    };
  }

  function detectTaskVisuals(taskRoot, taskKind = 'text') {
    if (taskKind === 'matching' || taskKind === 'ordering') return true;
    for (const img of taskRoot.querySelectorAll('img')) {
      if (!isVisible(img)) continue;
      const r = img.getBoundingClientRect();
      if (r.width >= 75 && r.height >= 55) return true;
      if (r.width >= 45 && r.height >= 28 && img.closest('label, [role="radio"], [role="checkbox"]')) {
        const lblText = normSpace(img.closest('label, [role="radio"], [role="checkbox"]')?.innerText || '');
        if (!lblText) return true;
      }
    }
    for (const canvas of taskRoot.querySelectorAll('canvas')) {
      if (!isVisible(canvas)) continue;
      const r = canvas.getBoundingClientRect();
      if (r.width >= 75 && r.height >= 55) return true;
    }
    for (const svg of taskRoot.querySelectorAll('svg')) {
      if (!isVisible(svg)) continue;
      if (svg.closest('button, [role="button"], [role="combobox"], [class*="select" i]')) continue;
      const r = svg.getBoundingClientRect();
      if (r.width >= 85 && r.height >= 65) return true;
    }
    return false;
  }

  // --- Поиск вкладок заданий (вертикальных, горизонтальных, многострочных) ---

  function colorChroma(colorStr) {
    const m = String(colorStr || '').match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/i);
    if (!m) return 0;
    const alpha = m[4] === undefined ? 1 : Number(m[4]);
    if (alpha === 0) return 0;
    const r = Number(m[1]);
    const g = Number(m[2]);
    const b = Number(m[3]);
    return Math.max(r, g, b) - Math.min(r, g, b);
  }

  function findActiveTabIndex(tabs) {
    const explicitIdx = tabs.findIndex(({ el }) => {
      if (el.getAttribute('aria-current') === 'page' || el.getAttribute('aria-current') === 'true') return true;
      if (el.getAttribute('aria-selected') === 'true') return true;
      const cls = typeof el.className === 'string' ? el.className : '';
      return /(^|[\s_-])(active|current|selected)([\s_-]|$)/i.test(cls) && !/(inactive|unselected)/i.test(cls);
    });
    if (explicitIdx >= 0) return explicitIdx;

    const sigs = tabs.map(({ el }) => {
      const st = getComputedStyle(el);
      return `${st.backgroundColor}|${st.borderColor}`;
    });
    if (tabs.length >= 3) {
      const counts = new Map();
      for (const s of sigs) counts.set(s, (counts.get(s) || 0) + 1);
      const uniques = sigs.map((s, i) => (counts.get(s) === 1 ? i : -1)).filter((i) => i >= 0);
      if (uniques.length === 1) return uniques[0];
    }

    let bestIdx = 0;
    let bestScore = -1;
    tabs.forEach(({ el }, idx) => {
      const st = getComputedStyle(el);
      const sc =
        colorChroma(st.borderColor) +
        colorChroma(st.backgroundColor) +
        (Number(st.fontWeight) >= 600 ? 30 : 0) +
        (parseFloat(st.borderTopWidth) >= 2 ? 40 : 0);
      if (sc > bestScore) {
        bestScore = sc;
        bestIdx = idx;
      }
    });
    return bestIdx;
  }

  const TAB_EXCLUDED_ANCESTOR =
    'footer, label, [role="radiogroup"], [role="listbox"], [role="menu"], table, .katex, [class*="option" i], [class*="answer" i]:not([class*="answered" i]), [class*="choice" i], [class*="variant" i], [class*="radio" i], [class*="checkbox" i]';

  function resolveTabTarget(el, digitStr) {
    let bestInteractive = null;
    let bestSecondary = null;
    let cur = el;
    for (let depth = 0; depth < 4 && cur && cur !== document.body && cur !== document.documentElement; depth++) {
      if (!isVisible(cur) || cur.closest(TAB_EXCLUDED_ANCESTOR)) break;
      if (cur.querySelector('input[type="radio"], input[type="checkbox"]')) break;
      if (normSpace(cur.innerText || cur.textContent || '') !== digitStr) break;
      const r = cur.getBoundingClientRect();
      if (r.width < 16 || r.width > 120 || r.height < 16 || r.height > 100) break;

      if (cur.matches('button, a, [role="button"], [role="tab"]')) {
        bestInteractive = cur;
      } else if (cur.matches('li') || getComputedStyle(cur).cursor === 'pointer') {
        bestSecondary = cur;
      }
      cur = cur.parentElement;
    }
    return bestInteractive || bestSecondary || el;
  }

  function findCommonAncestor(elements, maxDepth = 7) {
    if (elements.length === 0) return null;
    let anc = elements[0].parentElement;
    for (let depth = 0; depth < maxDepth && anc && anc !== document.documentElement; depth++) {
      if (elements.every((el) => anc.contains(el))) return anc;
      anc = anc.parentElement;
    }
    return null;
  }

  function validateTabCluster(rawItems, axis, allCandidates = []) {
    const byNum = new Map();
    for (const item of rawItems) {
      if (!byNum.has(item.num)) byNum.set(item.num, item);
    }
    const sorted = Array.from(byNum.values()).sort((a, b) => a.num - b.num);
    if (sorted.length < 2 || sorted[0].num !== 1 || !sorted.some((t) => t.num === 2)) {
      return null;
    }

    let seq = [sorted[0]];
    for (let i = 1; i < sorted.length; i++) {
      const prev = seq[seq.length - 1];
      const cur = sorted[i];
      const prevPos = axis === 'vertical' ? prev.rect.top : prev.rect.left;
      const curPos = axis === 'vertical' ? cur.rect.top : cur.rect.left;
      if (curPos < prevPos - 2 || curPos - prevPos > 220) break;
      seq.push(cur);
    }
    if (seq.length < 2 || !seq.some((t) => t.num === 2)) return null;

    const els = seq.map((t) => t.el);
    const anc = findCommonAncestor(els, 7);
    if (!anc) return null;
    if (anc.matches('[role="radiogroup"], [role="listbox"], [role="menu"]')) return null;
    const ancCls = typeof anc.className === 'string' ? anc.className : '';
    if (/(option|options|choice|choices|variant|variants|radio|checkbox)/i.test(ancCls) || (/(answer|answers)/i.test(ancCls) && !/answered/i.test(ancCls))) {
      return null;
    }

    // Расширяем многострочную/перенесённую сетку вкладок (напр. 1..20 в одном контейнере)
    if (anc !== document.body && anc !== document.documentElement && allCandidates.length > seq.length) {
      const avgW = seq.reduce((s, t) => s + t.rect.width, 0) / seq.length;
      const avgH = seq.reduce((s, t) => s + t.rect.height, 0) / seq.length;
      const mergedMap = new Map(seq.map((t) => [t.num, t]));
      for (const c of allCandidates) {
        if (!anc.contains(c.el)) continue;
        if (Math.abs(c.rect.width - avgW) <= 28 && Math.abs(c.rect.height - avgH) <= 28) {
          if (!mergedMap.has(c.num)) mergedMap.set(c.num, c);
        }
      }
      const merged = Array.from(mergedMap.values()).sort((a, b) => a.num - b.num);
      if (merged.length > seq.length && merged[0].num === 1 && merged.some((t) => t.num === 2)) {
        seq = merged;
      }
    }

    const avgLeft = seq.reduce((s, t) => s + t.rect.left, 0) / seq.length;
    const avgTop = seq.reduce((s, t) => s + t.rect.top, 0) / seq.length;
    const isEdgeNav = (axis === 'vertical' && avgLeft < 240) || (axis === 'horizontal' && avgTop < 220);

    let stripRoot = null;
    if (anc !== document.body && anc !== document.documentElement) {
      const sr = anc.getBoundingClientRect();
      const nonDigitText = normSpace(anc.innerText || '').replace(/\d+/g, '').trim();
      const isTightStrip =
        (axis === 'vertical' && sr.width < window.innerWidth * 0.3) ||
        (axis === 'horizontal' && sr.height < 110) ||
        nonDigitText.length <= 16;
      if (isTightStrip) {
        stripRoot = anc;
      }
    }

    return {
      tabs: seq.map(({ el, num }) => ({ el, num })),
      axis,
      stripRoot,
      isEdgeNav,
      edgeDist: axis === 'vertical' ? avgLeft : avgTop,
    };
  }

  function findTaskTabs() {
    const rawEls = Array.from(document.querySelectorAll('a, button, [role="button"], [role="tab"], li, div, span'));
    const targetMap = new Map();

    for (const el of rawEls) {
      if (!isVisible(el)) continue;
      if (el.closest(TAB_EXCLUDED_ANCESTOR)) continue;
      if (el.querySelector('input[type="radio"], input[type="checkbox"]')) continue;

      const r = el.getBoundingClientRect();
      if (r.width < 16 || r.width > 120 || r.height < 16 || r.height > 100) continue;

      const txt = normSpace(el.innerText || el.textContent || '');
      if (!/^\d{1,2}$/.test(txt)) continue;
      const num = Number(txt);
      if (num < 1 || num > 99) continue;

      const target = resolveTabTarget(el, txt);
      if (!targetMap.has(target)) {
        targetMap.set(target, { el: target, num, rect: target.getBoundingClientRect() });
      }
    }

    const candidates = Array.from(targetMap.values()).filter(
      (outer, _, arr) => !arr.some((inner) => inner !== outer && outer.el.contains(inner.el)),
    );
    if (candidates.length < 2) return { tabs: [], activeIndex: -1, stripRoot: null };

    const validClusters = [];
    for (const seed of candidates) {
      const vGroup = candidates
        .filter((c) => Math.abs(c.rect.left - seed.rect.left) <= 24 && Math.abs(c.rect.width - seed.rect.width) <= 28)
        .sort((a, b) => a.rect.top - b.rect.top);
      const vCluster = validateTabCluster(vGroup, 'vertical', candidates);
      if (vCluster) validClusters.push(vCluster);

      const hGroup = candidates
        .filter((c) => Math.abs(c.rect.top - seed.rect.top) <= 24 && Math.abs(c.rect.height - seed.rect.height) <= 28)
        .sort((a, b) => a.rect.left - b.rect.left);
      const hCluster = validateTabCluster(hGroup, 'horizontal', candidates);
      if (hCluster) validClusters.push(hCluster);
    }

    if (validClusters.length === 0) {
      return { tabs: [], activeIndex: -1, stripRoot: null };
    }

    validClusters.sort(
      (a, b) =>
        b.tabs.length - a.tabs.length ||
        Number(b.isEdgeNav) - Number(a.isEdgeNav) ||
        a.edgeDist - b.edgeDist,
    );

    const best = validClusters[0];
    const activeIndex = findActiveTabIndex(best.tabs);
    return { tabs: best.tabs, activeIndex, stripRoot: best.stripRoot };
  }

  function detectActiveTaskNumber(taskRoot = null, tabsInfo = null) {
    const resolved = tabsInfo || findTaskTabs();
    if (resolved.tabs.length >= 2 && resolved.activeIndex >= 0) {
      return resolved.tabs[resolved.activeIndex]?.num ?? null;
    }
    const root = taskRoot || findTaskContainer(resolved);
    const head = (root?.innerText || '').slice(0, 260);
    const m = head.match(/задание\s*(\d{1,2})/i);
    return m ? Number(m[1]) : null;
  }

  // --- Лёгкий скан DOM (для «Показать на странице» без лишних кликов) ------

  function scanCurrentDomLight() {
    const tabsInfo = findTaskTabs();
    const taskRoot = findTaskContainer(tabsInfo);
    const scroller = findScrollTarget(taskRoot);
    const tabElsSet = new Set(tabsInfo.tabs.map((t) => t.el));
    const dropdownEls = listDropdownTriggersLight(taskRoot);
    const ddMap = new Map(dropdownEls.map((d) => [d.el, d]));
    const choiceEls = collectChoiceElements(taskRoot, ddMap);
    const cardEls = collectInteractiveCards(taskRoot, tabsInfo.stripRoot, tabElsSet, choiceEls);
    const inputEls = collectInputFields(taskRoot, ddMap).inputList;
    return {
      taskRoot,
      board: MATCHING_QUESTION_RE.test(normSpace(taskRoot.innerText).slice(0, 700)) && globalThis.CdzMatching.scan(taskRoot, isVisible),
      scroller,
      choiceEls,
      cardEls,
      dropdownEls,
      inputEls,
      tabsInfo,
    };
  }

  // Local fonts are cosmetic. Restrictive page policies keep a system fallback.
  if (typeof FontFace === 'function' && document.fonts && chrome.runtime?.getURL) {
    for (const [file, range] of [
      ['golos-text-cyrillic.woff2', 'U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116'],
      ['golos-text-latin.woff2', 'U+0000-00FF,U+2000-206F,U+2191,U+2193,U+2212'],
    ]) {
      try {
        const face = new FontFace('CDZ Golos', `url("${chrome.runtime.getURL('assets/' + file)}")`, { weight: '400 700', unicodeRange: range });
        face.load().then((font) => document.fonts.add(font)).catch(() => {});
      } catch { /* The interface remains usable without the bundled font. */ }
    }
  }

  // --- Построение изолированного Shadow DOM UI -----------------------------

  const host = document.createElement('div');
  host.id = 'cdz-helper-root';
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483640;display:block;';
  const shadow = host.attachShadow({ mode: 'open' });

  shadow.innerHTML = `
    <style>
      :host {
        --bg: #F2F6F4;
        --surface: #FFFFFF;
        --subtle: #E5EFEB;
        --ink: #193D35;
        --muted: #52665F;
        --border: #193D3526;
        --accent: #193D35;
        --accent-hover: #285D50;
        --accent-soft: #E5EFEB;
        --verified: #226042;
        --verified-bg: #E7F2EB;
        --verified-border: #C0D6C8;
        --danger: #A63327;
        --danger-bg: #FCECE7;
        --shadow: 0 16px 70px -24px rgba(25,61,53,.22), 0 0 0 1px rgba(25,61,53,.05);
        font-family: "CDZ Golos", "Golos Text", system-ui, sans-serif;
        font-size: 14px;
        line-height: 1.55;

        --on-accent: #FFFFFF;

        --signal: #B94425;

        --focus: #D65330;
      }
      .root[data-theme="dark"] {
        --bg: #10231B;
        --surface: #182E24;
        --subtle: #233E30;
        --ink: #E7F2EC;
        --muted: #ABC3B5;
        --border: #ABC3B52B;
        --accent: #C4E1D2;
        --accent-hover: #D7ECDF;
        --accent-soft: #273F34;
        --verified: #B2D6C1;
        --verified-bg: #233E30;
        --verified-border: #42624F;
        --danger: #F3B1A2;
        --danger-bg: #492A24;

        --on-accent: #132D23;

        --signal: #F2B296;

        --focus: #F2B296;
      }
      * { box-sizing: border-box; }
      [hidden] { display: none !important; }

      #auto-pointer {
        position: fixed;
        z-index: 2147483646;
        left: 0;
        top: 0;
        pointer-events: none;
        color: #193D35;
        filter: drop-shadow(0 2px 3px #102e2450);
        transition: transform 230ms cubic-bezier(.25,.7,.25,1);
      }
      #auto-pointer svg { position: absolute; left: -3px; top: -3px; }
      #auto-pointer span {
        position: absolute;
        top: 21px;
        left: 19px;
        background: #193D35;
        border: 1.5px solid white;
        border-radius: 4px 12px 12px 12px;
        padding: 3px 9px;
        color: white;
        white-space: nowrap;
        font: 600 12px/1.4 "CDZ Golos", system-ui, sans-serif;
      }
      #auto-pointer.flip-x span { left: auto; right: 8px; }
      #auto-pointer.flip-y span { top: auto; bottom: 8px; }
      #auto-pointer.pressing::before {
        content: "";
        position: absolute;
        inset: -12px;
        border: 3px solid #D65330;
        border-radius: 50%;
        background: #D6533022;
        animation: tap 450ms ease-out both;
      }
      @keyframes tap { to { transform: scale(2); opacity: 0; } }
      @media (prefers-reduced-motion: reduce) {
        #auto-pointer { transition: none; }
        #auto-pointer.pressing::before { animation: none; }
      }
      #status-box.idle .spinner { display: none; }
      #status-box, #err-box { flex-shrink: 0; margin: 0 12px 6px; overflow-wrap: anywhere; }
      #err-box { max-height: 28%; overflow-y: auto; }

      .page-hints {
        position: fixed;
        inset: 0;
        pointer-events: none;
        z-index: 2147483635;
      }
      .hint-box {
        position: fixed;
        border: 2.5px dashed #6FA187;
        border-radius: 10px;
        background: rgba(111,161,135,.12);
        box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.5);
        pointer-events: none;
      }
      .hint-tag {
        position: fixed;
        padding: 3px 9px;
        border-radius: 999px;
        background: #226042;
        color: #FFFFFF;
        font-size: 11.5px;
        font-weight: 700;
        box-shadow: 0 4px 12px rgba(25,61,53,.16);
        pointer-events: none;
        white-space: nowrap;
        max-width: 280px;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .fab {
        position: fixed;
        right: 18px;
        bottom: 18px;
        pointer-events: auto;
        display: inline-flex;
        align-items: center;
        gap: 8px;
        padding: 9px 15px 9px 10px;
        border: 1px solid rgba(255, 255, 255, 0.2);
        border-radius: 999px;
        background: var(--accent);
        color: var(--on-accent);
        font: inherit;
        font-size: 13.5px;
        font-weight: 600;
        cursor: pointer;
        box-shadow: var(--shadow);
      }
      .fab:hover { background: var(--accent-hover); }

      .panel {
        position: fixed;
        top: 14px;
        right: 14px;
        width: 416px;
        height: min(760px, calc(100vh - 28px));
        min-width: 300px;
        max-width: calc(100vw - 16px);
        min-height: 280px;
        max-height: calc(100vh - 16px);
        pointer-events: auto;
        display: flex;
        flex-direction: column;
        border: 6px solid var(--subtle);
        border-radius: 23px;
        background: var(--surface);
        color: var(--ink);
        box-shadow: var(--shadow);
        overflow: hidden;
        z-index: 2147483640;
      }
      .panel.is-collapsed {
        height: auto !important;
        min-height: 0 !important;
        width: auto !important;
        min-width: 220px;
        max-width: min(360px, calc(100vw - 16px));
        border-radius: 999px;

        border-width: 3px;
      }
      .panel.is-collapsed .body,
      .panel.is-collapsed .rz {
        display: none !important;
      }
      .panel.is-collapsed .head {
        border-bottom: 0;
        padding: 7px 10px;
      }

      .head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        padding: 13px 10px 12px;
        border-bottom: 0;
        background: var(--surface);
        cursor: move;
        user-select: none;
        touch-action: none;
      }
      .brand {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        font-weight: 700;
        font-size: 16px;

        letter-spacing: -.055em;
      }
      .pill-count {
        font-size: 11.5px;
        font-weight: 700;
        padding: 2px 7px;
        border-radius: 999px;
        background: var(--accent-soft);
        color: var(--accent);
      }
      .mark {
        display: grid;
        place-items: center;
        width: 27px;
        height: 27px;
        border-radius: 0;
        background: transparent;
        color: #FFFFFF;
        font-size: 13px;
        flex-shrink: 0;
      }
      .head-btns {
        display: inline-flex;
        gap: 2px;
        flex-shrink: 0;
      }
      .icon-btn {
        width: 26px;
        height: 28px;
        border: 0;
        border-radius: 7px;
        background: transparent;
        color: var(--ink);
        font: inherit;
        font-size: 13px;
        font-weight: 500;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding: 0;
      }
      .icon-btn:hover, .icon-btn.is-active { border-color: var(--accent); color: var(--accent); }

      .rz {
        position: absolute;
        z-index: 5;
        touch-action: none;
      }
      .rz-l { left: 0; top: 44px; bottom: 14px; width: 6px; cursor: ew-resize; }
      .rz-r { right: 0; top: 44px; bottom: 14px; width: 6px; cursor: ew-resize; }
      .rz-b { left: 14px; right: 14px; bottom: 0; height: 6px; cursor: ns-resize; }
      .rz-bl { left: 0; bottom: 0; width: 14px; height: 14px; cursor: nesw-resize; }
      .rz-br { right: 0; bottom: 0; width: 14px; height: 14px; cursor: nwse-resize; }

      .body {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        padding: 6px 12px 16px;
        display: grid;
        gap: 15px;
        align-content: start;

        scrollbar-width: thin;

        scrollbar-color: var(--border) transparent;
      }

      .controls-stack {
        display: grid;
        gap: 8px;

        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
      .controls-row {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;

        grid-column: 1 / -1;
      }
      .btn {
        padding: 10px 12px;
        border-radius: 11px;
        border: 1px solid var(--border);
        background: var(--surface);
        color: var(--ink);
        font: inherit;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        text-align: center;
        display: grid;
        gap: 2px;
        justify-items: center;

        min-height: 36px;

        transition: background-color 180ms cubic-bezier(.22,1,.36,1), transform 180ms cubic-bezier(.22,1,.36,1);
      }
      .btn-left {
        text-align: left;
        justify-items: start;
        padding: 13px 12px;

        background: var(--bg);

        border-color: transparent;
      }
      .btn-title {
        font-size: 12px;
        font-weight: 600;
        line-height: 1.4;
      }
      .btn-sub {
        font-size: 10px;
        font-weight: 400;
        opacity: .8;
        line-height: 1.5;
      }
      .btn:hover:not(:disabled) { border-color: var(--accent); background: var(--accent-soft); }
      .btn:disabled { opacity: 0.55; cursor: not-allowed; }
      .btn-pri {
        border-color: var(--accent);
        background: var(--accent);
        color: var(--on-accent);
      }
      .btn-pri:hover:not(:disabled) { background: var(--accent-hover); color: var(--on-accent); }
      .btn-ok {
        border-color: var(--verified);
        background: var(--verified);
        color: var(--on-accent);
      }
      .btn-ok:hover:not(:disabled) { background: var(--accent-hover); color: var(--on-accent); }
      .btn-hint {
        border-color: var(--verified-border);
        background: var(--verified-bg);
        color: var(--verified);
      }
      .btn-danger {
        border-color: var(--danger);
        background: var(--danger-bg);
        color: var(--danger);
      }

      .watch-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 8px 0;
        border: 0;
        border-radius: 10px;
        background: transparent;
        font-size: 12.5px;
      }
      .watch-label {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        cursor: pointer;
        color: var(--ink);
      }
      .watch-label input { width: 15px; height: 15px; margin-top: 2px; accent-color: var(--accent); flex-shrink: 0; }
      .watch-text { display: grid; gap: 1px; }
      .watch-sub { font-size: 10px; color: var(--muted); }
      .quota {
        font-size: 11.5px;
        color: var(--muted);
        font-variant-numeric: tabular-nums;
        flex-shrink: 0;
      }
      .watch-right {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;

        flex-wrap: wrap;

        max-width: 80px;

        justify-content: flex-end;
      }
      .btn-mini-pause {
        padding: 3px 8px;
        border: 1px solid var(--border);
        border-radius: 7px;
        background: var(--subtle);
        color: var(--muted);
        font: inherit;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        white-space: nowrap;
      }
      .btn-mini-pause:hover { border-color: var(--accent); color: var(--ink); }
      .btn-mini-pause.is-paused, .icon-btn.is-paused {
        border-color: var(--danger);
        background: var(--danger-bg);
        color: var(--danger);
      }
      .pause-banner {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 8px 11px;
        border: 1px solid var(--accent);
        border-radius: 9px;
        background: var(--accent-soft);
        font-size: 12px;
        font-weight: 600;
        color: var(--ink);
      }
      .pause-banner-acts {
        display: inline-flex;
        gap: 6px;
        flex-shrink: 0;
      }
      .status-stop {
        margin-left: auto;
        padding: 4px 9px;
        font-size: 11.5px;
        flex-shrink: 0;
      }

      .task-bar {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
        padding: 8px;
        border: 1px solid var(--border);
        border-radius: 10px;
        background: var(--surface);
      }
      .task-pill {
        padding: 4px 10px;
        border: 1px solid var(--border);
        border-radius: 999px;
        background: var(--bg);
        color: var(--muted);
        font: inherit;
        font-size: 12px;
        font-weight: 700;
        cursor: pointer;
        font-variant-numeric: tabular-nums;
      }
      .task-pill:hover { border-color: var(--accent); color: var(--ink); }
      .task-pill.is-solved {
        border-color: var(--verified-border);
        background: var(--verified-bg);
        color: var(--verified);
      }
      .task-pill.is-current {
        border-color: var(--accent);
        background: var(--accent);
        color: #FFFFFF;
      }

      .status {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 9px 11px;
        border-radius: 9px;
        background: var(--accent-soft);
        color: var(--ink);
        font-size: 12.5px;
        font-weight: 600;
      }
      .spinner {
        width: 14px;
        height: 14px;
        border: 2px solid var(--border);
        border-top-color: var(--accent);
        border-radius: 50%;
        animation: cdz-spin 0.9s cubic-bezier(.4,0,.6,1) infinite;
        flex-shrink: 0;
      }
      @keyframes cdz-spin { to { transform: rotate(360deg); } }

      .err {
        padding: 9px 11px;
        border-radius: 9px;
        background: var(--danger-bg);
        color: var(--danger);
        font-size: 12.5px;
      }

      .card {
        padding: 16px;
        border: 5px solid var(--bg);
        border-radius: 18px;
        background: var(--surface);
        display: grid;
        gap: 13px;
      }
      .badges {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }
      .badge {
        padding: 3px 8px;
        border: 1px solid var(--border);
        border-radius: 999px;
        background: var(--subtle);
        color: var(--muted);
        font-size: 11.5px;
        font-weight: 600;
      }
      .badge-ok {
        border-color: var(--verified-border);
        background: var(--verified-bg);
        color: var(--verified);
      }

      .preview-wrap {
        display: grid;
        gap: 4px;
      }
      .preview-btn {
        padding: 0;
        border: 1px solid var(--border);
        border-radius: 9px;
        background: var(--bg);
        overflow: hidden;
        cursor: zoom-in;
      }
      .preview-btn:hover { border-color: var(--accent); }
      .preview-thumb {
        display: block;
        width: 100%;
        max-height: 240px;
        object-fit: contain;
        background: #FFFFFF;
      }
      .preview-cap {
        font-size: 11px;
        color: var(--muted);
        text-align: center;
      }

      .q-text {
        margin: 0;
        font-size: 14px;
        font-weight: 500;
        overflow-wrap: anywhere;

        line-height: 1.6;
      }
      .opts-lbl {
        font-size: 11px;
        font-weight: 700;
        color: var(--verified);
        text-transform: uppercase;
        letter-spacing: 0.03em;
      }
      .opts { display: grid; gap: 5px; }
      .opt {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 7px 9px;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: var(--bg);
        font-size: 12.5px;
        overflow-wrap: anywhere;
      }
      .opt.is-ok {
        border-color: var(--verified-border);
        background: var(--verified-bg);
        color: var(--verified);
        font-weight: 700;
      }
      .opt-thumb {
        width: 42px;
        height: 42px;
        object-fit: cover;
        border-radius: 6px;
        border: 1px solid var(--border);
        background: #FFFFFF;
        flex-shrink: 0;
      }

      .ans-box {
        padding: 14px 15px;
        border-radius: 11px;
        background: var(--accent-soft);
      }
      .ans-lbl {
        font-size: 10px;
        font-weight: 500;
        color: var(--accent);
        text-transform: none;
        letter-spacing: 0;
      }
      .ans-val {
        margin-top: 7px;
        font-size: 20px;
        font-weight: 600;
        overflow-wrap: anywhere;
      }
      .blank-list, .group-cards, .seq-list, .pair-list {
        display: grid;
        gap: 6px;
        margin-top: 6px;
      }
      .blank-row, .pair-row, .seq-row {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 9px;
        border-radius: 8px;
        background: var(--surface);
        border: 1px solid var(--border);
        font-size: 12.5px;
      }
      .blank-k {
        font-size: 11.5px;
        font-weight: 700;
        color: var(--muted);
        flex-shrink: 0;
      }
      .blank-v {
        font-weight: 700;
        color: var(--ink);
        text-align: right;
        overflow-wrap: anywhere;
      }
      .pair-row {
        justify-content: flex-start;
        align-items: center;
        border-left: 3px solid var(--accent);
      }
      .pair-l { font-weight: 600; color: var(--ink); flex: 1 1 auto; }
      .pair-arr { color: var(--muted); font-weight: 700; flex-shrink: 0; }
      .pair-r { font-weight: 700; color: var(--accent); text-align: right; }

      .group-card {
        padding: 8px 10px;
        border: 1px solid var(--border);
        border-left: 4px solid var(--grp-color, var(--accent));
        border-radius: 9px;
        background: var(--surface);
        display: grid;
        gap: 6px;
      }
      .group-head {
        display: flex;
        align-items: center;
        gap: 8px;
        font-weight: 700;
        font-size: 12.5px;
        color: var(--grp-color, var(--accent));
      }
      .group-thumb {
        width: 44px;
        height: 44px;
        border-radius: 6px;
        object-fit: cover;
        border: 1px solid var(--border);
        background: #FFFFFF;
        flex-shrink: 0;
        cursor: zoom-in;
      }
      .group-ul {
        margin: 0;
        padding-left: 16px;
        display: grid;
        gap: 3px;
        font-size: 12.5px;
        color: var(--ink);
      }

      .seq-row {
        justify-content: flex-start;
        align-items: center;
        gap: 9px;
      }
      .seq-num {
        width: 22px;
        height: 22px;
        border-radius: 999px;
        background: var(--accent);
        color: #FFFFFF;
        font-size: 11.5px;
        font-weight: 700;
        display: grid;
        place-items: center;
        flex-shrink: 0;
      }
      .seq-text { font-weight: 600; color: var(--ink); overflow-wrap: anywhere; }

      .expl-wrap { display: grid; gap: 3px; }
      .expl-lbl {
        font-size: 10px;
        font-weight: 500;
        color: var(--muted);
        text-transform: none;
        letter-spacing: 0;
      }
      .expl {
        margin: 0;
        padding-left: 10px;
        border-left: 2px solid var(--border);
        font-size: 12px;
        color: var(--muted);
        overflow-wrap: anywhere;

        line-height: 1.7;
      }
      .card-actions {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }
      .card-actions .btn { flex: 1 1 auto; }

      .cdz-frac {
        display: inline-flex;
        flex-direction: column;
        align-items: center;
        vertical-align: middle;
        margin: 0 2px;
        font-size: 0.85em;
        line-height: 1.05;
      }
      .cdz-frac > span:first-child { padding: 0 3px 1px; border-bottom: 1px solid currentColor; }
      .cdz-frac > span:last-child { padding: 1px 3px 0; }
      .cdz-math { font-family: Georgia, "Times New Roman", serif; }

      .session {
        display: grid;
        gap: 10px;
        padding-top: 15px;
        border-top: 1px solid var(--border);
      }
      .session-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        font-size: 13px;
        font-weight: 500;

        flex-wrap: wrap;
      }
      .session-head-btns {
        display: inline-flex;
        gap: 6px;

        flex-wrap: wrap;
      }
      .session-item {
        display: grid;
        gap: 2px;
        padding: 12px;
        border: 1px solid var(--border);
        border-radius: 12px;
        background: var(--bg);
        color: var(--ink);
        font: inherit;
        text-align: left;
        cursor: pointer;

        border-color: transparent;
      }
      .session-item:hover { border-color: var(--accent); }
      .session-item.is-active { border-color: var(--accent); background: var(--accent-soft); }
      .session-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
      }
      .session-num {
        font-size: 11px;
        font-weight: 700;
        color: var(--verified);
      }
      .session-q {
        font-size: 12px;
        color: var(--muted);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .session-a {
        font-size: 12.5px;
        font-weight: 700;
        color: var(--accent);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .lightbox {
        position: fixed;
        inset: 0;
        background: rgba(15, 23, 42, 0.85);
        display: grid;
        place-items: center;
        padding: 24px;
        pointer-events: auto;
        z-index: 2147483645;
      }
      .lightbox img {
        max-width: min(94vw, 1100px);
        max-height: 90vh;
        border-radius: 12px;
        background: #FFFFFF;
        box-shadow: var(--shadow);
      }
      .lightbox-close {
        position: fixed;
        top: 16px;
        right: 20px;
        width: 38px;
        height: 38px;
        border-radius: 999px;
        border: 0;
        background: #FFFFFF;
        color: #193D35;
        font-size: 18px;
        font-weight: 700;
        cursor: pointer;
      }

      .crop-overlay {
        position: fixed;
        inset: 0;
        pointer-events: auto;
        cursor: crosshair;
        background: rgba(15, 23, 42, 0.35);
      }
      .crop-bar {
        position: fixed;
        top: 14px;
        left: 50%;
        transform: translateX(-50%);
        display: inline-flex;
        align-items: center;
        gap: 10px;
        padding: 8px 14px;
        border-radius: 999px;
        background: #193D35;
        color: #FFFFFF;
        font-size: 13px;
        font-weight: 600;
        box-shadow: var(--shadow);
      }
      .crop-box {
        position: fixed;
        border: 2px solid #D65330;
        background: rgba(214,83,48,.09);
        box-shadow: 0 0 0 9999px rgba(15, 23, 42, 0.35);
        pointer-events: none;
      }

      .main-view, .settings-view {
        display: grid;
        gap: 11px;
        align-content: start;
      }
      .main-view[hidden], .settings-view[hidden] {
        display: none !important;
      }
      .settings-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .settings-title {
        font-size: 20px;
        font-weight: 500;

        letter-spacing: -.045em;
      }
      .mode-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
      }
      .mode-card {
        display: grid;
        gap: 4px;
        padding: 15px 12px;
        border: 1.5px solid var(--border);
        border-radius: 13px;
        background: var(--surface);
        color: var(--ink);
        font: inherit;
        text-align: left;
        cursor: pointer;

        border-width: 1px;
      }
      .mode-card strong { font-size: 13px; }
      .mode-card span { font-size: 11.5px; color: var(--muted); line-height: 1.3; }
      .mode-card.is-on {
        border-color: var(--accent);
        background: var(--accent-soft);
      }
      .mode-card.is-on strong { color: var(--accent); }
      .note-box {
        padding: 12px;
        border: 0;
        border-radius: 9px;
        background: var(--subtle);
        color: var(--muted);
        font-size: 11px;
        line-height: 1.65;
      }
      .toggle-list {
        display: grid;
        gap: 7px;
      }
      .toggle-row {
        display: flex;
        align-items: center;
        gap: 9px;
        padding: 12px;
        border: 1px solid var(--border);
        border-radius: 10px;
        background: var(--surface);
        font-size: 12px;
        cursor: pointer;

        line-height: 1.6;
      }
      .toggle-row input {
        width: 15px;
        height: 15px;
        accent-color: var(--accent);
        flex-shrink: 0;
      }
      .tg-card {
        display: grid;
        gap: 8px;
        padding: 15px;
        border: 5px solid var(--bg);
        border-radius: 17px;
        background: var(--surface);
      }
      .tg-status {
        font-size: 12.5px;
        line-height: 1.38;
      }
      .tg-actions {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }
      .perfect-banner {
        padding: 9px 11px;
        border: 1px solid var(--verified-border);
        border-radius: 10px;
        background: var(--verified-bg);
        color: var(--verified);
        font-size: 12.5px;
        font-weight: 700;
      }
      .sheet-bar {
        display: grid;
        gap: 7px;
        padding: 10px 11px;
        border: 1px solid var(--border);
        border-radius: 11px;
        background: var(--surface);
      }
      .sheet-bar-title {
        font-size: 12px;
        font-weight: 700;
        color: var(--accent);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .sheet-bar-row {
        display: flex;
        flex-wrap: wrap;
        gap: 6px;
      }
      .history-box {
        border-top: 1px solid var(--border);
        padding-top: 8px;
      }
      .history-summary {
        cursor: pointer;
        font-size: 12.5px;
        font-weight: 700;
        color: var(--muted);
        user-select: none;
      }
      .history-list {
        display: grid;
        gap: 6px;
        margin-top: 8px;
      }
      .history-item {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 7px 9px;
        border: 1px solid var(--border);
        border-radius: 9px;
        background: var(--surface);
        font-size: 12px;
      }
      .history-item-meta {
        min-width: 0;
        display: grid;
        gap: 2px;
      }
      .history-item-title {
        font-weight: 600;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .history-item-sub {
        font-size: 11px;
        color: var(--muted);
      }
      .history-item-acts {
        display: inline-flex;
        gap: 4px;
        flex-shrink: 0;
      }
      @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition-duration: 0.01ms !important; scroll-behavior: auto !important; } }

      button:focus-visible, input:focus-visible, summary:focus-visible { outline: 3px solid var(--focus); outline-offset: 3px; }
      .panel-intro { padding: 5px 1px 5px; }
      .panel-intro p { margin: 0 0 5px; color: var(--signal); font-size: 10px; }
      .panel-intro h2 { margin: 0; font-size: 23px; font-weight: 500; line-height: 1.3; letter-spacing: -.05em; }
      .panel.is-collapsed .brand { font-size: 14px; gap: 5px; }
      .panel.is-collapsed .mark { width: 22px; height: 22px; }
      .panel.is-collapsed .pill-count { font-size: 10px; padding: 2px 5px; }
      .mark img { width: 100%; height: 100%; }
      .fab img { width: 25px; height: 25px; }
      #btn-screen { grid-column: 1 / -1; position: relative; padding: 16px 56px 16px 16px; border-radius: 15px; background: var(--accent); color: var(--on-accent); min-height: 80px; }
      #btn-screen .btn-title { font-size: 14px; }
      #btn-screen .button-arrow { position: absolute; right: 12px; top: 50%; transform: translateY(-50%); display: grid; place-items: center; width: 32px; height: 32px; border-radius: 50%; background: #ffffff20; font-size: 19px; font-weight: 400; }
      #btn-screen:hover { background: var(--accent-hover); }
      .btn:active:not(:disabled) { transform: scale(.985); }
      .root[data-theme="dark"] { color-scheme: dark; }
      .root[data-theme="light"] { color-scheme: light; }
    </style>

    <div class="root" id="root">
      <div class="page-hints" id="page-hints"></div>
      <div id="auto-pointer" aria-hidden="true" hidden>
        <svg width="26" height="31" viewBox="0 0 26 31">
          <path d="M3 3L23 16L14 17L10 28Z" stroke="#fff" stroke-width="2.5" stroke-linejoin="round" fill="currentColor"/>
        </svg>
        <span></span>
      </div>

      <button class="fab" id="fab" type="button" title="Открыть РешуЦДЗ (Alt+S)">
        <img src="${chrome.runtime.getURL('assets/mark.svg')}" alt="" />
        <span>РешуЦДЗ</span>
      </button>

      <aside class="panel" id="panel" aria-label="Помощник РешуЦДЗ" hidden>
        <div class="rz rz-l" data-rz="l"></div>
        <div class="rz rz-r" data-rz="r"></div>
        <div class="rz rz-b" data-rz="b"></div>
        <div class="rz rz-bl" data-rz="bl"></div>
        <div class="rz rz-br" data-rz="br"></div>

        <div class="head" id="panel-head" title="Перетащите окно в удобное место">
          <span class="brand">
            <span class="mark"><img src="${chrome.runtime.getURL('assets/mark.svg')}" alt="" /></span>
            <span>РешуЦДЗ</span>
            <span class="pill-count" id="collapse-count" hidden>0</span>
          </span>
          <div class="head-btns">
            <button class="icon-btn" id="pause-btn" type="button" aria-label="Приостановить помощника" title="Остановить агента ненадолго (пауза 5 мин)">⏸</button>
            <button class="icon-btn" id="settings-btn" type="button" aria-label="Настройки помощника" title="Настройки режимов и Telegram">⚙</button>
            <button class="icon-btn" id="collapse-btn" type="button" aria-label="Свернуть или развернуть панель" title="Сжать в компактную полосу">−</button>
            <button class="icon-btn" id="theme-btn" type="button" aria-label="Сменить тему" title="Сменить тему">◐</button>
            <button class="icon-btn" id="close-btn" type="button" aria-label="Скрыть панель" title="Скрыть">✕</button>
          </div>
        </div>

        <div class="status" id="status-box" hidden>
          <span class="spinner"></span>
          <span id="status-text" role="status" style="flex:1 1 auto;min-width:0">Решаю…</span>
          <button class="btn btn-danger status-stop" id="btn-stop-now" type="button">Стоп</button>
        </div>
        <div class="err" role="alert" id="err-box" hidden></div>
        <div class="body" id="panel-body">
          <div class="main-view" id="main-view">
            <div class="panel-intro"><p>Помощник в браузере</p><h2>Что разберём?</h2></div>
            <div class="controls-stack">
              <button class="btn btn-pri btn-left" id="btn-screen" type="button">
                <span class="btn-title">Разобрать это задание</span>
                <span class="btn-sub">Решение и объяснение рядом</span>
              <span class="button-arrow" aria-hidden="true">↗</span></button>

              <button class="btn btn-left" id="btn-scroll" type="button">
                <span class="btn-title" id="btn-scroll-title">Все задания</span>
                <span class="btn-sub" id="btn-scroll-sub">Собрать ответы в список</span>
              </button>

              <button class="btn btn-left" id="btn-autopilot" type="button"><span class="btn-title">Заполнить и пройти тест</span><span class="btn-sub">Автозаполнение · Esc — стоп</span></button>
              <div class="controls-row">
                <button class="btn" id="btn-area" type="button">
                  <span class="btn-title">Обвести мышью</span>
                  <span class="btn-sub">Схема или график</span>
                </button>
                <button class="btn" id="btn-text" type="button">
                  <span class="btn-title">Только текст</span>
                  <span class="btn-sub">Выделение или вопрос</span>
                </button>
              </div>
            </div>

            <div class="watch-row">
              <label class="watch-label">
                <input type="checkbox" id="watch-toggle" />
                <span class="watch-text">
                  <strong>Авто-разбор при смене задания</strong>
                  <span class="watch-sub">Откроешь новый номер — ответ появится сразу</span>
                </span>
              </label>
              <div class="watch-right">
                <span class="quota" id="quota-lbl"></span>
                <button class="btn-mini-pause" id="btn-watch-pause" type="button" title="Остановить авто-агента на 5 минут">⏸ 5 мин</button>
              </div>
            </div>

            <div class="pause-banner" id="pause-banner" hidden>
              <span id="pause-banner-text">⏸ Агент на паузе (05:00)</span>
              <div class="pause-banner-acts">
                <button class="btn btn-pri" id="btn-pause-resume" type="button" style="padding:4px 8px">▶ Возобновить</button>
                <button class="btn" id="btn-pause-plus" type="button" style="padding:4px 8px">+5 мин</button>
              </div>
            </div>

            <div class="task-bar" id="task-bar" hidden></div>

            <div class="perfect-banner" id="perfect-banner" hidden></div>

            <div class="sheet-bar" id="sheet-bar" hidden>
              <div class="sheet-bar-title">
                <span>🌐 Страница со всеми ответами</span>
                <span id="sheet-bar-count" style="color:var(--muted);font-weight:600"></span>
              </div>
              <div class="sheet-bar-row">
                <button class="btn btn-pri" id="btn-sheet-open" type="button" style="padding:5px 9px">Открыть</button>
                <button class="btn" id="btn-sheet-copy" type="button" style="padding:5px 9px">Копировать ссылку</button>
                <button class="btn btn-danger" id="btn-sheet-del" type="button" style="padding:5px 9px">Удалить</button>
              </div>
            </div>

            <div class="card" id="result-card" hidden></div>

            <div class="session" id="session-box" hidden>
              <div class="session-head">
                <span id="session-title">Разобрано в тесте: 0</span>
                <div class="session-head-btns">
                  <button class="btn btn-ok" id="btn-verify-all" type="button" style="padding:4px 8px" hidden>✓ Все верны — в базу</button>
                  <button class="btn" id="btn-clear-session" type="button" style="padding:4px 8px">Очистить</button>
                  <button class="btn" id="btn-export-txt" type="button" style="padding:4px 8px">Скачать TXT</button>
                  <button class="btn btn-pri" id="btn-export-pdf" type="button" style="padding:4px 8px">Создать PDF</button>
                </div>
              </div>
              <div id="session-list" style="display:grid;gap:6px"></div>
            </div>

            <details class="history-box" id="history-box" hidden>
              <summary class="history-summary" id="history-summary">История других тестов</summary>
              <div style="margin-top:6px" id="history-bulk-row" hidden>
                <button class="btn" id="btn-hist-copy-all" type="button" style="width:100%;padding:5px 8px">📋 Копировать все ссылки (/s/…)</button>
              </div>
              <div class="history-list" id="history-list"></div>
            </details>
          </div>

          <div class="settings-view" id="settings-view" hidden>
            <div class="settings-head">
              <span class="settings-title">Настройки расширения</span>
              <button class="btn" id="btn-settings-back" type="button" style="padding:5px 10px">← Назад</button>
            </div>

            <button class="btn btn-pri" id="btn-ai-options" type="button">Ключи и модели · личный режим</button>
            <div class="mode-grid">
              <button class="mode-card" type="button" data-mode="normal">
                <strong>Обычный режим</strong>
                <span>Решает по нажатию кнопки, Alt+S или выделению</span>
              </button>
              <button class="mode-card" type="button" data-mode="auto">
                <strong>Авто-разбор</strong>
                <span>Сам решает при смене номера и сразу строит подсказки</span>
              </button>
            </div>

            <div class="note-box">
              Окно можно перетаскивать за шапку, сжимать кнопкой «−» и растягивать за левый/нижний край.
              Обычный разбор показывает подсказки. Автопрохождение запускается отдельно и вводит ответы. Финальная сдача отдельно включается в «Ключи и модели».
            </div>

            <div class="toggle-list">
              <label class="toggle-row">
                <input type="checkbox" id="set-auto-hints" />
                <span>Автоматически показывать подсказки на странице</span>
              </label>
              <label class="toggle-row">
                <input type="checkbox" id="set-auto-sheet" />
                <span>Автоматически собирать страницу ответов /s/… на сайте</span>
              </label>
              <label class="toggle-row">
                <input type="checkbox" id="set-auto-tg" />
                <span>Отправлять новые ответы и ссылку в Telegram</span>
              </label>
              <label class="toggle-row">
                <input type="checkbox" id="set-auto-verify" />
                <span>При 100% результате после сдачи сохранять ответы в базу</span>
              </label>
            </div>

            <div class="tg-card">
              <div style="font-size:13px;font-weight:700">Telegram-бот (управление и ответы)</div>
              <div class="tg-status" id="tg-status-text">Проверяю статус…</div>
              <div class="tg-actions" id="tg-actions-row">
                <button class="btn btn-pri" id="btn-tg-pair" type="button">Подключить Telegram-бот</button>
              </div>
            </div>

            <button class="btn" id="btn-reset-pos" type="button">Сбросить положение и размер окна</button>
          </div>
        </div>
      </aside>

      <div class="lightbox" id="img-lightbox" hidden>
        <button class="lightbox-close" id="lightbox-close" type="button" title="Закрыть">✕</button>
        <img id="lightbox-img" alt="Скриншот задания" />
      </div>

      <div class="crop-overlay" id="crop-overlay" hidden>
        <div class="crop-bar">
          <span>Выделите задание мышью · Esc для отмены</span>
          <button class="btn btn-danger" id="crop-cancel" type="button" style="padding:4px 10px">Отмена</button>
        </div>
        <div class="crop-box" id="crop-box" hidden></div>
      </div>
    </div>
  `;

  document.documentElement.appendChild(host);

  const $ = (sel) => shadow.querySelector(sel);
  const rootEl = $('#root');
  const pageHintsEl = $('#page-hints');
  const fabEl = $('#fab');
  const panelEl = $('#panel');
  const panelHead = $('#panel-head');
  const panelBody = $('#panel-body');
  const mainView = $('#main-view');
  const settingsView = $('#settings-view');
  const settingsBtn = $('#settings-btn');
  const pauseBtn = $('#pause-btn');
  const collapseBtn = $('#collapse-btn');
  const collapseCountEl = $('#collapse-count');
  const taskBar = $('#task-bar');
  const statusBox = $('#status-box');
  const statusText = $('#status-text');
  const stopNowBtn = $('#btn-stop-now');
  const watchPauseBtn = $('#btn-watch-pause');
  const pauseBanner = $('#pause-banner');
  const pauseBannerText = $('#pause-banner-text');
  const pauseResumeBtn = $('#btn-pause-resume');
  const pausePlusBtn = $('#btn-pause-plus');
  const errBox = $('#err-box');
  const perfectBanner = $('#perfect-banner');
  const sheetBar = $('#sheet-bar');
  const sheetBarCount = $('#sheet-bar-count');
  const resultCard = $('#result-card');
  const sessionBox = $('#session-box');
  const sessionList = $('#session-list');
  const verifyAllBtn = $('#btn-verify-all');
  const historyBox = $('#history-box');
  const historySummary = $('#history-summary');
  const historyBulkRow = $('#history-bulk-row');
  const histCopyAllBtn = $('#btn-hist-copy-all');
  const historyList = $('#history-list');
  const scrollBtn = $('#btn-scroll');
  const scrollTitle = $('#btn-scroll-title');
  const scrollSub = $('#btn-scroll-sub');
  const watchToggle = $('#watch-toggle');
  const quotaLbl = $('#quota-lbl');
  const tgStatusText = $('#tg-status-text');
  const tgActionsRow = $('#tg-actions-row');
  const setAutoHintsEl = $('#set-auto-hints');
  const setAutoSheetEl = $('#set-auto-sheet');
  const setAutoTgEl = $('#set-auto-tg');
  const setAutoVerifyEl = $('#set-auto-verify');
  const lightbox = $('#img-lightbox');
  const lightboxImg = $('#lightbox-img');

  function applyTheme() {
    rootEl.dataset.theme = state.dark ? 'dark' : 'light';
  }
  applyTheme();

  function clampPanelRect(rect) {
    const minW = 300;
    const maxW = Math.max(minW, Math.min(640, window.innerWidth - 16));
    const width = Math.max(minW, Math.min(maxW, Math.round(rect.width || 416)));
    const minH = 280;
    const maxH = Math.max(minH, window.innerHeight - 16);
    const height = Math.max(minH, Math.min(maxH, Math.round(rect.height || Math.min(760, maxH))));
    const maxLeft = Math.max(8, window.innerWidth - (state.collapsed ? 240 : width) - 8);
    const left = Math.max(8, Math.min(maxLeft, Math.round(rect.left ?? window.innerWidth - width - 14)));
    const maxTop = Math.max(8, window.innerHeight - (state.collapsed ? 54 : Math.min(height, 120)));
    const top = Math.max(8, Math.min(maxTop, Math.round(rect.top ?? 14)));
    return { left, top, width, height };
  }

  function applyPanelGeometry() {
    const defW = Math.min(416, Math.max(300, window.innerWidth - 24));
    const defH = Math.min(760, Math.max(280, window.innerHeight - 28));
    const base = state.panelRect || {
      left: window.innerWidth - defW - 14,
      top: 14,
      width: defW,
      height: defH,
    };
    const r = clampPanelRect(base);
    state.panelRect = r;
    panelEl.style.left = `${r.left}px`;
    panelEl.style.top = `${r.top}px`;
    panelEl.style.right = 'auto';
    panelEl.style.bottom = 'auto';
    if (state.collapsed) {
      panelEl.classList.add('is-collapsed');
      panelEl.style.width = '';
      panelEl.style.height = '';
      collapseBtn.textContent = '▢';
      collapseBtn.title = 'Развернуть окно';
    } else {
      panelEl.classList.remove('is-collapsed');
      panelEl.style.width = `${r.width}px`;
      panelEl.style.height = `${r.height}px`;
      collapseBtn.textContent = '−';
      collapseBtn.title = 'Сжать в компактную полосу';
    }
    updateCollapsedPill();
  }

  function updateCollapsedPill() {
    const count = state.sessionItems.length;
    collapseCountEl.textContent = `${count} отв.`;
    collapseCountEl.hidden = !state.collapsed || count === 0;
  }

  function saveUiPrefs() {
    const payload = {
      dark: state.dark,
      collapsed: state.collapsed,
      panelRect: state.panelRect,
      settings: state.settings,
    };
    try {
      localStorage.setItem(STORAGE_LOCAL_UI_KEY, JSON.stringify(payload));
    } catch {
      /* ignore */
    }
    bgCall({ type: 'STORAGE_SET_UI_PREFS', prefs: payload }).catch(() => {});
  }

  function syncSettingsUi() {
    shadow.querySelectorAll('.mode-card[data-mode]').forEach((btn) => {
      btn.classList.toggle('is-on', btn.dataset.mode === state.settings.mode);
    });
    watchToggle.checked = state.settings.mode === 'auto';
    setAutoHintsEl.checked = Boolean(state.settings.autoHints);
    setAutoSheetEl.checked = Boolean(state.settings.autoSheetSync);
    setAutoTgEl.checked = Boolean(state.settings.autoTgPush);
    setAutoVerifyEl.checked = Boolean(state.settings.autoVerifyOn100);
  }

  function applyMode(mode, { persist = true } = {}) {
    const clean = mode === 'auto' ? 'auto' : 'normal';
    state.settings.mode = clean;
    state.watchEnabled = clean === 'auto';
    if (state.watchEnabled) {
      startWatch();
    } else {
      stopWatch();
    }
    syncSettingsUi();
    if (persist) saveUiPrefs();
    if (typeof reportStatusToBg === 'function') reportStatusToBg();
  }

  function setView(view) {
    state.view = view === 'settings' ? 'settings' : 'main';
    mainView.hidden = state.view !== 'main';
    settingsView.hidden = state.view !== 'settings';
    settingsBtn.classList.toggle('is-active', state.view === 'settings');
    if (state.view === 'settings') {
      syncSettingsUi();
      tgRefreshState();
    }
  }

  function applyLoadedPrefs(prefs) {
    if (!prefs || typeof prefs !== 'object') return;
    if (typeof prefs.dark === 'boolean') {
      state.dark = prefs.dark;
      applyTheme();
    }
    if (typeof prefs.collapsed === 'boolean') {
      state.collapsed = prefs.collapsed;
    }
    if (prefs.panelRect && typeof prefs.panelRect === 'object') {
      state.panelRect = prefs.panelRect;
    }
    if (prefs.settings && typeof prefs.settings === 'object') {
      state.settings = { ...DEFAULT_SETTINGS, ...prefs.settings };
    }
    applyMode(state.settings.mode, { persist: false });
    applyPanelGeometry();
  }

  try {
    const rawUi = localStorage.getItem(STORAGE_LOCAL_UI_KEY);
    if (rawUi) applyLoadedPrefs(JSON.parse(rawUi));
  } catch {
    /* ignore */
  }
  bgCall({ type: 'STORAGE_GET_UI_PREFS' })
    .then((res) => {
      if (res?.prefs) applyLoadedPrefs(res.prefs);
    })
    .catch(() => {});

  // Перетаскивание панели за шапку
  panelHead.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    e.preventDefault();
    const rect = panelEl.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const origLeft = rect.left;
    const origTop = rect.top;

    const onMove = (ev) => {
      const next = clampPanelRect({
        ...(state.panelRect || { width: rect.width, height: rect.height }),
        left: origLeft + (ev.clientX - startX),
        top: origTop + (ev.clientY - startY),
      });
      state.panelRect = next;
      panelEl.style.left = `${next.left}px`;
      panelEl.style.top = `${next.top}px`;
      scheduleHintReposition();
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      saveUiPrefs();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });

  // Изменение размера панели (левый/правый/нижний край и углы)
  panelEl.addEventListener('pointerdown', (e) => {
    const handle = e.target.closest('[data-rz]');
    if (!handle || e.button !== 0 || state.collapsed) return;
    e.preventDefault();
    const edge = handle.dataset.rz;
    const rect = panelEl.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;

    const onMove = (ev) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      let left = rect.left;
      let width = rect.width;
      let height = rect.height;

      if (edge === 'l' || edge === 'bl') {
        const rightEdge = rect.left + rect.width;
        const maxW = Math.min(640, rightEdge - 8);
        width = Math.max(300, Math.min(maxW, rect.width - dx));
        left = rightEdge - width;
      } else if (edge === 'r' || edge === 'br') {
        width = Math.max(300, Math.min(640, window.innerWidth - rect.left - 8, rect.width + dx));
      }

      if (edge === 'b' || edge === 'bl' || edge === 'br') {
        height = Math.max(280, Math.min(window.innerHeight - rect.top - 8, rect.height + dy));
      }

      const next = clampPanelRect({ left, top: rect.top, width, height });
      state.panelRect = next;
      panelEl.style.left = `${next.left}px`;
      panelEl.style.top = `${next.top}px`;
      panelEl.style.width = `${next.width}px`;
      panelEl.style.height = `${next.height}px`;
      scheduleHintReposition();
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      saveUiPrefs();
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  });

  function openLightbox(src) {
    if (!src) return;
    lightboxImg.src = src;
    lightbox.hidden = false;
  }

  function closeLightbox() {
    lightbox.hidden = true;
    lightboxImg.removeAttribute('src');
  }

  $('#lightbox-close').addEventListener('click', closeLightbox);
  lightbox.addEventListener('click', (e) => {
    if (e.target === lightbox) closeLightbox();
  });

  function refreshWalkButton() {
    if (state.scrollRunning) {
      scrollTitle.textContent = 'Остановить разбор';
      scrollSub.textContent = 'Прервёт автоматический проход по заданиям';
      scrollBtn.classList.add('btn-danger');
      return;
    }
    scrollBtn.classList.remove('btn-danger');
    const { tabs } = findTaskTabs();
    const solvedSet = new Set(state.sessionItems.filter((it) => it.taskNum != null).map((it) => it.taskNum));
    const remaining = tabs.filter((t) => !solvedSet.has(t.num)).length;
    if (tabs.length >= 2) {
      scrollTitle.textContent =
        remaining > 0 && remaining < tabs.length
          ? `Дорешать оставшиеся (${remaining} из ${tabs.length})`
          : `Все задания (${tabs.length} шт.)`;
    } else {
      scrollTitle.textContent = 'Все задания';
    }
    scrollSub.textContent = 'Собрать ответы в список';
    renderTaskBar();
  }

  function openPanel() {
    state.open = true;
    panelEl.hidden = false;
    fabEl.hidden = true;
    applyPanelGeometry();
    refreshWalkButton();
    loadQuota();
    loadTestSession(() => {
      const tabsInfo = findTaskTabs();
      const activeNum = detectActiveTaskNumber(null, tabsInfo);
      if (activeNum != null) state.lastActiveTabNum = activeNum;
      if (!state.currentAnswer && activeNum != null) {
        const saved = state.sessionItems.find((it) => it.taskNum === activeNum);
        if (saved) {
          state.lastScan = scanCurrentDomLight();
          renderResult(saved.payload, saved);
        }
      }
    });
    tgRefreshState();
  }

  function closePanel() {
    state.open = false;
    panelEl.hidden = true;
    fabEl.hidden = false;
    clearPageHints();
    closeLightbox();
  }

  function isAgentPaused() {
    return state.pausedUntil > Date.now();
  }

  function formatCountdown(ms) {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  function renderPauseUi() {
    const paused = isAgentPaused();
    const rem = Math.max(0, state.pausedUntil - Date.now());
    const txt = formatCountdown(rem);
    if (pauseBtn) {
      pauseBtn.textContent = paused ? '▶' : '⏸';
      pauseBtn.classList.toggle('is-paused', paused);
      pauseBtn.title = paused
        ? `Агент на паузе (${txt}) — нажмите для продолжения`
        : 'Остановить агента ненадолго (пауза 5 мин)';
    }
    if (watchPauseBtn) {
      watchPauseBtn.textContent = paused ? `▶ ${txt}` : '⏸ 5 мин';
      watchPauseBtn.classList.toggle('is-paused', paused);
      watchPauseBtn.title = paused ? 'Возобновить работу агента' : 'Остановить авто-агента на 5 минут';
    }
    if (pauseBanner && pauseBannerText) {
      pauseBanner.hidden = !paused;
      if (paused) {
        pauseBannerText.textContent = `⏸ Агент на паузе (${txt})`;
      }
    }
  }

  function pauseAgent(minutes = 5, errMsg = '') {
    state.stopFlag = true;
    state.solveGen += 1;
    clearTimeout(state.watchTimer);
    state.pausedUntil = Date.now() + Math.min(30, Math.max(1, minutes)) * 60 * 1000;
    clearInterval(state.pauseTimer);
    state.pauseTimer = setInterval(() => {
      if (!isAgentPaused()) {
        resumeAgent();
      } else {
        renderPauseUi();
      }
    }, 1000);
    if (state.busy || state.scrollRunning) {
      state.scrollRunning = false;
      setLoading(false);
      refreshWalkButton();
    }
    if (errMsg) showError(errMsg);
    renderPauseUi();
    if (typeof reportStatusToBg === 'function') reportStatusToBg();
  }

  function resumeAgent() {
    state.pausedUntil = 0;
    state.stopFlag = false;
    clearInterval(state.pauseTimer);
    state.pauseTimer = null;
    renderPauseUi();
    if (errBox && !errBox.hidden && /на паузе|остановлен/i.test(errBox.textContent || '')) {
      showError('');
    }
    if (typeof reportStatusToBg === 'function') reportStatusToBg();
  }

  function showError(msg) {
    errBox.textContent = msg || '';
    errBox.hidden = !msg;
  }

  function setLoading(loading, label = 'Решаю…') {
    state.busy = loading;
    statusBox.classList.remove('idle');
    stopNowBtn.hidden = false;
    statusText.textContent = label;
    statusBox.hidden = !loading;
    ['#btn-screen', '#btn-area', '#btn-text'].forEach((s) => {
      const btn = $(s);
      if (btn) btn.disabled = loading || autopilot.running;
    });
    if (!state.scrollRunning) {
      scrollBtn.disabled = loading;
    }
  }

  function updateQuotaLabel() {
    if (state.remainingLimit != null && state.dailyLimit != null) {
      quotaLbl.textContent = `${state.remainingLimit}/${state.dailyLimit}`;
    } else {
      quotaLbl.textContent = "Свой ключ";
    }
  }

  async function loadQuota() {
    try {
      const res = await bgCall({ type: 'API_META' });
      state.remainingLimit = res.data.remaining_limit;
      state.dailyLimit = res.data.daily_limit;
      updateQuotaLabel();
    } catch {
      /* не критично */
    }
  }

  // --- Переключатель номеров вверху панели -------------------------------

  function renderTaskBar() {
    const tabsInfo = findTaskTabs();
    const solvedMap = new Map();
    for (const item of state.sessionItems) {
      if (item.taskNum != null) solvedMap.set(item.taskNum, item);
    }

    const numsSet = new Set();
    for (const t of tabsInfo.tabs) numsSet.add(t.num);
    for (const n of solvedMap.keys()) numsSet.add(n);

    const nums = Array.from(numsSet).sort((a, b) => a - b);
    if (nums.length === 0) {
      taskBar.hidden = true;
      taskBar.innerHTML = '';
      return;
    }

    const displayedNum = state.currentMeta?.taskNum ?? detectActiveTaskNumber(null, tabsInfo);
    taskBar.hidden = false;
    taskBar.innerHTML = nums
      .map((num) => {
        const answer = solvedMap.get(num)?.payload?.answer;
        const filled = answer && state.autoProof.get(answer.id) === globalThis.CdzAutopilot.signature(answer);
        const status = filled ? 'Заполнено' : answer ? 'Есть разбор' : 'Без разбора';
        const current = displayedNum === num;
        return `<button type="button" title="${status}" aria-label="Задание ${num}. ${status}" class="task-pill${answer ? ' is-solved' : ''}${current ? ' is-current' : ''}" data-task-num="${num}">№${num}${filled ? ' ✓' : answer ? ' •' : ''}</button>`;
      })
      .join('');
  }

  // --- Визуальные подсказки поверх страницы (только чтение) ---------------

  function clearPageHints() {
    state.hintsVisible = false;
    state.activeHints = [];
    pageHintsEl.innerHTML = '';
    const toggleBtn = resultCard.querySelector('[data-act="toggle-hints"]');
    if (toggleBtn) toggleBtn.textContent = 'Показать на странице';
  }

  function findBestCardEl(targetText, cardEls = [], usedSet = new Set()) {
    const normTarget = normText(targetText);
    if (!normTarget || !Array.isArray(cardEls) || cardEls.length === 0) return null;

    let match = cardEls.find((c) => !usedSet.has(c.el) && normText(c.text) === normTarget);
    if (match) return match.el;

    if (normTarget.length >= 4) {
      match = cardEls.find((c) => {
        if (usedSet.has(c.el)) return false;
        const ct = normText(c.text);
        return ct.length >= 4 && (ct.includes(normTarget) || normTarget.includes(ct));
      });
      if (match) return match.el;
    }

    let best = null;
    let bestSim = 0.54;
    for (const c of cardEls) {
      if (usedSet.has(c.el)) continue;
      const sim = textSimilarity(normTarget, normText(c.text));
      if (sim > bestSim) {
        bestSim = sim;
        best = c.el;
      }
    }
    return best;
  }

  function buildHintTargets(answer, meta, scan) {
    if (!answer || !scan) return [];
    const targets = [];
    const cardThumbs = meta?.cardThumbs || [];
    const dropdownCount = meta?.dropdownCount || (scan.dropdownEls ? scan.dropdownEls.length : 0);

    // 1. Соответствие / группы
    const matching = parseMatchingAnswer(answer.answer, cardThumbs);
    if (matching && (scan.cardEls?.length || 0) > 0) {
      const used = new Set();
      if (matching.mode === 'groups') {
        matching.groups.forEach((grp, gIdx) => {
          const grpEl = findBestCardEl(grp.name, scan.cardEls, used);
          const shortGrp = grp.name.length > 26 ? `${grp.name.slice(0, 25)}…` : grp.name;
          if (grpEl) {
            used.add(grpEl);
            targets.push({ el: grpEl, label: `Группа ${gIdx + 1}: ${shortGrp}`, color: grp.color });
          }
          for (const itemText of grp.items) {
            const itemEl = findBestCardEl(itemText, scan.cardEls, used);
            if (itemEl) {
              used.add(itemEl);
              targets.push({ el: itemEl, label: `→ ${shortGrp}`, color: grp.color });
            }
          }
        });
      } else {
        matching.pairs.forEach((p, idx) => {
          const leftEl = findBestCardEl(p.left, scan.cardEls, used);
          const shortR = p.right.length > 26 ? `${p.right.slice(0, 25)}…` : p.right;
          if (leftEl) {
            used.add(leftEl);
            targets.push({ el: leftEl, label: `${idx + 1}) → ${shortR}`, color: p.color });
          }
        });
      }
      if (targets.length > 0) return targets;
    }

    // 2. Последовательность / порядок
    const sequence = parseSequenceAnswer(answer.answer, answer.question);
    if (sequence && (scan.cardEls?.length || 0) > 0) {
      const used = new Set();
      sequence.forEach((stepText, idx) => {
        const cardEl = findBestCardEl(stepText, scan.cardEls, used);
        if (cardEl) {
          used.add(cardEl);
          targets.push({ el: cardEl, label: `Шаг ${idx + 1}`, color: '#1D4ED8' });
        }
      });
      if (targets.length > 0) return targets;
    }

    // 3. Выпадающие списки и поля ввода
    const dropdownEls = scan.dropdownEls || [];
    const inputEls = scan.inputEls || [];
    const blankPairs = parseBlankPairs(
      answer.answer,
      dropdownCount,
      meta?.inputCount || inputEls.length,
    );
    if ((dropdownEls.length > 0 || inputEls.length > 0) && blankPairs.length > 0) {
      for (const pair of blankPairs) {
        if (pair.kind === 'input' && inputEls.length > 0) {
          const fld = inputEls.find((f) => f.index === pair.num) || inputEls[pair.num - 1];
          if (fld?.el) {
            targets.push({ el: fld.el, label: `Поле ${pair.num}: ${pair.value}`, color: '#1D4ED8' });
          }
        } else if (dropdownEls.length > 0) {
          const dd = dropdownEls.find((d) => d.index === pair.num) || dropdownEls[pair.num - 1];
          if (dd?.el) {
            targets.push({ el: dd.el, label: `№${pair.num}: ${pair.value}`, color: '#047857' });
          }
        }
      }
      if (targets.length > 0) return targets;
    }

    // 4. Одиночный / множественный выбор
    const options = Array.isArray(answer.options) ? answer.options : [];
    const choiceEls = scan.choiceEls || [];
    if (options.length > 0 && choiceEls.length > 0 && !matching && !sequence && blankPairs.length === 0) {
      const indexes =
        Array.isArray(answer.answer_indexes) && answer.answer_indexes.length > 0
          ? answer.answer_indexes
          : answer.answer_index >= 0
            ? [answer.answer_index]
            : [];

      const usedChoiceEls = new Set();
      for (const idx of indexes) {
        const optText = options[idx] || '';
        const normOpt = normText(optText);
        let match = null;
        if (normOpt.length >= 2) {
          match = choiceEls.find((c) => !usedChoiceEls.has(c.el) && normText(c.text) === normOpt);
          if (!match && normOpt.length >= 4) {
            match = choiceEls.find(
              (c) =>
                !usedChoiceEls.has(c.el) &&
                normText(c.text).length >= 4 &&
                (normText(c.text).includes(normOpt) || normOpt.includes(normText(c.text))),
            );
          }
        }
        if (!match && options.length === choiceEls.length && choiceEls[idx] && !usedChoiceEls.has(choiceEls[idx].el)) {
          match = choiceEls[idx];
        }
        if (match?.el) {
          usedChoiceEls.add(match.el);
          targets.push({ el: match.el, label: 'Вариант ИИ', color: '#047857' });
        }
      }
    }

    return targets;
  }

  function hexToTint(hex, alpha = 0.12) {
    const m = String(hex || '').match(/^#?([0-9a-f]{6})$/i);
    if (!m) return `rgba(16, 185, 129, ${alpha})`;
    const num = parseInt(m[1], 16);
    const r = (num >> 16) & 255;
    const g = (num >> 8) & 255;
    const b = num & 255;
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function renderPageHints() {
    pageHintsEl.innerHTML = '';
    if (!state.hintsVisible || state.activeHints.length === 0) return;

    const panelRect = !panelEl.hidden ? panelEl.getBoundingClientRect() : null;
    for (const item of state.activeHints) {
      if (!item.el || !document.contains(item.el)) continue;
      const r = item.el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.top > window.innerHeight) continue;

      const color = item.color || '#047857';
      const box = document.createElement('div');
      box.className = 'hint-box';
      box.style.left = `${Math.max(0, r.left - 4)}px`;
      box.style.top = `${Math.max(0, r.top - 4)}px`;
      box.style.width = `${r.width + 8}px`;
      box.style.height = `${r.height + 8}px`;
      box.style.borderColor = color;
      box.style.backgroundColor = hexToTint(color, 0.11);

      const tag = document.createElement('span');
      tag.className = 'hint-tag';
      tag.textContent = formatMathPlainText(item.label);
      tag.style.backgroundColor = color;
      let tagLeft = Math.max(8, r.left);
      if (panelRect && tagLeft + 220 > panelRect.left) {
        tagLeft = Math.max(8, panelRect.left - 220);
      }
      const tagTop = r.top > 30 ? r.top - 25 : Math.min(window.innerHeight - 28, r.bottom + 5);
      tag.style.left = `${tagLeft}px`;
      tag.style.top = `${tagTop}px`;

      pageHintsEl.appendChild(box);
      pageHintsEl.appendChild(tag);
    }
  }

  let hintRaf = 0;
  function scheduleHintReposition() {
    if (!state.hintsVisible || hintRaf) return;
    hintRaf = requestAnimationFrame(() => {
      hintRaf = 0;
      renderPageHints();
    });
  }
  window.addEventListener('scroll', scheduleHintReposition, true);
  window.addEventListener('resize', scheduleHintReposition);

  // --- Память и список всех решённых заданий ------------------------------

  function rememberSession(payload, meta = {}) {
    const ans = payload?.answer;
    if (!ans || isUselessAnswer(ans)) return meta;

    const tabsInfo = findTaskTabs();
    const taskNum = meta.taskNum !== undefined ? meta.taskNum : detectActiveTaskNumber(null, tabsInfo);
    const normQ = normText(ans.question);

    let existingIdx = -1;
    if (taskNum != null) {
      existingIdx = state.sessionItems.findIndex((item) => item.taskNum === taskNum);
    } else {
      existingIdx = state.sessionItems.findIndex(
        (item) => item.taskNum == null && (item.payload.answer.id === ans.id || (normQ && normText(item.payload.answer.question) === normQ)),
      );
    }

    const prev = existingIdx >= 0 ? state.sessionItems[existingIdx] : null;
    const entry = {
      taskNum: taskNum ?? null,
      taskFp: meta.taskFp || prev?.taskFp || normQ.slice(0, 300),
      previewImg: meta.previewImg || ans.task_image || prev?.previewImg || null,
      cardThumbs: (meta.cardThumbs && meta.cardThumbs.length > 0 ? meta.cardThumbs : prev?.cardThumbs) || [],
      dropdownCount: meta.dropdownCount ?? prev?.dropdownCount ?? 0,
      inputCount: meta.inputCount ?? prev?.inputCount ?? 0,
      autoVerified: Boolean(meta.autoVerified ?? prev?.autoVerified),
      payload,
      updatedAt: Date.now(),
    };

    if (existingIdx >= 0) {
      state.sessionItems[existingIdx] = entry;
    } else {
      state.sessionItems.unshift(entry);
      if (state.sessionItems.length > 100) state.sessionItems.pop();
    }

    sortSessionItems();
    saveTestSession();
    renderSessionList();
    renderTaskBar();
    updateCollapsedPill();
    if (typeof reportStatusToBg === 'function') reportStatusToBg();
    return entry;
  }

  function getUncachedSessionItems() {
    return state.sessionItems.filter(
      (it) => it?.payload?.answer?.id && !it.payload.cached && !it.payload.answer.cached && !it.autoVerified,
    );
  }

  function renderSessionList() {
    sessionBox.hidden = state.sessionItems.length === 0;
    $('#session-title').textContent = `Разобрано в тесте: ${state.sessionItems.length}`;
    verifyAllBtn.hidden = getUncachedSessionItems().length === 0;
    const displayedNum = state.currentMeta?.taskNum;
    const displayedId = state.currentAnswer?.id;
    sessionList.innerHTML = state.sessionItems
      .map((item, idx) => {
        const a = item.payload.answer;
        const isAct =
          (displayedNum != null && item.taskNum === displayedNum) ||
          (displayedNum == null && displayedId != null && a.id === displayedId);
        const verifiedMark = item.autoVerified || a.cached ? '<span style="font-size:11px;color:var(--verified)">✓ в базе</span>' : '';
        return `
        <button class="session-item${isAct ? ' is-active' : ''}" type="button" data-sess-idx="${idx}">
          <div class="session-top">
            <span class="session-num">${item.taskNum != null ? `Задание №${item.taskNum}` : `Задание ${idx + 1}`}</span>
            <span style="display:inline-flex;gap:6px;align-items:center">
              ${item.previewImg ? '<span style="font-size:11px;color:var(--muted)">📷</span>' : ''}
              ${verifiedMark}
            </span>
          </div>
          <span class="session-q">${esc(cleanQuestionForDisplay(a.question))}</span>
          <span class="session-a">${esc(a.answer)}</span>
        </button>`;
      })
      .join('');
    updateCollapsedPill();
  }

  function renderPerfectBanner(count = 0) {
    if (!state.perfectVerified && !count) {
      perfectBanner.hidden = true;
      return;
    }
    perfectBanner.textContent =
      count > 0
        ? `🎉 100% верно — сохранено в базу: ${count} зад.`
        : '🎉 Работа решена на 100% — все ответы сохранены в базу';
    perfectBanner.hidden = false;
  }

  function renderSheetBar() {
    if (!state.sheet?.url || state.sessionItems.length === 0) {
      sheetBar.hidden = true;
      return;
    }
    sheetBarCount.textContent = `${state.sessionItems.length} зад.`;
    sheetBar.hidden = false;
  }

  function renderHistoryBox() {
    const curKey = getTestStorageKey();
    const others = (state.allTestsSummary || []).filter((t) => t && t.count > 0);
    if (others.length === 0) {
      historyBox.hidden = true;
      return;
    }
    historySummary.textContent = `История тестов (${others.length})`;
    if (historyBulkRow) {
      historyBulkRow.hidden = !others.some((t) => Boolean(t.sheetUrl));
    }
    historyList.innerHTML = others
      .map((t) => {
        const isCurrent = t.testKey === curKey;
        const dt = t.updatedAt
          ? new Date(t.updatedAt).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
          : '';
        return `
        <div class="history-item">
          <div class="history-item-meta">
            <span class="history-item-title">${isCurrent ? '📍 ' : ''}${esc(t.title || 'Тест МЭШ')}</span>
            <span class="history-item-sub">${t.count} зад.${dt ? ` · ${dt}` : ''}${t.perfectVerified ? ' · 100% ✓' : ''}</span>
          </div>
          <div class="history-item-acts">
            ${t.sheetUrl ? `<button class="btn" type="button" data-hist-url="${esc(t.sheetUrl)}" style="padding:4px 7px">🌐</button>` : ''}
            <button class="btn" type="button" data-hist-del="${esc(t.testKey)}" style="padding:4px 7px">✕</button>
          </div>
        </div>`;
      })
      .join('');
    historyBox.hidden = false;
  }

  async function syncSheet({ silent = false } = {}) {
    if (state.sessionItems.length === 0) return null;
    if (state.sheetSyncPromise) return state.sheetSyncPromise;

    state.sheetSyncPromise = (async () => {
      try {
        const testKey = getTestStorageKey();
        const items = state.sessionItems.map((entry) => {
          const a = entry.payload.answer;
          return {
            task_num: entry.taskNum ?? null,
            subject: a.subject || '',
            question: cleanQuestionForDisplay(a.question || ''),
            options: Array.isArray(a.options) ? a.options : [],
            answer: a.answer || '',
            answer_indexes: Array.isArray(a.answer_indexes) ? a.answer_indexes : [],
            explanation: a.explanation || '',
            cached: Boolean(entry.payload.cached || a.cached || entry.autoVerified),
            task_image: entry.previewImg || a.task_image || '',
          };
        });
        let totalImgChars = items.reduce((s, x) => s + (x.task_image?.length || 0), 0);
        for (let i = items.length - 1; i >= 0 && totalImgChars > 4200000; i--) {
          if (items[i].task_image) {
            totalImgChars -= items[i].task_image.length;
            items[i].task_image = '';
          }
        }
        const res = await bgCall({
          type: 'API_SHEET_SYNC',
          testKey,
          payload: {
            code: state.sheet?.code || null,
            title: getTestTitle(),
            source_label: location.hostname.replace(/^www\./, ''),
            items,
          },
        });
        if (res?.code && res?.url) {
          state.sheet = { code: res.code, url: res.url, txtUrl: res.txt_url };
          saveTestSession();
          renderSheetBar();
        }
        return state.sheet;
      } catch (err) {
        if (!silent) showError(err?.message || 'Не удалось сохранить страницу ответов.');
        return null;
      } finally {
        state.sheetSyncPromise = null;
      }
    })();

    return state.sheetSyncPromise;
  }

  function showAutoHints(payload, storedMeta) {
    if (state.settings.autoHints) {
      state.lastScan = state.lastScan || scanCurrentDomLight();
      state.activeHints = buildHintTargets(payload.answer, storedMeta, state.lastScan);
      if (state.activeHints.length > 0) {
        state.hintsVisible = true;
        renderPageHints();
        const hintBtn = resultCard.querySelector('[data-act="toggle-hints"]');
        if (hintBtn) hintBtn.textContent = 'Скрыть подсказки на странице';
      }
    }

  }

  async function afterTaskSolved(payload, storedMeta) {
    if (!payload?.answer) return;
    showAutoHints(payload, storedMeta);
    let sheetInfo = state.sheet;
    if (state.settings.autoSheetSync) {
      sheetInfo = await syncSheet({ silent: true });
    }

    if (state.settings.autoTgPush && state.tg.paired) {
      const a = payload.answer;
      bgCall({
        type: 'TG_PUSH',
        payload: {
          kind: 'answer',
          task_num: storedMeta?.taskNum ?? null,
          subject: a.subject || '',
          question: a.question || '',
          answer: a.answer || '',
          explanation: a.explanation || '',
          sheet_code: sheetInfo?.code || state.sheet?.code || '',
          total_tasks: findTaskTabs().tabs.length,
          busy: state.scrollRunning,
        },
      }).catch(() => {});
    }
    if (typeof reportStatusToBg === 'function') reportStatusToBg();
  }

  async function verifyAllSessionItems({ manual = false } = {}) {
    const uncached = getUncachedSessionItems();
    if (uncached.length === 0) return 0;

    const seenIds = new Set();
    let verifiedCount = 0;
    for (const item of uncached) {
      const id = item.payload?.answer?.id;
      if (!id || seenIds.has(id)) continue;
      try {
        await bgCall({
          type: 'API_FEEDBACK',
          id,
          helpful: true,
          action_token: item.payload?.answer?.action_token || '',
        });
        seenIds.add(id);
        verifiedCount += 1;
      } catch (err) {
        if (manual) showError(err?.message || 'Ошибка при сохранении в базу.');
        break;
      }
    }

    if (verifiedCount > 0) {
      state.perfectVerified = verifiedCount === new Set(uncached.map((item) => item.payload?.answer?.id)).size;
      for (const item of state.sessionItems) {
        if (seenIds.has(item.payload?.answer?.id)) {
          item.autoVerified = true;
          item.payload.cached = true;
          item.payload.answer.cached = true;
          item.payload.answer.status = 'verified';
        }
      }
      if (state.currentAnswer && seenIds.has(state.currentAnswer.id)) {
        state.currentAnswer.cached = true;
        state.currentAnswer.status = 'verified';
        renderResult({ cached: true, elapsed_ms: 0, answer: state.currentAnswer }, state.currentMeta);
      }
      saveTestSession();
      renderSessionList();
      renderPerfectBanner(verifiedCount);
      if (state.settings.autoSheetSync) {
        await syncSheet({ silent: true });
      }
      if (state.tg.paired) {
        bgCall({
          type: 'TG_PUSH',
          payload: {
            kind: 'notice',
            question: 'Работа проверена на 100%!',
            answer: `Подтверждено и сохранено в базу: ${verifiedCount} ответов.`,
            sheet_code: state.sheet?.code || '',
            total_tasks: findTaskTabs().tabs.length,
            busy: false,
          },
        }).catch(() => {});
      }
    }
    return verifiedCount;
  }

  function collectExternalPageText() {
    if (!document.body) return '';
    const chunks = [];
    for (const child of document.body.children) {
      if (child.id === 'cdz-helper-root') continue;
      const t = child.innerText;
      if (t) chunks.push(t);
    }
    return normSpace(chunks.join(' '));
  }

  function hasActiveSubmitButtonsOnPage() {
    const btns = document.querySelectorAll('button, a, [role="button"]');
    for (const el of btns) {
      if (el.closest('#cdz-helper-root') || !isVisible(el) || el.disabled) continue;
      const txt = normSpace(el.innerText || '');
      if (/^(завершить(\s+досрочно)?|ответить|сдать(\s+работу)?)$/i.test(txt)) {
        return true;
      }
    }
    return false;
  }

  async function saveOfficialTaskOutcomes() {
    if (state.outcomesInFlight || !state.autoProof.size) return;
    state.outcomesInFlight = true;
    let saved = 0;
    try {
      const outcomes = globalThis.CdzAutopilot.officialOutcomes(document);
      for (const item of state.sessionItems) {
        const answer = item.payload?.answer;
        const helpful = outcomes.get(item.taskNum);
        if (!answer || typeof helpful !== 'boolean' || state.processedOutcomes.has(answer.id)) continue;
        if (state.autoProof.get(answer.id) !== globalThis.CdzAutopilot.signature(answer)) continue;
        await bgCall({ type: 'API_FEEDBACK', id: answer.id, helpful, action_token: answer.action_token || '' });
        state.processedOutcomes.add(answer.id);
        answer.status = helpful ? 'verified' : 'rejected'; answer.cached = helpful;
        item.payload.cached = helpful; item.autoVerified = helpful;
        if (helpful) saved++;
      }
      if (saved || state.processedOutcomes.size) { saveTestSession(); renderSessionList(); }
      if (saved) { statusBox.hidden = false; statusText.textContent = `По результатам платформы сохранено верных ответов: ${saved}.`; }
    } catch (error) { showError(error.message); }
    finally { state.outcomesInFlight = false; }
  }

  function checkPostSubmitPerfectResult() {
    if (!state.settings.autoVerifyOn100 || state.perfectVerified || state.busy || state.scrollRunning) {
      return;
    }
    if (getUncachedSessionItems().length === 0) return;
    if (!state.autoProof.size || getUncachedSessionItems().some((item) => state.autoProof.get(item.payload.answer.id) !== globalThis.CdzAutopilot.signature(item.payload.answer))) return;
    if (hasActiveSubmitButtonsOnPage()) return;

    const txt = collectExternalPageText();
    if (txt.length < 30 || txt.length > 45000) return;

    const completedMarker =
      /(результат(ы)?(\s+теста|\s+выполнения|\s+работы)?|тест заверш[её]н|работа завершена|задание завершено|итог(и|овый\s+результат)|правильных ответов|верных ответов|набрано баллов|все ответы верны)/i;
    if (!completedMarker.test(txt)) return;
    saveOfficialTaskOutcomes();
    if (globalThis.CdzAutopilot.officialOutcomes(document).size > 0) return;

    if (
      /(неверн|ошиб|неправильн|не\s+засчитан)\w*\s*[:—–-]?\s*[1-9]/i.test(txt) ||
      /[1-9]\d*\s*(неверн|ошиб|неправильн)/i.test(txt)
    ) {
      return;
    }

    let isPerfect = /(?:^|\s)100\s*%/.test(txt);
    let partialScoreSeen = false;
    const ratioRe = /(\d{1,2})\s*(?:из|\/)\s*(\d{1,2})/g;
    let m;
    while ((m = ratioRe.exec(txt)) !== null) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      const around = txt.slice(Math.max(0, m.index - 55), Math.min(txt.length, m.index + 65));
      if (!/(верн|правильн|балл|результат|итог|задани|ответ)/i.test(around)) {
        continue;
      }
      if (a < b) {
        partialScoreSeen = true;
      } else if (a === b && a >= 1 && (a >= state.sessionItems.length || a >= 2)) {
        isPerfect = true;
      }
    }

    if (partialScoreSeen || !isPerfect) return;
    verifyAllSessionItems({ manual: false });
  }

  function schedulePostSubmitCheck() {
    clearTimeout(state.perfectCheckTimer);
    state.perfectCheckTimer = setTimeout(checkPostSubmitPerfectResult, 900);
  }

  function renderTgSettings() {
    if (!tgStatusText || !tgActionsRow) return;
    if (state.tg.paired) {
      const u = state.tg.tgUsername ? ` (@${esc(state.tg.tgUsername)})` : '';
      tgStatusText.innerHTML = `<span style="color:var(--verified);font-weight:700">🟢 Подключён${u}</span><br><span style="color:var(--muted)">Новые ответы уходят в чат; в боте работает пульт <code>/ext</code>.</span>`;
      tgActionsRow.innerHTML = `
        <button class="btn btn-pri" id="btn-tg-summary" type="button">Отправить сводку в Telegram</button>
        <button class="btn btn-danger" id="btn-tg-unlink" type="button">Отключить</button>`;
      return;
    }
    if (state.tg.pending) {
      tgStatusText.innerHTML = `<span style="font-weight:700">⏳ Ждём подтверждения в Telegram…</span><br><span style="color:var(--muted)">Нажмите «Start / Запустить» в открывшемся чате бота.</span>`;
      tgActionsRow.innerHTML = `
        <button class="btn btn-pri" id="btn-tg-reopen" type="button">Открыть бота снова</button>
        <button class="btn" id="btn-tg-check" type="button">Проверить</button>`;
      return;
    }
    tgStatusText.textContent =
      'Получайте ответы и ссылку на страницу прямо в Telegram и управляйте разбором со смартфона.';
    tgActionsRow.innerHTML = `<button class="btn btn-pri" id="btn-tg-pair" type="button">Подключить Telegram-бот</button>`;
  }

  function buildTgStatusPayload() {
    const tabsInfo = findTaskTabs();
    const activeTask = state.currentMeta?.taskNum ?? detectActiveTaskNumber(null, tabsInfo);
    return {
      page_title: getTestTitle(),
      mode: state.settings.mode,
      active_task: activeTask,
      total_tasks: tabsInfo.tabs.length,
      solved_count: state.sessionItems.length,
      busy: Boolean(state.busy || state.scrollRunning),
      sheet_code: state.sheet?.code || '',
      has_task: hasRealTaskOnPage(tabsInfo),
    };
  }

  function reportStatusToBg() {
    bgCall({ type: 'TG_REPORT_STATUS', payload: buildTgStatusPayload() })
      .then((res) => {
        if (res && res.paired === false && state.tg.paired) {
          state.tg.paired = false;
          state.tg.tgUsername = '';
          stopBgHeartbeat();
          renderTgSettings();
        }
      })
      .catch(() => {});
  }

  function stopBgHeartbeat() {
    clearTimeout(state.tg.pollTimer);
    state.tg.pollTimer = null;
  }

  function scheduleBgHeartbeat(delayMs = null) {
    stopBgHeartbeat();
    if (!state.tg.paired) return;
    const wait = delayMs ?? (document.hidden && !state.busy && !state.scrollRunning ? 10000 : 4500);
    state.tg.pollTimer = setTimeout(() => {
      if (!state.tg.paired) return;
      reportStatusToBg();
      scheduleBgHeartbeat();
    }, wait);
  }

  async function pushTgNotice(question, answer) {
    if (!state.tg.paired) return;
    await bgCall({
      type: 'TG_PUSH',
      payload: {
        kind: 'notice',
        question,
        answer,
        total_tasks: findTaskTabs().tabs.length,
        busy: Boolean(state.busy || state.scrollRunning),
        sheet_code: state.sheet?.code || '',
      },
    }).catch(() => {});
  }

  function tgRefreshState() {
    bgCall({ type: 'TG_GET_STATE' })
      .then((res) => {
        if (!res) return;
        state.tg.paired = Boolean(res.paired);
        state.tg.tgUsername = res.tgUsername || '';
        state.tg.pending = Boolean(res.pending);
        state.tg.deepLink = res.deepLink || '';
        renderTgSettings();
        if (state.tg.pending && !state.tg.paired) {
          tgStartClaimPolling();
        }
        if (state.tg.paired) {
          reportStatusToBg();
          scheduleBgHeartbeat(1200);
        } else {
          stopBgHeartbeat();
        }
      })
      .catch(() => {});
  }

  function tgStartClaimPolling() {
    clearInterval(state.tg.claimTimer);
    let checks = 0;
    state.tg.claimTimer = setInterval(async () => {
      checks += 1;
      if (checks > 50) {
        clearInterval(state.tg.claimTimer);
        state.tg.pending = false;
        renderTgSettings();
        return;
      }
      try {
        const res = await bgCall({ type: 'TG_PAIR_CLAIM' });
        if (res?.paired) {
          clearInterval(state.tg.claimTimer);
          state.tg.paired = true;
          state.tg.pending = false;
          state.tg.tgUsername = res.tgUsername || '';
          renderTgSettings();
          reportStatusToBg();
          scheduleBgHeartbeat(1000);
        } else if (res?.expired) {
          clearInterval(state.tg.claimTimer);
          state.tg.pending = false;
          renderTgSettings();
        }
      } catch {
        /* retry next tick */
      }
    }, 2500);
  }

  async function executeTgCommand(cmd) {
    if (!cmd || state.tg.seenCmdIds.has(cmd.id)) return;
    state.tg.seenCmdIds.add(cmd.id);
    if (state.tg.seenCmdIds.size > 200) {
      const first = state.tg.seenCmdIds.values().next().value;
      state.tg.seenCmdIds.delete(first);
    }

    const act = cmd.action;
    if (act === 'stop') {
      pauseAgent(5, 'Разбор остановлен (пауза 5 минут) командой из Telegram.');
      await pushTgNotice(
        '⏹ Агент остановлен на 5 минут',
        'Остановлено командой из Telegram. Чтобы продолжить раньше, нажмите ▶ Возобновить в панели.',
      );
      return;
    }

    if (act === 'solve_current' || act === 'walk_all' || act === 'solve_num') {
      if (isAgentPaused()) resumeAgent();
    }

    openPanel();
    if (state.collapsed) {
      state.collapsed = false;
      applyPanelGeometry();
    }

    if (act === 'solve_current') {
      if (!hasRealTaskOnPage()) {
        showError('На экране нет активного задания МЭШ.');
        await pushTgNotice(
          '⚠️ На открытой странице МЭШ нет активного задания',
          'Откройте конкретный вопрос теста (№1, №2...) и повторите команду.',
        );
        return;
      }
      const solved = await solveFullTask();
      reportStatusToBg();
      if (!solved) {
        await pushTgNotice(
          '⚠️ Не удалось разобрать текущее задание',
          errBox?.textContent?.trim() || 'Откройте задание полностью или обведите условие на экране.',
        );
      } else if (solved.answer && !state.settings.autoTgPush) {
        const a = solved.answer;
        await bgCall({
          type: 'TG_PUSH',
          payload: {
            kind: 'answer',
            task_num: state.currentMeta?.taskNum ?? null,
            subject: a.subject || '',
            question: a.question || '',
            answer: a.answer || '',
            explanation: a.explanation || '',
            sheet_code: state.sheet?.code || '',
            total_tasks: findTaskTabs().tabs.length,
            busy: false,
          },
        }).catch(() => {});
      }
    } else if (act === 'walk_all') {
      if (!hasRealTaskOnPage()) {
        showError('На экране карточка запуска теста, а не задания №1..N.');
        await pushTgNotice(
          '⚠️ Откройте задания теста в МЭШ',
          'Нажмите «Продолжить прохождение» или «Начать» на сайте МЭШ, затем повторите команду.',
        );
        return;
      }
      await pushTgNotice(
        '🚀 Начинаю разбор всех заданий',
        'Листаю тест на открытой вкладке и собираю ответы…',
      );
      await walkAllTasks();
      reportStatusToBg();
      if (state.sessionItems.length === 0) {
        await pushTgNotice(
          '⚠️ Задания не распознаны',
          errBox?.textContent?.trim() || 'Не удалось прочитать задания со страницы.',
        );
      } else if (!state.settings.autoTgPush) {
        const sh = state.sheet?.code ? state.sheet : await syncSheet({ silent: true });
        if (sh?.code) {
          await bgCall({
            type: 'TG_PUSH',
            payload: {
              kind: 'summary',
              sheet_code: sh.code,
              total_tasks: findTaskTabs().tabs.length,
              busy: false,
            },
          }).catch(() => {});
        }
      }
    } else if (act === 'solve_num' && cmd.task_num != null) {
      const n = Number(cmd.task_num);
      const saved = state.sessionItems.find((it) => it.taskNum === n);
      if (saved) {
        await openSessionEntry(saved, { syncPageTab: true });
        await bgCall({
          type: 'TG_PUSH',
          payload: {
            kind: 'answer',
            task_num: n,
            subject: saved.payload.answer.subject || '',
            question: saved.payload.answer.question || '',
            answer: saved.payload.answer.answer || '',
            explanation: saved.payload.answer.explanation || '',
            sheet_code: state.sheet?.code || '',
            total_tasks: findTaskTabs().tabs.length,
            busy: false,
          },
        }).catch(() => {});
      } else {
        const targetTab = findTaskTabs().tabs.find((t) => t.num === n);
        if (!targetTab) {
          await pushTgNotice(
            `⚠️ Задание №${n} не найдено на вкладке`,
            'Откройте нужный тест МЭШ в браузере и повторите.',
          );
          return;
        }
        await goToNextAndSolve(n, targetTab.el);
        const nowSaved = state.sessionItems.find((it) => it.taskNum === n);
        if (!nowSaved) {
          await pushTgNotice(
            `⚠️ Не удалось разобрать задание №${n}`,
            errBox?.textContent?.trim() || 'Откройте задание вручную и нажмите «Разобрать это задание».',
          );
        } else if (!state.settings.autoTgPush) {
          const a = nowSaved.payload.answer;
          await bgCall({
            type: 'TG_PUSH',
            payload: {
              kind: 'answer',
              task_num: n,
              subject: a.subject || '',
              question: a.question || '',
              answer: a.answer || '',
              explanation: a.explanation || '',
              sheet_code: state.sheet?.code || '',
              total_tasks: findTaskTabs().tabs.length,
              busy: false,
            },
          }).catch(() => {});
        }
      }
      reportStatusToBg();
    } else if (act === 'send_summary') {
      if (state.sessionItems.length === 0) {
        await pushTgNotice(
          '📋 Сводка пока пуста',
          'В этом тесте ещё нет разобранных заданий. Нажмите «🔍 Текущее» или «🚀 Все задания».',
        );
        return;
      }
      const sh = await syncSheet({ silent: true });
      if (sh?.code) {
        await bgCall({
          type: 'TG_PUSH',
          payload: {
            kind: 'summary',
            sheet_code: sh.code,
            total_tasks: findTaskTabs().tabs.length,
            busy: state.scrollRunning,
          },
        }).catch(() => {});
      } else {
        await pushTgNotice(
          '⚠️ Не удалось сформировать сводку',
          'Попробуйте открыть панель расширения и нажать на страницу ответов.',
        );
      }
      reportStatusToBg();
    }
  }

  function renderResult(payload, meta = null) {
    const ans = payload.answer;
    const effectiveMeta = meta || state.currentMeta || {
      taskNum: detectActiveTaskNumber(),
      previewImg: null,
      cardThumbs: [],
      dropdownCount: 0,
      inputCount: 0,
    };
    state.currentAnswer = ans;
    state.currentMeta = effectiveMeta;

    if (payload.remaining_limit != null) {
      state.remainingLimit = payload.remaining_limit;
      updateQuotaLabel();
    }

    const cardThumbs = effectiveMeta.cardThumbs || [];
    const dropdownCount = effectiveMeta.dropdownCount || 0;
    const inputCount = effectiveMeta.inputCount || 0;
    const matching = parseMatchingAnswer(ans.answer, cardThumbs);
    const sequence = !matching ? parseSequenceAnswer(ans.answer, ans.question) : null;
    const blanks = !matching && !sequence ? parseBlankPairs(ans.answer, dropdownCount, inputCount) : [];
    const isStructured = Boolean(matching || sequence || blanks.length > 0);

    const optsHtml =
      !isStructured && (ans.options || []).length > 0
        ? (ans.options || [])
            .map((opt, idx) => {
              const ok = isOptionCorrect(ans, idx);
              const thumb = matchThumbForText(opt, cardThumbs);
              return `<div class="opt${ok ? ' is-ok' : ''}">
                <span>${ok ? '✓' : '·'}</span>
                ${thumb ? `<img class="opt-thumb" src="${esc(thumb)}" alt="" />` : ''}
                <span>${formatMathHtml(opt)}</span>
              </div>`;
            })
            .join('')
        : '';

    const correctCount = Array.isArray(ans.answer_indexes) && ans.answer_indexes.length > 0
      ? ans.answer_indexes.length
      : ans.answer_index >= 0
        ? 1
        : 0;
    const choiceHeader =
      optsHtml && correctCount > 0
        ? `<div class="opts-lbl">Отметьте ${correctCount === 1 ? '1 вариант' : `${correctCount} варианта(ов)`}</div>`
        : '';

    let ansBodyHtml = '';
    if (matching) {
      if (matching.mode === 'groups') {
        ansBodyHtml = `<div class="group-cards">${matching.groups
          .map(
            (g, gIdx) => `
          <div class="group-card" style="--grp-color:${g.color}">
            <div class="group-head">
              ${
                g.imgSrc
                  ? `<img class="group-thumb" src="${esc(g.imgSrc)}" data-zoom-src="${esc(g.imgSrc)}" alt="" title="Увеличить" />`
                  : ''
              }
              <span>Группа ${gIdx + 1}: ${formatMathHtml(g.name)}</span>
            </div>
            <ul class="group-ul">${g.items.map((it) => `<li>${formatMathHtml(it)}</li>`).join('')}</ul>
          </div>`,
          )
          .join('')}</div>`;
      } else {
        ansBodyHtml = `<div class="pair-list">${matching.pairs
          .map(
            (p) => `
          <div class="pair-row" style="border-left-color:${p.color}">
            <span class="pair-l">${formatMathHtml(p.left)}</span>
            <span class="pair-arr">→</span>
            <span class="pair-r">${formatMathHtml(p.right)}</span>
          </div>`,
          )
          .join('')}</div>`;
      }
    } else if (sequence) {
      ansBodyHtml = `<div class="seq-list">${sequence
        .map(
          (step, idx) => `
        <div class="seq-row">
          <span class="seq-num">${idx + 1}</span>
          <span class="seq-text">${formatMathHtml(step)}</span>
        </div>`,
        )
        .join('')}</div>`;
    } else if (blanks.length > 0) {
      ansBodyHtml = `<div class="blank-list">${blanks
        .map(
          (b) => `<div class="blank-row">
            <span class="blank-k">${esc(b.label || `Пропуск ${b.num}`)}</span>
            <span class="blank-v">${formatMathHtml(b.value)}</span>
          </div>`,
        )
        .join('')}</div>`;
    } else {
      ansBodyHtml = `<div class="ans-val">${formatMathHtml(ans.answer)}</div>`;
    }

    const photoSrc = effectiveMeta.previewImg || ans.task_image || '';
    const previewHtml = photoSrc
      ? `<div class="preview-wrap">
          <button class="preview-btn" type="button" data-zoom-src="${esc(photoSrc)}" title="Нажмите для увеличения">
            <img class="preview-thumb" src="${esc(photoSrc)}" alt="Фото задания" />
          </button>
          <span class="preview-cap">Фото задания · нажмите, чтобы увеличить</span>
        </div>`
      : '';

    const sourceBadge = ans.cached
      ? '<span class="badge badge-ok">✓ Из базы</span>'
      : `<span class="badge">ИИ · ${((payload.elapsed_ms || 1000) / 1000).toFixed(1)} с</span>`;
    const verified = ans.cached || ans.status === 'verified' || ans.status === 'active';

    const hintTargets = buildHintTargets(ans, effectiveMeta, state.lastScan);
    state.activeHints = hintTargets;

    const tabsInfo = findTaskTabs();
    const curNum = effectiveMeta.taskNum ?? detectActiveTaskNumber(null, tabsInfo);
    const curTabIdx = curNum != null ? tabsInfo.tabs.findIndex((t) => t.num === curNum) : tabsInfo.activeIndex;
    const nextTab = curTabIdx >= 0 && curTabIdx + 1 < tabsInfo.tabs.length ? tabsInfo.tabs[curTabIdx + 1] : null;

    resultCard.innerHTML = `
      <div class="badges">
        ${effectiveMeta.taskNum != null ? `<span class="badge badge-ok">Задание №${effectiveMeta.taskNum}</span>` : ''}
        ${ans.subject ? `<span class="badge">${esc(ans.subject)}</span>` : ''}
        ${sourceBadge}
        ${verified ? '<span class="badge badge-ok">В базе</span>' : '<span class="badge">Не подтверждено</span>'}
      </div>
      ${previewHtml}
      <p class="q-text">${formatMathHtml(cleanQuestionForDisplay(ans.question))}</p>
      ${choiceHeader}
      ${optsHtml ? `<div class="opts">${optsHtml}</div>` : ''}
      <div class="ans-box">
        <div class="ans-lbl">${
          matching
            ? 'Распределение по группам'
            : sequence
              ? 'Правильная последовательность'
              : blanks.length > 0
                ? blanks.some((b) => b.kind === 'input')
                  ? 'Ответы для заполнения'
                  : 'Выбор в пропусках'
                : 'Ответ'
        }</div>
        ${ansBodyHtml}
      </div>
      ${
        ans.explanation
          ? `<div class="expl-wrap">
              <div class="expl-lbl">Почему так</div>
              <p class="expl">${formatMathHtml(ans.explanation)}</p>
            </div>`
          : ''
      }
      <div class="card-actions">
        ${
          hintTargets.length > 0
            ? `<button class="btn btn-hint" data-act="toggle-hints" type="button">${
                state.hintsVisible ? 'Скрыть подсказки на странице' : 'Показать на странице'
              }</button>`
            : ''
        }
        ${
          nextTab
            ? `<button class="btn btn-pri" data-act="next-task" type="button">Следующее задание (№${nextTab.num}) →</button>`
            : ''
        }
        ${
          !verified
            ? `<button class="btn btn-ok" data-act="verify" data-id="${ans.id}" type="button">✓ Верно — в базу</button>`
            : ''
        }
        <button class="btn" data-act="retry" data-id="${ans.id}" type="button">🔄 Перепроверить</button>
        <button class="btn" data-act="copy" type="button">Скопировать</button>
      </div>
    `;
    resultCard.hidden = false;
    renderTaskBar();
    renderSessionList();
  }

  // --- Сценарии решения ----------------------------------------------------

  async function solvePayload(payload, label = 'Решаю задание…', meta = {}) {
    openPanel();
    showError('');
    setLoading(true, label);
    try {
      const res = await bgCall({ type: 'API_SOLVE', payload });
      if (isUselessAnswer(res?.data?.answer)) {
        showError('ИИ не хватило условия задания. Откройте конкретный вопрос или выделите область мышью.');
        return null;
      }
      const storedMeta = rememberSession(res.data, meta);
      renderResult(res.data, storedMeta);
      afterTaskSolved(res.data, storedMeta);
      return res.data;
    } catch (err) {
      showError(err.message);
      throw err;
    } finally {
      setLoading(false);
    }
  }

  async function solveFullTask({ progressPrefix = '', forcedTaskNum = null } = {}) {
    if (state.busy) return null;
    openPanel();
    showError('');
    clearPageHints();
    state.stopFlag = false;
    const gen = ++state.solveGen;
    const isCancelled = () => state.stopFlag || state.solveGen !== gen;
    setLoading(true, `${progressPrefix}Ищу условие и элементы задания…`);

    const tabsInfo = findTaskTabs();
    const taskRoot = findTaskContainer(tabsInfo);
    const tabElsSet = new Set(tabsInfo.tabs.map((t) => t.el));
    const taskNum = forcedTaskNum ?? detectActiveTaskNumber(taskRoot, tabsInfo);
    if (taskNum != null) state.lastActiveTabNum = taskNum;

    const scroller = findScrollTarget(taskRoot);
    const scanStartedAt = Date.now();
    const origTop = scroller.getTop();
    const restoreTopIfIdle = () => {
      if (state.lastUserScrollAt < scanStartedAt) {
        scroller.setTop(origTop);
      }
    };

    try {
      const { dropdownMap, dropdownList } = await inspectDropdowns(taskRoot, (msg) => {
        if (state.solveGen === gen) statusText.textContent = `${progressPrefix}${msg}`;
      });
      if (isCancelled()) return null;
      restoreTopIfIdle();

      const extracted = extractTaskFromDom(taskRoot, dropdownMap, dropdownList, tabsInfo.stripRoot, tabElsSet);
      const hasVisuals = detectTaskVisuals(taskRoot, extracted.taskKind);

      if (
        (tabsInfo.tabs.length === 0 && isNonTaskLobbyScreen(extracted.text || taskRoot?.innerText || '')) ||
        (/Продолжить прохождение:\s*попытка/i.test(taskRoot?.innerText || '') && extracted.text.length < 180)
      ) {
        restoreTopIfIdle();
        showError('На экране карточка запуска теста (нет активного задания №1). Нажмите «Продолжить прохождение» в МЭШ.');
        return null;
      }

      state.lastScan = {
        taskRoot,
        scroller,
        choiceEls: extracted.choiceEls,
        cardEls: extracted.cardEls,
        dropdownEls: extracted.dropdownList,
        inputEls: extracted.inputList,
      };

      const goodDropdowns = extracted.dropdownList.filter((d) => d.options.length >= 2).length;
      const isComparisonOnlyDropdowns =
        extracted.dropdownList.length > 0 &&
        extracted.dropdownList.every(
          (d) =>
            d.options.length === 0 ||
            d.options.every((opt) => /^[<>≤≥=≠?+\-–—]{1,3}$/.test(normSpace(opt))),
        );
      const hasReliableDropdowns =
        extracted.dropdownList.length > 0 &&
        goodDropdowns >= Math.ceil(extracted.dropdownList.length / 2) &&
        extracted.text.length >= 60 &&
        !(isComparisonOnlyDropdowns && extracted.inputList.length === 0);
      const needsVision =
        extracted.text.length < 45 ||
        (isComparisonOnlyDropdowns && extracted.inputList.length === 0) ||
        (hasVisuals && !(hasReliableDropdowns && !QUESTION_NEEDS_IMAGE_RE.test(extracted.text)));

      let payload;
      let previewImg = null;
      const captureOpts = {
        restoreTop: origTop,
        scanStartedAt,
        cleanMask: {
          dropdownList: extracted.dropdownList,
          inputList: extracted.inputList,
        },
      };
      if (needsVision) {
        setLoading(true, `${progressPrefix}Листаю страницу, чтобы увидеть всё задание целиком…`);
        try {
          const dataUrl = await captureFullTaskStitched(taskRoot, scroller, tabsInfo.stripRoot, captureOpts);
          previewImg = await createTaskPhoto(dataUrl);
          payload = extracted.text.length >= 20
            ? { image: dataUrl, hint: extracted.text, task_image: previewImg || '' }
            : { image: dataUrl, task_image: previewImg || '' };
        } catch (capErr) {
          restoreTopIfIdle();
          if (extracted.text.length >= 20) {
            payload = { text: extracted.text };
          } else {
            throw capErr;
          }
        }
      } else {
        setLoading(true, `${progressPrefix}Делаю чистое фото задания…`);
        try {
          const cleanSnap = await captureFullTaskStitched(taskRoot, scroller, tabsInfo.stripRoot, captureOpts);
          previewImg = await createTaskPhoto(cleanSnap);
        } catch {
          previewImg = null;
        }
        payload = previewImg
          ? { text: extracted.text, task_image: previewImg }
          : { text: extracted.text };
      }

      if (isCancelled()) return null;
      setLoading(true, `${progressPrefix}ИИ решает и готовит объяснение…`);
      const res = await bgCall({ type: 'API_SOLVE', payload });
      if (isCancelled()) return null;
      if (isUselessAnswer(res?.data?.answer)) {
        showError('ИИ не хватило условия задания на экране. Прокрутите к вопросу или нажмите «Обвести мышью».');
        return null;
      }
      if (taskNum != null) state.lastWatchTaskNum = taskNum;
      const storedMeta = rememberSession(res.data, {
        taskNum,
        taskFp: normText(extracted.text).slice(0, 300),
        previewImg,
        cardThumbs: extracted.cardThumbs,
        dropdownCount: extracted.dropdownList.length,
        inputCount: extracted.inputList.length,
      });
      renderResult(res.data, storedMeta);
      refreshWalkButton();
      afterTaskSolved(res.data, storedMeta);
      return res.data;
    } catch (err) {
      if (state.solveGen === gen) {
        restoreTopIfIdle();
        showError(err?.message || 'Не удалось разобрать задание.');
      }
      return null;
    } finally {
      if (state.solveGen === gen) {
        setLoading(false);
      }
    }
  }

  async function solveCurrentScreen(cropRect = null) {
    if (!cropRect) {
      return await solveFullTask();
    }
    if (state.busy) return null;
    openPanel();
    showError('');
    clearPageHints();
    setLoading(true, 'Снимаю выбранную область и решаю…');
    try {
      const dataUrl = await captureScreenClean(cropRect);
      const previewImg = await createTaskPhoto(dataUrl);
      const tabsInfo = findTaskTabs();
      const taskRoot = findTaskContainer(tabsInfo);
      const taskNum = detectActiveTaskNumber(taskRoot, tabsInfo);
      const tabElsSet = new Set(tabsInfo.tabs.map((t) => t.el));
      const extracted = extractTaskFromDom(taskRoot, new Map(), [], tabsInfo.stripRoot, tabElsSet);
      state.lastScan = {
        taskRoot,
        scroller: findScrollTarget(taskRoot),
        choiceEls: extracted.choiceEls,
        cardEls: extracted.cardEls,
        dropdownEls: listDropdownTriggersLight(taskRoot),
        inputEls: extracted.inputList,
      };
      const payload = extracted.text.length >= 20
        ? { image: dataUrl, hint: extracted.text, task_image: previewImg || '' }
        : { image: dataUrl, task_image: previewImg || '' };
      const res = await bgCall({ type: 'API_SOLVE', payload });
      if (isUselessAnswer(res?.data?.answer)) {
        showError('ИИ не хватило условия в выделенной области. Выделите вопрос и варианты шире.');
        return null;
      }
      const storedMeta = rememberSession(res.data, {
        taskNum,
        previewImg,
        cardThumbs: extracted.cardThumbs,
        dropdownCount: state.lastScan.dropdownEls.length,
        inputCount: extracted.inputList.length,
      });
      renderResult(res.data, storedMeta);
      afterTaskSolved(res.data, storedMeta);
      return res.data;
    } catch (err) {
      showError(err?.message || 'Не удалось разобрать область.');
      return null;
    } finally {
      setLoading(false);
    }
  }

  async function solvePageText(explicitText = null) {
    if (state.busy) return;
    const selected = window.getSelection ? window.getSelection().toString().trim() : '';
    const direct = (explicitText || selected).trim();
    if (direct.length >= 10) {
      state.lastScan = null;
      clearPageHints();
      try {
        await solvePayload({ text: direct.slice(0, 5800) }, 'Читаю и решаю текст…', { taskNum: null });
      } catch {
        /* ошибка уже показана */
      }
      return;
    }

    openPanel();
    showError('');
    clearPageHints();
    setLoading(true, 'Читаю текст задания и выпадающие списки…');
    const tabsInfo = findTaskTabs();
    const taskRoot = findTaskContainer(tabsInfo);
    const taskNum = detectActiveTaskNumber(taskRoot, tabsInfo);
    const tabElsSet = new Set(tabsInfo.tabs.map((t) => t.el));
    const scroller = findScrollTarget(taskRoot);
    const scanStartedAt = Date.now();
    const origTop = scroller.getTop();
    try {
      const { dropdownMap, dropdownList } = await inspectDropdowns(taskRoot, (msg) => {
        statusText.textContent = msg;
      });
      if (state.lastUserScrollAt < scanStartedAt) {
        scroller.setTop(origTop);
      }
      const extracted = extractTaskFromDom(taskRoot, dropdownMap, dropdownList, tabsInfo.stripRoot, tabElsSet);
      state.lastScan = {
        taskRoot,
        scroller,
        choiceEls: extracted.choiceEls,
        cardEls: extracted.cardEls,
        dropdownEls: extracted.dropdownList,
        inputEls: extracted.inputList,
      };
      if (extracted.text.length < 10) {
        showError('На странице мало текста — нажмите «Разобрать это задание» или «Обвести мышью».');
        return;
      }
      let previewImg = null;
      try {
        const cleanSnap = await captureFullTaskStitched(taskRoot, scroller, tabsInfo.stripRoot, {
          restoreTop: origTop,
          scanStartedAt,
          cleanMask: {
            dropdownList: extracted.dropdownList,
            inputList: extracted.inputList,
          },
        });
        previewImg = await createTaskPhoto(cleanSnap);
      } catch {
        previewImg = null;
      }
      setLoading(true, 'ИИ решает текст…');
      const solveReq = previewImg ? { text: extracted.text, task_image: previewImg } : { text: extracted.text };
      const res = await bgCall({ type: 'API_SOLVE', payload: solveReq });
      if (isUselessAnswer(res?.data?.answer)) {
        showError('ИИ не хватило текста задания. Нажмите «Разобрать это задание» или «Обвести мышью».');
        return;
      }
      const storedMeta = rememberSession(res.data, {
        taskNum,
        previewImg,
        cardThumbs: extracted.cardThumbs,
        dropdownCount: extracted.dropdownList.length,
        inputCount: extracted.inputList.length,
      });
      renderResult(res.data, storedMeta);
      afterTaskSolved(res.data, storedMeta);
    } catch (err) {
      if (state.lastUserScrollAt < scanStartedAt) {
        scroller.setTop(origTop);
      }
      showError(err?.message || 'Ошибка при решении текста.');
    } finally {
      setLoading(false);
    }
  }

  // --- Переход между заданиями по вкладкам (с проверкой реальной смены DOM) ---

  function extractHeadingTaskNum(text) {
    const m = String(text || '').slice(0, 260).match(/задание\s*(\d{1,2})/i);
    return m ? m[1] : '';
  }

  async function switchToTabAndWait(tabNum, fallbackEl = null, autoClick = null) {
    const beforeUrl = location.href;
    const beforeTabs = findTaskTabs();
    const beforeRoot = findTaskContainer(beforeTabs);
    const beforeText = beforeRoot?.innerText || '';
    const beforeFp = normText(beforeText).slice(0, 1500);
    const beforeHeading = extractHeadingTaskNum(beforeText);

    const curActive = detectActiveTaskNumber(beforeRoot, beforeTabs);
    if (curActive === tabNum && (beforeFp.length >= 20 || countTaskControls(beforeRoot) > 0 || beforeRoot?.querySelector('img, svg, canvas'))) {
      state.lastActiveTabNum = tabNum;
      return { changed: true };
    }

    const freshEl = beforeTabs.tabs.find((t) => t.num === tabNum)?.el || fallbackEl;
    const target = freshEl?.closest?.('button, a, [role="button"], [role="tab"]') || freshEl;
    if (!target) return { changed: false };

    if (autoClick) {
      await autoClick(target, 'Открываю задание ' + tabNum);
    } else {
      target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      target.click();
    }

    let dispatchedMouse = false;
    let changedSeenAt = 0;
    let prevStableFp = '';
    const started = Date.now();

    while (Date.now() - started < 5000) {
      if (state.stopFlag) return { changed: false };
      await sleep(140);

      const elapsed = Date.now() - started;
      const nowTabs = findTaskTabs();
      const curRoot = findTaskContainer(nowTabs);
      const curText = curRoot?.innerText || '';
      const curFp = normText(curText).slice(0, 1500);
      const curHeading = extractHeadingTaskNum(curText);

      const contentChanged =
        (curHeading && curHeading !== beforeHeading) ||
        (curActive !== tabNum && detectActiveTaskNumber(curRoot, nowTabs) === tabNum && curFp.length >= 20 && curFp !== beforeFp) ||
        (curFp.length >= 20 && textSimilarity(curFp, beforeFp) < 0.72) ||
        (location.href !== beforeUrl && curFp.length >= 20 && curFp !== beforeFp);

      if (contentChanged) {
        if (!changedSeenAt) {
          changedSeenAt = Date.now();
          prevStableFp = curFp;
          continue;
        }
        if (curFp === prevStableFp || Date.now() - changedSeenAt >= 420) {
          state.lastActiveTabNum = tabNum;
          await sleep(160);
          return { changed: true };
        }
        prevStableFp = curFp;
        continue;
      }

      if (!autoClick && !dispatchedMouse && elapsed >= 500) {
        dispatchedMouse = true;
        const retryEl = nowTabs.tabs.find((t) => t.num === tabNum)?.el || target;
        retryEl.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
        retryEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        retryEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
        retryEl.click();
      }
    }

    return { changed: false };
  }

  async function openSessionEntry(item, { syncPageTab = true } = {}) {
    if (!item?.payload) return;
    clearPageHints();

    if (syncPageTab && item.taskNum != null) {
      const nowTabs = findTaskTabs();
      const curActiveNum = detectActiveTaskNumber(null, nowTabs);
      const targetTab = nowTabs.tabs.find((t) => t.num === item.taskNum);
      if (targetTab && curActiveNum !== item.taskNum) {
        setLoading(true, `Открываю задание №${item.taskNum}…`);
        await switchToTabAndWait(item.taskNum, targetTab.el);
        setLoading(false);
      }
    }

    state.lastScan = scanCurrentDomLight();
    renderResult(item.payload, item);
    if (panelBody) {
      panelBody.scrollTo({ top: Math.max(0, resultCard.offsetTop - 8), behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    }
  }

  async function goToNextAndSolve(nextTabNum, fallbackEl) {
    if (state.busy || state.scrollRunning || nextTabNum == null) return;
    openPanel();
    clearPageHints();
    const saved = state.sessionItems.find((it) => it.taskNum === nextTabNum);
    setLoading(true, `Перехожу к заданию №${nextTabNum}…`);
    const sw = await switchToTabAndWait(nextTabNum, fallbackEl);
    setLoading(false);
    if (saved) {
      state.lastScan = scanCurrentDomLight();
      renderResult(saved.payload, saved);
      return;
    }
    if (sw.changed || detectActiveTaskNumber() === nextTabNum) {
      await solveFullTask({ forcedTaskNum: nextTabNum });
    }
  }

  // --- Проход по всем заданиям по порядку 1 -> N --------------------------

  async function walkAllTasks() {
    if (state.scrollRunning) {
      state.stopFlag = true;
      return;
    }
    if (state.busy) return;

    openPanel();
    showError('');
    clearPageHints();
    state.scrollRunning = true;
    state.stopFlag = false;
    refreshWalkButton();

    let solvedCount = 0;

    try {
      const initialTabs = findTaskTabs();
      const taskRoot = findTaskContainer(initialTabs);

      if (initialTabs.tabs.length >= 2) {
        const sortedTabs = [...initialTabs.tabs].sort((a, b) => a.num - b.num);
        const solvedNums = new Set(state.sessionItems.filter((it) => it.taskNum != null).map((it) => it.taskNum));
        const todoTabs = sortedTabs.filter((t) => !solvedNums.has(t.num));

        if (todoTabs.length === 0) {
          const firstItem = state.sessionItems.find((it) => it.taskNum === sortedTabs[0].num) || state.sessionItems[0];
          if (firstItem) {
            await openSessionEntry(firstItem, { syncPageTab: true });
            solvedCount = state.sessionItems.length;
          }
        } else {
          for (let step = 0; step < todoTabs.length; step++) {
            if (state.stopFlag || isAgentPaused()) break;
            const target = todoTabs[step];
            const prefix = `Задание №${target.num} (${step + 1}/${todoTabs.length}) · `;

            const curActive = detectActiveTaskNumber();
            if (curActive !== target.num) {
              setLoading(true, `${prefix}открываю в МЭШ…`);
              let sw = await switchToTabAndWait(target.num, target.el);
              if (!sw.changed && !state.stopFlag && !isAgentPaused()) {
                await sleep(250);
                sw = await switchToTabAndWait(target.num, target.el);
              }
              if (!sw.changed) {
                continue;
              }
            }

            setLoading(false);
            const res = await solveFullTask({ progressPrefix: prefix, forcedTaskNum: target.num });
            if (state.stopFlag || isAgentPaused()) break;
            if (res?.answer) {
              solvedCount += 1;
            } else if (!errBox.hidden && /(лимит|429)/i.test(errBox.textContent)) {
              break;
            }
            await sleep(220);
          }

          // Возвращаем пользователя к №1, чтобы сразу смотреть ответ с 1-го задания
          if (!state.stopFlag && !isAgentPaused() && sortedTabs.length > 0) {
            const firstSaved = state.sessionItems.find((it) => it.taskNum === sortedTabs[0].num);
            if (firstSaved) {
              await openSessionEntry(firstSaved, { syncPageTab: true });
            }
          }
        }
      } else {
        const scroller = findScrollTarget(taskRoot);
        const maxScroll = scroller.maxScroll();
        if (maxScroll <= 40) {
          const res = await solveFullTask();
          if (res?.answer) solvedCount += 1;
        } else {
          const seenQuestions = new Set();
          scroller.setTop(0);
          await sleep(140);

          for (let step = 1; step <= WALK_SCROLL_MAX_STEPS; step++) {
            if (state.stopFlag) break;
            setLoading(true, `Пролистываю страницу (экран ${step}) и разбираю…`);
            try {
              const dataUrl = await captureScreenClean(null);
              const previewImg = await createTaskPhoto(dataUrl);
              const res = await bgCall({ type: 'API_SOLVE', payload: { image: dataUrl, task_image: previewImg || '' } });
              if (res?.data?.answer && !isUselessAnswer(res.data.answer)) {
                const qKey = normText(res.data.answer.question);
                if (!qKey || !seenQuestions.has(qKey)) {
                  if (qKey) seenQuestions.add(qKey);
                  const storedMeta = rememberSession(res.data, { taskNum: null, previewImg });
                  renderResult(res.data, storedMeta);
                  afterTaskSolved(res.data, storedMeta);
                  solvedCount += 1;
                }
              }
            } catch (err) {
              const msg = err?.message || '';
              if (msg.includes('лимит') || msg.includes('429')) {
                showError(msg);
                break;
              }
            }

            if (state.stopFlag) break;
            const before = scroller.getTop();
            scroller.setTop(before + Math.round(scroller.height * 0.85));
            await sleep(420);
            if (Math.abs(scroller.getTop() - before) < 16) break;
          }
        }
      }
    } finally {
      const wasStopped = state.stopFlag || isAgentPaused();
      state.scrollRunning = false;
      if (!isAgentPaused()) state.stopFlag = false;
      setLoading(false);
      refreshWalkButton();
      reportStatusToBg();
      if (state.settings.autoSheetSync && state.sessionItems.length > 0) {
        syncSheet({ silent: true });
      }
      if (!wasStopped && state.settings.autoTgPush && state.tg.paired && state.sessionItems.length > 0 && state.sheet?.code) {
        bgCall({
          type: 'TG_PUSH',
          payload: {
            kind: 'summary',
            sheet_code: state.sheet.code,
            total_tasks: findTaskTabs().tabs.length,
            busy: false,
          },
        }).catch(() => {});
      }
      if (solvedCount === 0 && state.sessionItems.length === 0 && errBox.hidden) {
        showError('Не удалось распознать задания. Попробуйте «Разобрать это задание» или «Обвести мышью».');
      }
    }
  }

  // --- Выделение области мышью ---------------------------------------------

  function startAreaSelection() {
    if (state.busy) return;
    const overlay = $('#crop-overlay');
    const box = $('#crop-box');
    clearPageHints();
    panelEl.hidden = true;
    fabEl.hidden = true;
    overlay.hidden = false;
    box.hidden = true;

    let dragging = false;
    let sx = 0;
    let sy = 0;
    let rect = null;

    const cleanup = () => {
      overlay.hidden = true;
      box.hidden = true;
      overlay.onpointerdown = null;
      overlay.onpointermove = null;
      overlay.onpointerup = null;
      window.removeEventListener('keydown', onKey);
      openPanel();
    };

    const onKey = (e) => {
      if (e.key === 'Escape') cleanup();
    };
    window.addEventListener('keydown', onKey);
    $('#crop-cancel').onclick = cleanup;

    overlay.onpointerdown = (e) => {
      if (e.target.closest('#crop-cancel')) return;
      dragging = true;
      sx = e.clientX;
      sy = e.clientY;
      rect = { x: sx, y: sy, w: 0, h: 0 };
      box.style.left = `${sx}px`;
      box.style.top = `${sy}px`;
      box.style.width = '0px';
      box.style.height = '0px';
      box.hidden = false;
    };

    overlay.onpointermove = (e) => {
      if (!dragging) return;
      rect = {
        x: Math.min(sx, e.clientX),
        y: Math.min(sy, e.clientY),
        w: Math.abs(e.clientX - sx),
        h: Math.abs(e.clientY - sy),
      };
      box.style.left = `${rect.x}px`;
      box.style.top = `${rect.y}px`;
      box.style.width = `${rect.w}px`;
      box.style.height = `${rect.h}px`;
    };

    overlay.onpointerup = async () => {
      if (!dragging) return;
      dragging = false;
      const finalRect = rect;
      overlay.hidden = true;
      box.hidden = true;
      window.removeEventListener('keydown', onKey);

      if (!finalRect || finalRect.w < 20 || finalRect.h < 20) {
        openPanel();
        return;
      }
      await solveCurrentScreen(finalRect);
    };
  }

  // --- Автосинхронизация при смене задания на странице --------------------

  function hasOpenPageDropdown() {
    for (const el of document.querySelectorAll(
      '[role="listbox"], [role="menu"], [role="radiogroup"], [role="dialog"]',
    )) {
      if (el.closest('#cdz-helper-root')) continue;
      if (isVisible(el)) return true;
    }
    return false;
  }

  let observer = null;
  function getWatchFingerprint() {
    const taskRoot = findTaskContainer();
    return normText(cleanQuestionForDisplay(taskRoot?.innerText || '')).slice(0, 600);
  }

  function startWatch() {
    if (observer) return;
    state.lastWatchFingerprint = getWatchFingerprint();
    observer = new MutationObserver(() => {
      if (!state.watchEnabled || state.busy || state.scrollRunning || isAgentPaused()) return;
      clearTimeout(state.watchTimer);
      state.watchTimer = setTimeout(async () => {
        if (!state.watchEnabled || state.busy || state.scrollRunning || isAgentPaused()) return;
        if (Date.now() - state.lastUserInteractAt < 2500) return;
        if (hasOpenPageDropdown()) return;
        if (!hasRealTaskOnPage()) return;
        const activeNum = detectActiveTaskNumber();
        if (activeNum != null && activeNum === state.lastWatchTaskNum) {
          return;
        }
        if (activeNum != null && state.sessionItems.some((it) => it.taskNum === activeNum)) {
          return;
        }
        const fp = getWatchFingerprint();
        if (fp.length < 24) return;
        if (textSimilarity(fp, state.lastWatchFingerprint) > 0.6) return;

        state.lastWatchFingerprint = fp;
        const solved = await solveFullTask();
        if (!solved && !errBox.hidden && errBox.textContent.includes('лимит')) {
          applyMode('normal');
        }
      }, WATCH_DEBOUNCE_MS);
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  function stopWatch() {
    clearTimeout(state.watchTimer);
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  let tabSyncTimer = null;
  function scheduleActiveTabSync() {
    schedulePostSubmitCheck();
    if (!state.open || state.busy || state.scrollRunning) return;
    clearTimeout(tabSyncTimer);
    tabSyncTimer = setTimeout(() => {
      if (!state.open || state.busy || state.scrollRunning) return;
      refreshWalkButton();
      const tabsInfo = findTaskTabs();
      const activeNum = detectActiveTaskNumber(null, tabsInfo);
      if (activeNum != null && activeNum !== state.lastActiveTabNum) {
        state.lastActiveTabNum = activeNum;
        clearPageHints();
        const saved = state.sessionItems.find((it) => it.taskNum === activeNum);
        if (saved) {
          state.lastScan = scanCurrentDomLight();
          renderResult(saved.payload, saved);
        }
      }
    }, 320);
  }

  const tabObserver = new MutationObserver(scheduleActiveTabSync);
  if (document.body) {
    tabObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'aria-current', 'aria-selected'] });
  }
  const markUserScroll = (e) => {
    if (e?.target?.closest?.('#cdz-helper-root')) return;
    state.lastUserScrollAt = Date.now();
  };
  window.addEventListener('wheel', markUserScroll, { passive: true });
  window.addEventListener('touchmove', markUserScroll, { passive: true });
  document.addEventListener('pointerdown', (e) => {
    if (e.target?.closest?.('#cdz-helper-root')) return;
    state.lastUserInteractAt = Date.now();
  });
  document.addEventListener('click', (e) => {
    if (e.target?.closest?.('#cdz-helper-root')) return;
    state.lastUserInteractAt = Date.now();
    scheduleActiveTabSync();
  });

  window.addEventListener('keydown', (e) => {
    if (!e.target?.closest?.('#cdz-helper-root')) {
      state.lastUserInteractAt = Date.now();
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) {
        state.lastUserScrollAt = Date.now();
      }
    }
    if (e.key === 'Escape' && !lightbox.hidden) {
      closeLightbox();
    }
  });
  window.addEventListener('resize', () => {
    if (state.open) applyPanelGeometry();
  });
  window.addEventListener('beforeunload', () => {
    saveLocalSessionSync();
  });

  // --- Обработка событий панели и сообщений от background ------------------

  fabEl.addEventListener('click', openPanel);
  $('#close-btn').addEventListener('click', closePanel);
  collapseBtn.addEventListener('click', () => {
    state.collapsed = !state.collapsed;
    applyPanelGeometry();
    saveUiPrefs();
  });
  settingsBtn.addEventListener('click', () => {
    setView(state.view === 'settings' ? 'main' : 'settings');
  });
  $('#btn-settings-back').addEventListener('click', () => setView('main'));
  $('#theme-btn').addEventListener('click', () => {
    state.dark = !state.dark;
    applyTheme();
    saveUiPrefs();
  });
  if (pauseBtn) {
    pauseBtn.addEventListener('click', () => {
      if (isAgentPaused()) {
        resumeAgent();
      } else {
        pauseAgent(5, 'Агент на паузе 5 минут. Нажмите ▶, чтобы продолжить.');
      }
    });
  }
  if (watchPauseBtn) {
    watchPauseBtn.addEventListener('click', () => {
      if (isAgentPaused()) {
        resumeAgent();
      } else {
        pauseAgent(5, 'Авто-агент остановлен на 5 минут.');
      }
    });
  }
  if (pauseResumeBtn) {
    pauseResumeBtn.addEventListener('click', resumeAgent);
  }
  if (pausePlusBtn) {
    pausePlusBtn.addEventListener('click', () => {
      const curRemMin = isAgentPaused() ? (state.pausedUntil - Date.now()) / 60000 : 0;
      pauseAgent(curRemMin + 5);
    });
  }
  if (stopNowBtn) {
    stopNowBtn.addEventListener('click', () => {
      pauseAgent(5, 'Разбор остановлен, агент на паузе 5 минут.');
    });
  }

  shadow.querySelectorAll('.mode-card[data-mode]').forEach((card) => {
    card.addEventListener('click', () => applyMode(card.dataset.mode));
  });

  setAutoHintsEl.addEventListener('change', () => {
    state.settings.autoHints = setAutoHintsEl.checked;
    saveUiPrefs();
  });
  setAutoSheetEl.addEventListener('change', () => {
    state.settings.autoSheetSync = setAutoSheetEl.checked;
    saveUiPrefs();
    if (state.settings.autoSheetSync && state.sessionItems.length > 0) {
      syncSheet({ silent: true });
    }
  });
  setAutoTgEl.addEventListener('change', () => {
    state.settings.autoTgPush = setAutoTgEl.checked;
    saveUiPrefs();
  });
  setAutoVerifyEl.addEventListener('change', () => {
    state.settings.autoVerifyOn100 = setAutoVerifyEl.checked;
    saveUiPrefs();
    if (state.settings.autoVerifyOn100) schedulePostSubmitCheck();
  });

  $('#btn-reset-pos').addEventListener('click', () => {
    state.collapsed = false;
    state.panelRect = null;
    applyPanelGeometry();
    saveUiPrefs();
  });

  tgActionsRow.addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.id === 'btn-tg-pair') {
      btn.disabled = true;
      btn.textContent = 'Создаю ссылку…';
      try {
        const res = await bgCall({ type: 'TG_PAIR_START' });
        state.tg.pending = true;
        state.tg.deepLink = res.deepLink || '';
        renderTgSettings();
        tgStartClaimPolling();
      } catch (err) {
        btn.disabled = false;
        btn.textContent = 'Подключить Telegram-бот';
        showError(err?.message || 'Не удалось создать ссылку привязки.');
      }
      return;
    }
    if (btn.id === 'btn-tg-reopen') {
      if (state.tg.deepLink) {
        bgCall({ type: 'OPEN_URL', url: state.tg.deepLink }).catch(() => {});
      }
      return;
    }
    if (btn.id === 'btn-tg-check') {
      try {
        const res = await bgCall({ type: 'TG_PAIR_CLAIM' });
        if (res?.paired) {
          clearInterval(state.tg.claimTimer);
          state.tg.paired = true;
          state.tg.pending = false;
          state.tg.tgUsername = res.tgUsername || '';
          renderTgSettings();
          reportStatusToBg();
          scheduleBgHeartbeat(1000);
        }
      } catch {
        /* ignore */
      }
      return;
    }
    if (btn.id === 'btn-tg-summary') {
      btn.disabled = true;
      try {
        let code = state.sheet?.code || '';
        if (!code && state.sessionItems.length > 0) {
          const sh = await syncSheet({ silent: false });
          code = sh?.code || '';
        }
        if (!code) {
          showError('Сначала разберите хотя бы 1 задание в тесте.');
        } else {
          await bgCall({
            type: 'TG_PUSH',
            payload: {
              kind: 'summary',
              sheet_code: code,
              total_tasks: findTaskTabs().tabs.length,
              busy: state.scrollRunning,
            },
          });
          btn.textContent = 'Отправлено ✓';
          setTimeout(() => {
            if (btn) btn.textContent = 'Отправить сводку в Telegram';
          }, 1800);
        }
      } catch (err) {
        showError(err?.message || 'Не удалось отправить сводку.');
      } finally {
        btn.disabled = false;
      }
      return;
    }
    if (btn.id === 'btn-tg-unlink') {
      btn.disabled = true;
      await bgCall({ type: 'TG_UNLINK' }).catch(() => {});
      clearInterval(state.tg.claimTimer);
      clearTimeout(state.tg.pollTimer);
      state.tg.paired = false;
      state.tg.pending = false;
      state.tg.tgUsername = '';
      renderTgSettings();
    }
  });

  $('#btn-sheet-open').addEventListener('click', () => {
    if (state.sheet?.url) {
      bgCall({ type: 'OPEN_URL', url: state.sheet.url }).catch(() => {});
    }
  });
  $('#btn-sheet-copy').addEventListener('click', async () => {
    if (!state.sheet?.url) return;
    try {
      await navigator.clipboard.writeText(state.sheet.url);
      const b = $('#btn-sheet-copy');
      b.textContent = 'Скопировано ✓';
      setTimeout(() => {
        b.textContent = 'Копировать ссылку';
      }, 1600);
    } catch {
      showError('Не удалось скопировать ссылку.');
    }
  });
  $('#btn-sheet-del').addEventListener('click', async () => {
    if (!state.sheet?.code) return;
    try {
      await bgCall({
        type: 'API_SHEET_DELETE',
        testKey: getTestStorageKey(),
        code: state.sheet.code,
      });
      state.sheet = null;
      saveTestSession();
      renderSheetBar();
    } catch (err) {
      showError(err?.message || 'Не удалось удалить страницу.');
    }
  });

  verifyAllBtn.addEventListener('click', async () => {
    verifyAllBtn.disabled = true;
    await verifyAllSessionItems({ manual: true });
    verifyAllBtn.disabled = false;
  });

  if (histCopyAllBtn) {
    histCopyAllBtn.addEventListener('click', async () => {
      const links = (state.allTestsSummary || [])
        .filter((t) => t && t.sheetUrl)
        .map((t) => `${t.title || 'Тест МЭШ'} (${t.count} зад.) — ${t.sheetUrl}`);
      if (links.length === 0) return;
      try {
        await navigator.clipboard.writeText(links.join('\n'));
        histCopyAllBtn.textContent = `Скопировано ${links.length} ссылок ✓`;
        setTimeout(() => {
          histCopyAllBtn.textContent = '📋 Копировать все ссылки (/s/…)';
        }, 1800);
      } catch {
        showError('Не удалось скопировать ссылки.');
      }
    });
  }

  historyList.addEventListener('click', async (e) => {
    const openBtn = e.target.closest('[data-hist-url]');
    if (openBtn) {
      bgCall({ type: 'OPEN_URL', url: openBtn.dataset.histUrl }).catch(() => {});
      return;
    }
    const delBtn = e.target.closest('[data-hist-del]');
    if (delBtn) {
      const delKey = delBtn.dataset.histDel;
      try {
        const res = await bgCall({ type: 'STORAGE_DELETE_TEST', testKey: delKey });
        if (delKey === getTestStorageKey()) {
          clearTestSession();
        } else {
          const map = readLocalSessionsMap();
          delete map[delKey];
          localStorage.setItem(STORAGE_LOCAL_SESSIONS_KEY, JSON.stringify(map));
        }
        if (Array.isArray(res?.allTestsSummary)) {
          state.allTestsSummary = res.allTestsSummary;
        }
        renderHistoryBox();
      } catch {
        /* ignore */
      }
    }
  });

  $('#btn-screen').addEventListener('click', () => {
    if (isAgentPaused()) resumeAgent();
    solveFullTask();
  });
  $('#btn-area').addEventListener('click', () => {
    if (isAgentPaused()) resumeAgent();
    startAreaSelection();
  });
  $('#btn-text').addEventListener('click', () => {
    if (isAgentPaused()) resumeAgent();
    solvePageText(null);
  });
  scrollBtn.addEventListener('click', () => {
    if (!state.scrollRunning && isAgentPaused()) resumeAgent();
    walkAllTasks();
  });

  watchToggle.addEventListener('change', () => {
    applyMode(watchToggle.checked ? 'auto' : 'normal');
  });

  taskBar.addEventListener('click', async (e) => {
    const pill = e.target.closest('[data-task-num]');
    if (!pill || state.busy || state.scrollRunning) return;
    const num = Number(pill.dataset.taskNum);
    const saved = state.sessionItems.find((it) => it.taskNum === num);
    if (saved) {
      await openSessionEntry(saved, { syncPageTab: true });
      return;
    }
    const targetTab = findTaskTabs().tabs.find((t) => t.num === num);
    if (targetTab) {
      await goToNextAndSolve(num, targetTab.el);
    }
  });

  resultCard.addEventListener('click', async (e) => {
    const zoomNode = e.target.closest('[data-zoom-src]');
    if (zoomNode) {
      openLightbox(zoomNode.dataset.zoomSrc);
      return;
    }

    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    const id = Number(btn.dataset.id);

    if (act === 'toggle-hints') {
      if (!state.lastScan || state.activeHints.length === 0) {
        state.lastScan = scanCurrentDomLight();
        state.activeHints = buildHintTargets(state.currentAnswer, state.currentMeta, state.lastScan);
      }
      if (state.activeHints.length === 0) return;
      state.hintsVisible = !state.hintsVisible;
      if (state.hintsVisible) {
        const firstEl = state.activeHints[0]?.el;
        if (firstEl && document.contains(firstEl)) {
          firstEl.scrollIntoView({ block: 'center', inline: 'nearest', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
        }
        setTimeout(renderPageHints, 220);
        btn.textContent = 'Скрыть подсказки на странице';
      } else {
        pageHintsEl.innerHTML = '';
        btn.textContent = 'Показать на странице';
      }
      renderPageHints();
      return;
    }

    if (act === 'next-task') {
      const { tabs, activeIndex } = findTaskTabs();
      const curNum = state.currentMeta?.taskNum ?? detectActiveTaskNumber(null, { tabs, activeIndex });
      const curIdx = curNum != null ? tabs.findIndex((t) => t.num === curNum) : activeIndex;
      const nextTab = curIdx >= 0 && curIdx + 1 < tabs.length ? tabs[curIdx + 1] : null;
      if (nextTab) {
        await goToNextAndSolve(nextTab.num, nextTab.el);
      }
      return;
    }

    if (act === 'copy') {
      if (!state.currentAnswer?.answer) return;
      try {
        await navigator.clipboard.writeText(state.currentAnswer.answer);
        btn.textContent = 'Скопировано';
      } catch {
        showError('Не удалось скопировать в буфер обмена.');
      }
      return;
    }

    if (act === 'verify') {
      btn.disabled = true;
      try {
        const actionToken = state.currentAnswer?.action_token || '';
        await bgCall({ type: 'API_FEEDBACK', id, helpful: true, action_token: actionToken });
        if (state.currentAnswer && state.currentAnswer.id === id) {
          state.currentAnswer.status = 'verified';
          state.currentAnswer.cached = true;
          const updated = rememberSession(
            { cached: true, elapsed_ms: 0, answer: state.currentAnswer },
            { ...(state.currentMeta || {}), autoVerified: true },
          );
          renderResult({ cached: true, elapsed_ms: 0, answer: state.currentAnswer }, updated);
          if (state.settings.autoSheetSync) {
            syncSheet({ silent: true });
          }
        }
      } catch (err) {
        btn.disabled = false;
        showError(err.message);
      }
      return;
    }

    if (act === 'retry') {
      if (state.busy) return;
      setLoading(true, 'Перепроверяю другой моделью…');
      showError('');
      try {
        const actionToken = state.currentAnswer?.action_token || '';
        const res = await bgCall({ type: 'API_RETRY', id, action_token: actionToken });
        const updated = rememberSession(res.data, state.currentMeta || {});
        renderResult(res.data, updated);
        afterTaskSolved(res.data, updated);
      } catch (err) {
        showError(err.message);
      } finally {
        setLoading(false);
      }
    }
  });

  sessionList.addEventListener('click', async (e) => {
    const itemBtn = e.target.closest('[data-sess-idx]');
    if (!itemBtn || state.busy || state.scrollRunning) return;
    const entry = state.sessionItems[Number(itemBtn.dataset.sessIdx)];
    if (entry) {
      await openSessionEntry(entry, { syncPageTab: true });
    }
  });

  $('#btn-clear-session').addEventListener('click', () => {
    clearTestSession();
    refreshWalkButton();
  });

  async function exportPdf() {
    openPanel();
    try { await bgCall({ type: 'REPORT_CREATE', report: { title: getTestTitle(), items: state.sessionItems } }); }
    catch (error) { showError(error.message); }
  }
  $('#btn-export-pdf').addEventListener('click', exportPdf);

  $('#btn-export-txt').addEventListener('click', () => {
    if (state.sessionItems.length === 0) return;
    const lines = state.sessionItems.map((entry, i) => {
      const a = entry.payload.answer;
      const numLbl = entry.taskNum != null ? `№${entry.taskNum}` : `${i + 1}`;
      const opts = (a.options || [])
        .map((o, idx) => `${isOptionCorrect(a, idx) ? '✅' : '·'} ${idx + 1}. ${o}`)
        .join('\n');
      return [
        `=== Задание ${numLbl}${a.subject ? ` (${a.subject})` : ''} ===`,
        cleanQuestionForDisplay(a.question),
        opts ? `\nВарианты:\n${opts}` : '',
        `\nОтвет: ${a.answer}`,
        a.explanation ? `Объяснение: ${a.explanation}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    });
    const blob = new Blob([`РешуЦДЗ — разбор теста\n\n${lines.join('\n\n')}\n`], {
      type: 'text/plain;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'cdz-razbor.txt';
    a.click();
    URL.revokeObjectURL(url);
  });

  const pointer = $('#auto-pointer');
  const reduceMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  function movePointer(x, y, label) {
    pointer.hidden = false;
    pointer.querySelector('span').textContent = label;
    pointer.classList.toggle('flip-x', x + pointer.querySelector('span').offsetWidth + 30 > innerWidth);
    pointer.classList.toggle('flip-y', y + 60 > innerHeight);
    pointer.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  }
  async function pointAt(el, label) {
    const r = el.getBoundingClientRect();
    const outside = r.top < 78 || r.bottom > innerHeight - 108 || r.left < 0 || r.right > innerWidth;
    el.scrollIntoView({ block: outside ? 'center' : 'nearest', inline: 'nearest', behavior: 'instant' });
    pointer.classList.remove('pressing');
    if (pointer.hidden) movePointer(innerWidth * .5, innerHeight * .5, label);
    await sleep(50);
    if (state.stopFlag) return;
    const rect = el.getBoundingClientRect();
    const x = rect.left + Math.min(rect.width / 2, el.matches('label') ? 24 : 180);
    const y = rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) throw new Error('Не удалось прокрутить страницу до элемента.');
    movePointer(x, y, label);
    await sleep(reduceMotion() ? 100 : 265);
    if (!state.stopFlag) pointer.classList.add('pressing');
  }

  async function dragConnection(start, end, label, check) {
    function center(el) {
      const rect = el.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    function send(el, phase, { x, y }) {
      const opts = { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window,
        button: 0, buttons: ['up', 'cancel'].includes(phase) ? 0 : 1, pointerId: 1, pointerType: 'mouse', isPrimary: true };
      el.dispatchEvent(new PointerEvent('pointer' + phase, opts));
      if (phase !== 'cancel') el.dispatchEvent(new MouseEvent('mouse' + phase, opts));
    }
    const origin = center(start);
    let dest = center(end);
    pointer.style.transition = 'none';
    try {
      send(start, 'down', origin);
      if (dest.y < 76 || dest.y > innerHeight - 108) {
        end.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        await sleep(60);
        dest = center(end);
      }
      if (dest.y < 0 || dest.y >= innerHeight || dest.x < 0 || dest.x >= innerWidth) throw new Error('Вторая точка за пределами экрана.');
      for (let step = 1; step <= 10; step++) {
        check();
        const x = origin.x + (dest.x - origin.x) * step / 10;
        const y = origin.y + (dest.y - origin.y) * step / 10;
        if (!reduceMotion() || step === 10) movePointer(x, y, label);
        send(step === 10 ? end : start, 'move', { x, y });
        await sleep(24);
      }
      check();
      if (!end.isConnected || !start.isConnected) throw new Error('Карточки изменились во время соединения.');
      send(end, 'up', dest);
      await sleep(160);
    } catch (error) {
      send(start, 'cancel', origin);
      throw error;
    } finally { pointer.style.transition = ''; }
  }

  function findDropdownOptionElements(triggerEl, snap) {
    const popup = findOpenedPopup(triggerEl, snap.preOptions, snap.prePopups);
    const out = [];
    const seen = new Set();
    const add = (el) => {
      if (!el || seen.has(el) || !isVisible(el) || el.closest('#cdz-helper-root')) return;
      if (triggerEl && (el === triggerEl || triggerEl.contains(el))) return;
      const text = normSpace(el.innerText || el.textContent || '').replace(/^[○●◉◯•·✓✔]\s*/, '').trim();
      if (!text || text.length > 180 || DROPDOWN_PLACEHOLDER_RE.test(text) || FORBIDDEN_CLICK_RE.test(text)) return;
      seen.add(el);
      out.push({ el, text });
    };
    for (const node of document.querySelectorAll(OPTION_ITEM_SELECTOR)) {
      if (node.closest('#cdz-helper-root') || (triggerEl && triggerEl.contains(node))) continue;
      if (!isVisible(node) || snap.preOptions.has(node)) continue;
      const row = node.closest('label, [role="radio"], [role="option"], [role="menuitemradio"], [role="menuitem"], li, button') || node;
      add(row);
    }
    if (out.length > 0) return { popup, items: out };
    if (!popup) return { popup: null, items: [] };
    const rawItems = Array.from(
      popup.querySelectorAll(
        '[role="option"], [role="menuitem"], [role="menuitemradio"], [role="radio"], label, li, button, [class*="option" i], [class*="item" i]',
      ),
    ).filter((el) => isVisible(el));
    const leafItems = rawItems.filter(
      (outer) => !rawItems.some((inner) => inner !== outer && outer.contains(inner)),
    );
    for (const item of leafItems) add(item);
    if (out.length === 0) {
      const divs = Array.from(popup.querySelectorAll('div, span')).filter((el) => {
        if (!isVisible(el)) return false;
        const r = el.getBoundingClientRect();
        return r.height >= 20 && r.height <= 96 && r.width >= 40;
      });
      const leafDivs = divs.filter((outer) => !divs.some((inner) => inner !== outer && outer.contains(inner)));
      for (const item of leafDivs) add(item);
    }
    return { popup, items: out };
  }

  const autopilot = globalThis.CdzAutopilot.create({
    visible: isVisible, scan: scanCurrentDomLight, parseBlanks: parseBlankPairs,
    point: pointAt, drag: dragConnection, parseMatching: parseMatchingAnswer,
    pageText: collectExternalPageText,
    dropdownSnapshot: (el) => ({ preOptions: snapshotVisibleOptionNodes(el), prePopups: snapshotVisiblePopupMap(el) }),
    dropdownOptions: findDropdownOptionElements,
    closeDropdown: (el, popup, snap) => closePopupSafely(el, popup, snap?.preOptions),
    busy: () => state.busy || state.scrollRunning,
    stopped: () => state.stopFlag || isAgentPaused(),
    stop: () => { state.stopFlag = true; state.solveGen++; pointer.hidden = true; },
    config: async () => (await bgCall({ type: 'AI_GET_CONFIG' })).config,
    running: (running) => {
      state.scrollRunning = running;
      if (running) {
        resumeAgent();
        state.autoProof.clear();
        state.processedOutcomes.clear();
        setView('main');
        openPanel();
        showError('');
      } else {
        pointer.hidden = true;
        state.busy = false;
        scrollBtn.disabled = false;
        refreshWalkButton();
        schedulePostSubmitCheck();
      }
      statusBox.classList.toggle('idle', !running);
      scrollBtn.hidden = running;
      stopNowBtn.hidden = !running;
      for (const id of ['#btn-screen', '#btn-area', '#btn-text']) $(id).disabled = running;
      $('#btn-autopilot').querySelector('.btn-title').textContent = running ? 'Остановить автопрохождение' : 'Заполнить и пройти тест';
    },
    status: (text) => { statusBox.hidden = false; statusText.textContent = text; },
    error: (text) => { statusBox.hidden = true; showError(text); },
    solve: async () => {
      pointer.hidden = true;
      const result = await solveFullTask();
      if (!result && !state.stopFlag && errBox.textContent) throw new Error(errBox.textContent);
      return result;
    },
    verify: async (id) => (await bgCall({ type: 'API_RETRY', id, action_token: state.currentAnswer?.action_token || '' })).data,
    navigate: switchToTabAndWait,
    accept: (result) => {
      const meta = rememberSession(result, state.currentMeta || {});
      clearPageHints();
      renderResult(result, meta);
      if (state.settings.autoHints) state.lastScan = scanCurrentDomLight();
      showAutoHints(result, meta);
    },
    applied: (answer, proof) => { state.autoProof.set(answer.id, proof); renderTaskBar(); },
    invalidate: () => state.autoProof.clear(),
    checkResults: schedulePostSubmitCheck,
  });
  $('#btn-autopilot').addEventListener('click', () => autopilot.run().catch((error) => showError(error.message)));
  $('#btn-ai-options').addEventListener('click', () => bgCall({ type: 'OPEN_AI_OPTIONS' }).catch((error) => showError(error.message)));

  chrome.runtime.onMessage.addListener((message) => {
    if (!message?.type) return;
    if (message.type === 'OPEN_PANEL') {
      openPanel();
    } else if (message.type === 'TRIGGER_SOLVE_SCREEN') {
      if (isAgentPaused()) resumeAgent();
      solveFullTask();
    } else if (message.type === 'TRIGGER_SCROLL_ALL') {
      if (!state.scrollRunning && isAgentPaused()) resumeAgent();
      walkAllTasks();
    } else if (message.type === 'TRIGGER_AUTOPILOT') {
      autopilot.run().catch((error) => showError(error.message));
    } else if (message.type === 'TRIGGER_EXPORT_PDF') {
      exportPdf();
    } else if (message.type === 'TRIGGER_AREA_SELECT') {
      if (isAgentPaused()) resumeAgent();
      startAreaSelection();
    } else if (message.type === 'SOLVE_SELECTED_TEXT') {
      if (isAgentPaused()) resumeAgent();
      solvePageText(message.text || '');
    } else if (message.type === 'TG_REMOTE_CMD' && message.command) {
      executeTgCommand(message.command);
    } else if (message.type === 'SET_AUTO_HELPER_MODE') {
      applyMode(message.enabled ? 'auto' : 'normal');
    }
  });

  // Подгружаем сохранённые ответы и статус Telegram сразу при загрузке вкладки
  syncSettingsUi();
  renderPauseUi();
  loadTestSession();
  tgRefreshState();
})();
