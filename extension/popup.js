const errNode = document.getElementById('err');
const autoToggle = document.getElementById('auto-helper-toggle');
const STORAGE_UI_PREFS = 'cdz_ui_prefs_v3';

chrome.storage.local.get([STORAGE_UI_PREFS], (res) => {
  const mode = res?.[STORAGE_UI_PREFS]?.settings?.mode;
  if (autoToggle) autoToggle.checked = mode === 'auto';
});

if (autoToggle) {
  autoToggle.addEventListener('change', async () => {
    const enabled = autoToggle.checked;
    const nextMode = enabled ? 'auto' : 'normal';
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'STORAGE_SET_UI_PREFS',
        prefs: { settings: { mode: nextMode } },
      });
      if (!res?.ok) throw new Error(res?.error || 'Не удалось сохранить режим');

      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id && tab.url && !tab.url.startsWith('chrome://') && !tab.url.startsWith('edge://') && !tab.url.startsWith('browser://')) {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['autopilot.js', 'matching.js', 'content.js'] }).catch(() => {});
        await chrome.tabs.sendMessage(tab.id, { type: 'SET_AUTO_HELPER_MODE', enabled }).catch(() => {});
      }
    } catch (err) {
      errNode.textContent = err?.message || 'Ошибка переключения режима.';
      errNode.hidden = false;
    }
  });
}

async function trigger(type) {
  errNode.hidden = true;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url || tab.url.startsWith('chrome://') || tab.url.startsWith('edge://') || tab.url.startsWith('browser://')) {
      throw new Error('Откройте страницу с заданием (например МЭШ или ЯКласс).');
    }
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['autopilot.js', 'matching.js', 'content.js'],
    });
    await chrome.tabs.sendMessage(tab.id, { type });
    window.close();
  } catch (err) {
    errNode.textContent = err?.message || 'Не удалось открыть панель на этой вкладке.';
    errNode.hidden = false;
  }
}

document.getElementById('btn-screen').addEventListener('click', () => trigger('TRIGGER_SOLVE_SCREEN'));
document.getElementById('btn-walk').addEventListener('click', () => trigger('TRIGGER_SCROLL_ALL'));
document.getElementById('btn-area').addEventListener('click', () => trigger('TRIGGER_AREA_SELECT'));
document.getElementById('btn-open').addEventListener('click', () => trigger('OPEN_PANEL'));

document.getElementById('btn-ai-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
document.getElementById('btn-autopilot').addEventListener('click', () => trigger('TRIGGER_AUTOPILOT'));
document.getElementById('btn-pdf').addEventListener('click', () => trigger('TRIGGER_EXPORT_PDF'));
