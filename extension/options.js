const $ = (id) => document.getElementById(id);
const defaults = { deepseek: 'deepseek-flash', openrouter: 'openrouter/auto' };
function status(text, error = false) { $('status').textContent = text; $('status').dataset.error = String(error); }
async function call(type, extra = {}) {
  const result = await chrome.runtime.sendMessage({ type, ...extra });
  if (!result?.ok) throw new Error(result?.error || 'Нет ответа от расширения.');
  return result;
}
function values() {
  return { mode: $('mode').value, provider: $('provider').value, model: $('model').value, verifyModel: $('verify-model').value, apiKey: $('key').value, verifyBeforeFill: $('verify').checked, autoSubmit: $('auto-submit').checked, maxTasks: Number($('max-tasks').value), allowSharing: $('sharing').checked };
}
async function load() {
  const { config } = await call('AI_GET_CONFIG');
  $('mode').value = config.mode; $('provider').value = config.provider; $('model').value = config.model;
  $('verify-model').value = config.verifyModel; $('verify').checked = config.verifyBeforeFill;
  $('auto-submit').checked = config.autoSubmit; $('max-tasks').value = config.maxTasks;
  $('sharing').checked = config.allowSharing;
  $('key-status').textContent = config.hasKey ? 'Ключ выбранного провайдера сохранён. Оставьте поле пустым, чтобы сохранить его.' : 'Ключ выбранного провайдера пока не добавлен.';
}
$('provider').addEventListener('change', () => {
  $('model').value = defaults[$('provider').value]; $('key').value = '';
  $('key-status').textContent = 'Для нового провайдера используйте его собственный ключ. Сохранённые ключи других провайдеров не передаются ему.';
});
$('settings').addEventListener('submit', async (event) => {
  event.preventDefault();
  try { await call('AI_SAVE_CONFIG', { config: values() }); $('key').value = ''; await load(); status('Настройки сохранены.'); }
  catch (error) { status(error.message, true); }
});
$('test').addEventListener('click', async () => {
  $('test').disabled = true; status('Проверяю соединение одним запросом…');
  try {
    await call('AI_SAVE_CONFIG', { config: values() }); $('key').value = '';
    const { data } = await call('AI_TEST'); await load(); status(`Соединение работает: ${data.provider} / ${data.model}.`);
  } catch (error) { status(error.message, true); }
  finally { $('test').disabled = false; }
});
$('remove-key').addEventListener('click', async () => {
  try { await call('AI_SAVE_CONFIG', { config: { ...values(), apiKey: '', clearKey: true } }); $('key').value = ''; await load(); status('Ключ выбранного провайдера удалён.'); }
  catch (error) { status(error.message, true); }
});
$('clear-cache').addEventListener('click', async () => {
  if (!confirm('Удалить ответы и снимки из личной базы ИИ? История тестов в панели очищается отдельно.')) return;
  try { await call('AI_CLEAR_LOCAL'); status('Личная база ИИ очищена.'); } catch (error) { status(error.message, true); }
});
load().catch((error) => status(error.message, true));
