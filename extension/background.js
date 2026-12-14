const API_BASE = 'https://cdzgive.click';
importScripts('ai-client.js');
importScripts('report-data.js');
const privateStorageReady = chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });

const STORAGE_SESSIONS_V3 = 'cdz_sessions_v3';
const STORAGE_SESSIONS_LEGACY = 'cdz_sessions_v2';
const STORAGE_UI_PREFS = 'cdz_ui_prefs_v3';
const STORAGE_TG_AUTH = 'cdz_tg_auth_v1';
const STORAGE_TG_PENDING = 'cdz_tg_pending_v1';
const STORAGE_SHEET_KEYS = 'cdz_sheet_keys_v1';

async function ensureContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['autopilot.js', 'matching.js', 'content.js'],
    });
  } catch (err) {
    console.warn('[cdz-ext] cannot inject into tab:', err?.message || err);
  }
}

async function sendToTab(tabId, message) {
  await ensureContentScript(tabId);
  return chrome.tabs.sendMessage(tabId, message);
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'cdz-solve-selection',
      title: 'Разобрать в РешуЦДЗ',
      contexts: ['selection'],
    });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'cdz-solve-selection' || !tab?.id) return;
  const text = (info.selectionText || '').trim();
  if (!text) return;
  try {
    await sendToTab(tab.id, { type: 'SOLVE_SELECTED_TEXT', text });
  } catch (err) {
    console.warn('[cdz-ext] context menu error:', err?.message || err);
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'solve-screen') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  try {
    await sendToTab(tab.id, { type: 'TRIGGER_SOLVE_SCREEN' });
  } catch (err) {
    console.warn('[cdz-ext] command error:', err?.message || err);
  }
});

async function apiJson(path, method = 'GET', body = null, extraHeaders = {}) {
  if (!(await CdzAI.sharingAllowed())) {
    throw new Error('Включён личный режим. Передачу данных сайту и Telegram можно отдельно разрешить в «Ключи и модели».');
  }
  const opts = {
    method,
    headers: { ...extraHeaders },
  };
  if (body !== null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const resp = await fetch(`${API_BASE}${path}`, opts);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const err = new Error(data.error || `Ошибка сервера (${resp.status})`);
    err.status = resp.status;
    err.code = data.code || '';
    throw err;
  }
  return data;
}

let captureQueue = Promise.resolve();
let lastCaptureAt = 0;

function captureTabThrottled(windowId, tabId) {
  const job = captureQueue.then(async () => {
    const ensureActive = async () => {
      const [active] = await chrome.tabs.query({ windowId, active: true });
      if (tabId == null || active?.id !== tabId) throw new Error('Вкладка с заданием больше не активна. Снимок отменён.');
    };
    const elapsed = Date.now() - lastCaptureAt;
    if (elapsed < 560) {
      await new Promise((r) => setTimeout(r, 560 - elapsed));
    }
    try {
      await ensureActive();
      const dataUrl = await chrome.tabs.captureVisibleTab(windowId, {
        format: 'jpeg',
        quality: 86,
      });
      await ensureActive();
      lastCaptureAt = Date.now();
      return dataUrl;
    } catch (err) {
      const msg = err?.message || '';
      if (msg.includes('MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND')) {
        await new Promise((r) => setTimeout(r, 650));
        await ensureActive();
        const dataUrl = await chrome.tabs.captureVisibleTab(windowId, {
          format: 'jpeg',
          quality: 86,
        });
        await ensureActive();
        lastCaptureAt = Date.now();
        return dataUrl;
      }
      throw err;
    }
  });
  captureQueue = job.catch(() => {});
  return job;
}

let storageQueue = Promise.resolve();
function withStorageLock(fn) {
  const job = storageQueue.then(() => fn());
  storageQueue = job.catch(() => {});
  return job;
}

function sGet(keys) {
  return new Promise((resolve) => {
    chrome.storage.local.get(keys, (res) => resolve(res || {}));
  });
}

function sSet(obj) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.set(obj, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve();
      }
    });
  });
}

function sRemove(keys) {
  return new Promise((resolve) => {
    chrome.storage.local.remove(keys, () => resolve());
  });
}

function trimSessionsMap(all, limit = 20) {
  const sortedKeys = Object.keys(all).sort(
    (a, b) => (all[b]?.updatedAt || 0) - (all[a]?.updatedAt || 0),
  );
  for (const stale of sortedKeys.slice(limit)) {
    delete all[stale];
  }
}

function summarizeSessions(all, sheetsMap = {}) {
  return Object.keys(all)
    .sort((a, b) => (all[b]?.updatedAt || 0) - (all[a]?.updatedAt || 0))
    .slice(0, 12)
    .map((key) => {
      const e = all[key] || {};
      const sh = sheetsMap[key] || null;
      return {
        testKey: key,
        title: e.title || 'Тест МЭШ',
        count: Array.isArray(e.items) ? e.items.length : 0,
        updatedAt: e.updatedAt || 0,
        perfectVerified: Boolean(e.perfectVerified),
        sheetCode: sh?.code || e.sheetCode || '',
        sheetUrl: sh?.url || e.sheetUrl || '',
      };
    });
}

const SUPPORTED_TAB_PATTERNS = [
  '*://*.mos.ru/*',
  '*://*.yaklass.ru/*',
  '*://*.uchi.ru/*',
  '*://*.resh.edu.ru/*',
  '*://*.sdamgia.ru/*',
  '*://*.foxford.ru/*',
];

let bgTgPollTimer = null;
let bgTgPollInFlight = false;
const bgTgSeenCmdIds = new Set();
let bgLastTabId = null;
let bgLastTabStatus = {
  page_title: '',
  mode: 'normal',
  active_task: null,
  total_tasks: 0,
  solved_count: 0,
  busy: false,
  sheet_code: '',
  has_task: false,
  updated_at: 0,
};

function stopBgTgPoller() {
  if (bgTgPollTimer) {
    clearTimeout(bgTgPollTimer);
    bgTgPollTimer = null;
  }
}

async function findTargetCdzTab() {
  if (bgLastTabId != null && Date.now() - (bgLastTabStatus.updated_at || 0) < 45000) {
    try {
      const tab = await chrome.tabs.get(bgLastTabId);
      if (tab?.id && tab.url && !tab.url.startsWith('chrome://') && !tab.url.startsWith('chrome-extension://')) {
        return tab;
      }
    } catch {
      bgLastTabId = null;
    }
  }
  const focused = await chrome.tabs
    .query({ active: true, lastFocusedWindow: true, url: SUPPORTED_TAB_PATTERNS })
    .catch(() => []);
  if (focused?.[0]?.id) return focused[0];

  const tabs = await chrome.tabs.query({ url: SUPPORTED_TAB_PATTERNS }).catch(() => []);
  if (!tabs || tabs.length === 0) return null;
  return (
    tabs.find((t) => t.active) ||
    tabs.find((t) => /uchebnik\.mos\.ru|school\.mos\.ru/i.test(t.url || '')) ||
    tabs[0]
  );
}

async function pushBgNotice(sessionSecret, question, answer) {
  if (!sessionSecret) return;
  await apiJson(
    '/api/ext/push',
    'POST',
    {
      kind: 'notice',
      question,
      answer,
      total_tasks: bgLastTabStatus.total_tasks || 0,
      busy: Boolean(bgLastTabStatus.busy),
      sheet_code: bgLastTabStatus.sheet_code || '',
    },
    { 'X-CDZ-Session': sessionSecret },
  ).catch(() => {});
}

async function dispatchBgTgCommand(sessionSecret, cmd) {
  if (!cmd || bgTgSeenCmdIds.has(cmd.id)) return;
  bgTgSeenCmdIds.add(cmd.id);
  if (bgTgSeenCmdIds.size > 200) {
    const first = bgTgSeenCmdIds.values().next().value;
    bgTgSeenCmdIds.delete(first);
  }

  const tab = await findTargetCdzTab();
  if (!tab?.id) {
    await pushBgNotice(
      sessionSecret,
      '⚠️ Нет открытой вкладки с тестом МЭШ',
      'Откройте задание на МЭШ (uchebnik.mos.ru) в браузере и повторите команду.',
    );
    return;
  }

  try {
    await sendToTab(tab.id, { type: 'TG_REMOTE_CMD', command: cmd });
  } catch {
    await pushBgNotice(
      sessionSecret,
      '⚠️ Вкладка с заданием не отвечает',
      'Переключитесь на вкладку с тестом, обновите её (F5) и повторите команду.',
    );
  }
}

function scheduleBgTgPoll(delayMs = 2500) {
  stopBgTgPoller();
  bgTgPollTimer = setTimeout(bgTgPollOnce, delayMs);
}

async function bgTgPollOnce() {
  bgTgPollTimer = null;
  if (bgTgPollInFlight) {
    scheduleBgTgPoll(2500);
    return;
  }
  bgTgPollInFlight = true;
  let shouldContinue = false;
  try {
    const res = await sGet([STORAGE_TG_AUTH]);
    const auth = res[STORAGE_TG_AUTH];
    if (!auth?.sessionSecret) {
      return;
    }
    shouldContinue = true;
    const isFresh = Date.now() - (bgLastTabStatus.updated_at || 0) <= 18000;
    const pollPayload = isFresh
      ? {
          page_title: bgLastTabStatus.page_title || '',
          mode: bgLastTabStatus.mode || 'normal',
          active_task: bgLastTabStatus.active_task ?? null,
          total_tasks: bgLastTabStatus.total_tasks || 0,
          solved_count: bgLastTabStatus.solved_count || 0,
          busy: Boolean(bgLastTabStatus.busy),
          sheet_code: bgLastTabStatus.sheet_code || '',
        }
      : {
          page_title: '',
          mode: bgLastTabStatus.mode || 'normal',
          active_task: null,
          total_tasks: 0,
          solved_count: 0,
          busy: false,
          sheet_code: '',
        };

    const data = await apiJson('/api/ext/poll', 'POST', pollPayload, {
      'X-CDZ-Session': auth.sessionSecret,
    });
    const cmds = Array.isArray(data?.commands) ? data.commands : [];
    for (const cmd of cmds) {
      await dispatchBgTgCommand(auth.sessionSecret, cmd);
    }
  } catch (err) {
    if (err?.status === 401) {
      await sRemove([STORAGE_TG_AUTH]);
      shouldContinue = false;
    }
  } finally {
    bgTgPollInFlight = false;
    if (shouldContinue) {
      scheduleBgTgPoll(2500);
    } else {
      stopBgTgPoller();
    }
  }
}

async function startBgTgPoller(delayMs = 400) {
  const res = await sGet([STORAGE_TG_AUTH]);
  if (!res[STORAGE_TG_AUTH]?.sessionSecret) {
    stopBgTgPoller();
    return;
  }
  if (!bgTgPollTimer && !bgTgPollInFlight) {
    scheduleBgTgPoll(delayMs);
  }
}

chrome.runtime.onStartup.addListener(() => {
  startBgTgPoller(800).catch(() => {});
});
startBgTgPoller(800).catch(() => {});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    await privateStorageReady;
    switch (message?.type) {
      case 'REPORT_CREATE': {
        return withStorageLock(async () => {
          const report = CdzReportData.prepare(message.report);
          const key = 'cdz_pdf_reports_v1';
          const saved = (await chrome.storage.session.get(key))[key] || {};
          const recent = Object.entries(saved).filter(([, value]) => Date.now() - value.createdAt < 3600000).sort((a, b) => b[1].createdAt - a[1].createdAt).slice(0, 1);
          const id = crypto.randomUUID();
          await chrome.storage.session.set({ [key]: { ...Object.fromEntries(recent), [id]: report } });
          await chrome.tabs.create({ url: chrome.runtime.getURL('report.html') + '?id=' + id });
          return { ok: true };
        });
      }
      case 'REPORT_GET': {
        if (!CdzAI.isTrusted(sender)) throw new Error('Предпросмотр доступен только на странице расширения.');
        if (!/^[a-f0-9-]{36}$/.test(String(message.id || ''))) throw new Error('Некорректная ссылка предпросмотра.');
        const key = 'cdz_pdf_reports_v1';
        const reports = (await chrome.storage.session.get(key))[key] || {};
        const report = reports[message.id];
        if (!report || Date.now() - report.createdAt >= 3600000) throw new Error('Предпросмотр устарел. Создайте PDF заново из панели.');
        return { ok: true, report };
      }
      case 'AI_GET_CONFIG':
        return { ok: true, config: await CdzAI.publicConfig() };
      case 'AI_SAVE_CONFIG':
        return { ok: true, config: await CdzAI.saveConfig(message.config || {}, sender) };
      case 'AI_TEST':
        if (!CdzAI.isTrusted(sender)) throw new Error('Проверка ключа доступна в настройках расширения.');
        return { ok: true, data: await CdzAI.test() };
      case 'AI_CLEAR_LOCAL':
        if (!CdzAI.isTrusted(sender)) throw new Error('Откройте настройки расширения.');
        await CdzAI.clearLocal();
        return { ok: true };
      case 'OPEN_AI_OPTIONS':
        await chrome.runtime.openOptionsPage();
        return { ok: true };
      case 'CAPTURE_TAB': {
        const windowId = sender?.tab?.windowId ?? chrome.windows.WINDOW_ID_CURRENT;
        try {
          const dataUrl = await captureTabThrottled(windowId, sender?.tab?.id);
          return { ok: true, dataUrl };
        } catch (err) {
          const msg = err?.message || '';
          if (/all_urls|activeTab|permission/i.test(msg)) {
            throw new Error(
              'Нет разрешения на снимок экрана. Откройте chrome://extensions и нажмите ↻ у «РешуЦДЗ» (версия 1.4.3), затем F5 на странице.',
            );
          }
          throw err;
        }
      }

      case 'API_SOLVE': {
        if ((await CdzAI.config()).mode === 'byok') {
          return { ok: true, data: await CdzAI.solve(message.payload || {}) };
        }
        const data = await apiJson('/api/solve', 'POST', message.payload || {});
        return { ok: true, data };
      }

      case 'API_FEEDBACK': {
        const local = await CdzAI.feedback(message.id, Boolean(message.helpful));
        if (local) return { ok: true, data: local };
        if ((await CdzAI.config()).mode === 'byok') throw new Error('Ответ из прежней серверной базы. Решите задание своим ключом для сохранения в личную базу.');
        const data = await apiJson('/api/feedback', 'POST', {
          id: message.id,
          helpful: Boolean(message.helpful),
          action_token: message.action_token || '',
        });
        return { ok: true, data };
      }

      case 'API_RETRY': {
        if ((await CdzAI.config()).mode === 'byok') {
          return { ok: true, data: await CdzAI.solve({}, { retryId: message.id, verify: true }) };
        }
        const data = await apiJson('/api/retry', 'POST', {
          id: message.id,
          action_token: message.action_token || '',
        });
        return { ok: true, data };
      }

      case 'API_META': {
        const config = await CdzAI.publicConfig();
        if (config.mode === 'byok') return { ok: true, data: { ai_ready: config.hasKey, daily_limit: null, remaining_limit: null, local: true, provider: config.provider } };
        const data = await apiJson('/api/meta', 'GET');
        return { ok: true, data };
      }

      case 'STORAGE_LOAD_TEST': {
        return withStorageLock(async () => {
          const testKey = String(message.testKey || '').trim();
          const legacyKey = String(message.legacyKey || '').trim();
          const res = await sGet([
            STORAGE_SESSIONS_V3,
            STORAGE_SESSIONS_LEGACY,
            STORAGE_SHEET_KEYS,
          ]);
          const allV3 = { ...(res[STORAGE_SESSIONS_V3] || {}) };
          const allLegacy = res[STORAGE_SESSIONS_LEGACY] || {};
          const sheetKeys = res[STORAGE_SHEET_KEYS] || {};

          let migrated = false;
          for (const candidateKey of [testKey, legacyKey].filter(Boolean)) {
            const old = allLegacy[candidateKey];
            if (old && Array.isArray(old.items) && old.items.length > 0 && !allV3[testKey]) {
              allV3[testKey] = {
                updatedAt: old.updatedAt || Date.now(),
                title: 'Тест МЭШ',
                items: old.items,
              };
              migrated = true;
            }
          }
          if (migrated) {
            trimSessionsMap(allV3);
            await sSet({ [STORAGE_SESSIONS_V3]: allV3 }).catch(() => {});
          }

          const entry = testKey ? allV3[testKey] || null : null;
          const sheetMeta = testKey && sheetKeys[testKey]
            ? {
                code: sheetKeys[testKey].code,
                url: sheetKeys[testKey].url,
                txtUrl: sheetKeys[testKey].txtUrl,
              }
            : null;
          return {
            ok: true,
            entry,
            sheet: sheetMeta,
            allTestsSummary: summarizeSessions(allV3, sheetKeys),
          };
        });
      }

      case 'STORAGE_SAVE_TEST': {
        return withStorageLock(async () => {
          const testKey = String(message.testKey || '').trim();
          if (!testKey) return { ok: false, error: 'Не задан ключ теста' };
          const res = await sGet([STORAGE_SESSIONS_V3, STORAGE_SHEET_KEYS]);
          const allV3 = { ...(res[STORAGE_SESSIONS_V3] || {}) };
          const sheetKeys = res[STORAGE_SHEET_KEYS] || {};

          const rawItems = Array.isArray(message.items) ? message.items.slice(0, 100) : [];
          if (rawItems.length === 0 && !message.allowEmpty) {
            return { ok: true, allTestsSummary: summarizeSessions(allV3, sheetKeys) };
          }

          const prev = allV3[testKey] || {};
          allV3[testKey] = {
            updatedAt: Date.now(),
            title: String(message.title || prev.title || 'Тест МЭШ').slice(0, 160),
            perfectVerified: Boolean(message.perfectVerified ?? prev.perfectVerified),
            sheetCode: message.sheetCode !== undefined ? message.sheetCode : (prev.sheetCode || ''),
            sheetUrl: message.sheetUrl !== undefined ? message.sheetUrl : (prev.sheetUrl || ''),
            items: rawItems,
          };
          trimSessionsMap(allV3);

          try {
            await sSet({ [STORAGE_SESSIONS_V3]: allV3 });
          } catch {
            allV3[testKey].items = rawItems.map((it) => ({ ...it, previewImg: null }));
            try {
              await sSet({ [STORAGE_SESSIONS_V3]: allV3 });
            } catch {
              allV3[testKey].items = rawItems.map((it) => ({
                ...it,
                previewImg: null,
                cardThumbs: [],
              }));
              await sSet({ [STORAGE_SESSIONS_V3]: allV3 }).catch(() => {});
            }
          }

          return {
            ok: true,
            allTestsSummary: summarizeSessions(allV3, sheetKeys),
          };
        });
      }

      case 'STORAGE_DELETE_TEST': {
        return withStorageLock(async () => {
          const testKey = String(message.testKey || '').trim();
          if (!testKey) return { ok: true };
          const res = await sGet([
            STORAGE_SESSIONS_V3,
            STORAGE_SESSIONS_LEGACY,
            STORAGE_SHEET_KEYS,
          ]);
          const allV3 = { ...(res[STORAGE_SESSIONS_V3] || {}) };
          const allLegacy = { ...(res[STORAGE_SESSIONS_LEGACY] || {}) };
          const sheetKeys = res[STORAGE_SHEET_KEYS] || {};
          delete allV3[testKey];
          delete allLegacy[testKey];
          await sSet({
            [STORAGE_SESSIONS_V3]: allV3,
            [STORAGE_SESSIONS_LEGACY]: allLegacy,
          }).catch(() => {});
          return {
            ok: true,
            allTestsSummary: summarizeSessions(allV3, sheetKeys),
          };
        });
      }

      case 'STORAGE_GET_UI_PREFS': {
        const res = await sGet([STORAGE_UI_PREFS, 'cdz_ext_theme']);
        const prefs = res[STORAGE_UI_PREFS] || {};
        if (prefs.dark === undefined && res.cdz_ext_theme) {
          prefs.dark = res.cdz_ext_theme === 'dark';
        }
        return { ok: true, prefs };
      }

      case 'STORAGE_SET_UI_PREFS': {
        return withStorageLock(async () => {
          const res = await sGet([STORAGE_UI_PREFS]);
          const previous = res[STORAGE_UI_PREFS] || {};
          const next = { ...previous, ...(message.prefs || {}), settings: { ...(previous.settings || {}), ...(message.prefs?.settings || {}) } };
          await sSet({ [STORAGE_UI_PREFS]: next });
          return { ok: true, prefs: next };
        });
      }

      case 'API_SHEET_SYNC': {
        return withStorageLock(async () => {
          const testKey = String(message.testKey || '').trim();
          const res = await sGet([STORAGE_SHEET_KEYS, STORAGE_TG_AUTH, STORAGE_SESSIONS_V3]);
          const sheetKeys = { ...(res[STORAGE_SHEET_KEYS] || {}) };
          const auth = res[STORAGE_TG_AUTH] || {};
          const existing = testKey ? sheetKeys[testKey] : null;
          const payload = { ...(message.payload || {}) };

          const headers = {};
          if (auth.sessionSecret) {
            headers['X-CDZ-Session'] = auth.sessionSecret;
          }
          if (existing?.code && existing?.writeKey) {
            payload.code = existing.code;
            headers['X-CDZ-Write-Key'] = existing.writeKey;
          } else {
            delete payload.code;
          }

          let data;
          try {
            data = await apiJson('/api/sheet', 'POST', payload, headers);
          } catch (err) {
            if ((err.status === 403 || err.status === 404) && payload.code) {
              delete payload.code;
              delete headers['X-CDZ-Write-Key'];
              data = await apiJson('/api/sheet', 'POST', payload, headers);
            } else {
              throw err;
            }
          }

          if (testKey) {
            const writeKey = data.write_key || existing?.writeKey || '';
            sheetKeys[testKey] = {
              code: data.code,
              writeKey,
              url: data.url,
              txtUrl: data.txt_url,
              updatedAt: Date.now(),
            };
            const skeys = Object.keys(sheetKeys).sort(
              (a, b) => (sheetKeys[b]?.updatedAt || 0) - (sheetKeys[a]?.updatedAt || 0),
            );
            for (const stale of skeys.slice(25)) {
              delete sheetKeys[stale];
            }
            const allV3 = { ...(res[STORAGE_SESSIONS_V3] || {}) };
            if (allV3[testKey]) {
              allV3[testKey].sheetCode = data.code;
              allV3[testKey].sheetUrl = data.url;
            }
            await sSet({
              [STORAGE_SHEET_KEYS]: sheetKeys,
              [STORAGE_SESSIONS_V3]: allV3,
            }).catch(() => {});
          }

          return {
            ok: true,
            code: data.code,
            url: data.url,
            txt_url: data.txt_url,
            expires_at: data.expires_at,
            count: data.count,
          };
        });
      }

      case 'API_SHEET_DELETE': {
        return withStorageLock(async () => {
          const testKey = String(message.testKey || '').trim();
          const res = await sGet([STORAGE_SHEET_KEYS, STORAGE_SESSIONS_V3]);
          const sheetKeys = { ...(res[STORAGE_SHEET_KEYS] || {}) };
          const allV3 = { ...(res[STORAGE_SESSIONS_V3] || {}) };
          const existing = testKey ? sheetKeys[testKey] : null;
          const code = message.code || existing?.code;
          if (code && existing?.writeKey) {
            await apiJson(`/api/sheet/${encodeURIComponent(code)}`, 'DELETE', null, {
              'X-CDZ-Write-Key': existing.writeKey,
            });
          }
          if (testKey) {
            delete sheetKeys[testKey];
            if (allV3[testKey]) {
              allV3[testKey].sheetCode = '';
              allV3[testKey].sheetUrl = '';
            }
            await sSet({
              [STORAGE_SHEET_KEYS]: sheetKeys,
              [STORAGE_SESSIONS_V3]: allV3,
            }).catch(() => {});
          }
          return { ok: true };
        });
      }

      case 'TG_GET_STATE': {
        const res = await sGet([STORAGE_TG_AUTH, STORAGE_TG_PENDING]);
        const auth = res[STORAGE_TG_AUTH];
        const pending = res[STORAGE_TG_PENDING];
        const validPending = pending && Date.now() - (pending.createdAt || 0) < 600000;
        if (auth?.sessionSecret) {
          startBgTgPoller(500).catch(() => {});
        }
        return {
          ok: true,
          paired: Boolean(auth?.sessionSecret),
          tgUsername: auth?.tgUsername || '',
          pending: Boolean(validPending),
          deepLink: validPending ? pending.deepLink : '',
        };
      }

      case 'TG_PAIR_START': {
        const data = await apiJson('/api/ext/pair/start', 'POST', {});
        await sSet({
          [STORAGE_TG_PENDING]: {
            pairCode: data.pair_code,
            claimToken: data.claim_token,
            deepLink: data.deep_link,
            createdAt: Date.now(),
          },
        });
        if (data.deep_link && data.deep_link.startsWith('https://t.me/')) {
          await chrome.tabs.create({ url: data.deep_link });
        }
        return {
          ok: true,
          pending: true,
          deepLink: data.deep_link,
        };
      }

      case 'TG_PAIR_CLAIM': {
        const res = await sGet([STORAGE_TG_PENDING]);
        const pending = res[STORAGE_TG_PENDING];
        if (!pending?.pairCode || !pending?.claimToken) {
          return { ok: true, paired: false, expired: true };
        }
        if (Date.now() - (pending.createdAt || 0) > 600000) {
          await sRemove([STORAGE_TG_PENDING]);
          return { ok: true, paired: false, expired: true };
        }
        try {
          const data = await apiJson('/api/ext/pair/claim', 'POST', {
            pair_code: pending.pairCode,
            claim_token: pending.claimToken,
          });
          if (data.paired && data.session_secret) {
            await sSet({
              [STORAGE_TG_AUTH]: {
                sessionSecret: data.session_secret,
                tgUsername: data.tg_username || '',
                pairedAt: Date.now(),
              },
            });
            await sRemove([STORAGE_TG_PENDING]);
            startBgTgPoller(350).catch(() => {});
            return {
              ok: true,
              paired: true,
              tgUsername: data.tg_username || '',
            };
          }
          return { ok: true, paired: false };
        } catch (err) {
          if (err.status === 410 || err.status === 403) {
            await sRemove([STORAGE_TG_PENDING]);
            return { ok: true, paired: false, expired: true };
          }
          throw err;
        }
      }

      case 'TG_REPORT_STATUS': {
        if (sender?.tab?.id) {
          bgLastTabId = sender.tab.id;
        }
        const p = message.payload || {};
        bgLastTabStatus = {
          page_title: String(p.page_title || ''),
          mode: String(p.mode || 'normal'),
          active_task: p.active_task ?? null,
          total_tasks: Number(p.total_tasks || 0),
          solved_count: Number(p.solved_count || 0),
          busy: Boolean(p.busy),
          sheet_code: String(p.sheet_code || ''),
          has_task: Boolean(p.has_task),
          updated_at: Date.now(),
        };
        const authRes = await sGet([STORAGE_TG_AUTH]);
        const paired = Boolean(authRes[STORAGE_TG_AUTH]?.sessionSecret);
        if (paired) {
          startBgTgPoller(400).catch(() => {});
        } else {
          stopBgTgPoller();
        }
        return { ok: true, paired };
      }

      case 'TG_POLL': {
        if (sender?.tab?.id) {
          bgLastTabId = sender.tab.id;
        }
        const p = message.payload || {};
        bgLastTabStatus = {
          page_title: String(p.page_title || ''),
          mode: String(p.mode || 'normal'),
          active_task: p.active_task ?? null,
          total_tasks: Number(p.total_tasks || 0),
          solved_count: Number(p.solved_count || 0),
          busy: Boolean(p.busy),
          sheet_code: String(p.sheet_code || ''),
          has_task: Boolean(p.has_task),
          updated_at: Date.now(),
        };
        const res = await sGet([STORAGE_TG_AUTH]);
        const auth = res[STORAGE_TG_AUTH];
        if (!auth?.sessionSecret) {
          stopBgTgPoller();
          return { ok: true, paired: false, commands: [] };
        }
        startBgTgPoller(400).catch(() => {});
        return { ok: true, paired: true, commands: [] };
      }

      case 'TG_PUSH': {
        const res = await sGet([STORAGE_TG_AUTH]);
        const auth = res[STORAGE_TG_AUTH];
        if (!auth?.sessionSecret) {
          return { ok: false, error: 'Telegram не привязан' };
        }
        try {
          const data = await apiJson('/api/ext/push', 'POST', message.payload || {}, {
            'X-CDZ-Session': auth.sessionSecret,
          });
          return { ok: true, data };
        } catch (err) {
          if (err.status === 401) {
            await sRemove([STORAGE_TG_AUTH]);
          }
          throw err;
        }
      }

      case 'TG_UNLINK': {
        stopBgTgPoller();
        const res = await sGet([STORAGE_TG_AUTH]);
        const auth = res[STORAGE_TG_AUTH];
        if (auth?.sessionSecret) {
          await apiJson('/api/ext/unlink', 'POST', {}, {
            'X-CDZ-Session': auth.sessionSecret,
          }).catch(() => {});
        }
        await sRemove([STORAGE_TG_AUTH, STORAGE_TG_PENDING]);
        return { ok: true };
      }

      case 'OPEN_URL': {
        const url = String(message.url || '');
        if (url.startsWith(`${API_BASE}/`) || url === API_BASE || url.startsWith('https://t.me/')) {
          await chrome.tabs.create({ url });
          return { ok: true };
        }
        return { ok: false, error: 'Недопустимая ссылка' };
      }

      default:
        return { ok: false, error: 'Неизвестная команда' };
    }
  })()
    .then(sendResponse)
    .catch((err) => {
      sendResponse({ ok: false, error: err?.message || 'Ошибка сети' });
    });

  return true;
});
