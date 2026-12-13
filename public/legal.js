(() => {
  const VERSION = '2026-12-13.1';
  const KEY = 'cdz-terms-ack-v1';
  try {
    if (localStorage.getItem('cdz-theme-v1') === 'dark') {
      document.documentElement.dataset.theme = 'dark';
    }
  } catch { /* Хранилище может быть недоступно. */ }

  if (!document.body.hasAttribute('data-legal-gate')) return;
  let accepted = false;
  try {
    accepted = JSON.parse(localStorage.getItem(KEY) || 'null')?.version === VERSION;
  } catch { /* В этом случае покажем окно повторно. */ }
  window.cdzLegalAccepted = () => accepted;
  if (accepted) return;

  const dialog = document.createElement('dialog');
  dialog.className = 'legal-dialog';
  dialog.setAttribute('aria-labelledby', 'legal-title');
  dialog.setAttribute('aria-describedby', 'legal-description');
  dialog.innerHTML = `
    <span class="legal-eyebrow">Перед использованием РешуЦДЗ</span>
    <h2 id="legal-title">Проверьте ответ перед сдачей</h2>
    <div id="legal-description">
      <p>ИИ может ошибаться. Вы самостоятельно проверяете решение и принимаете решение об использовании ответа и отправке работы. Сервис не гарантирует правильный ответ или определённую оценку.</p>
      <p>Текст и изображения заданий сохраняются на сервере и могут передаваться внешним ИИ-провайдерам. Подтверждённые решения используются в общей базе. Удалите из скриншота ФИО, оценки, контакты и другие личные сведения.</p>
    </div>
    <nav class="legal-dialog-links" aria-label="Документы сервиса">
      <a href="/terms" target="_blank" rel="noopener">Пользовательское соглашение ↗</a>
      <a href="/privacy" target="_blank" rel="noopener">Политика конфиденциальности ↗</a>
    </nav>
    <label class="legal-check"><input type="checkbox" id="legal-reviewed" />
      <span>Я ознакомился с политикой конфиденциальности и принимаю пользовательское соглашение.</span>
    </label>
    <button class="btn-primary" id="legal-confirm" type="button" disabled>Подтверждаю</button>
    <p class="legal-fineprint">Подтверждение сохраняется на этом устройстве. Оно не отменяет ваши права и обязанности администрации по закону и не заменяет отдельное согласие на обработку персональных данных.</p>
    <a class="legal-decline" href="about:blank">Не принимаю — выйти</a>`;
  document.body.append(dialog);
  const checkbox = dialog.querySelector('#legal-reviewed');
  const button = dialog.querySelector('#legal-confirm');
  checkbox.addEventListener('change', () => { button.disabled = !checkbox.checked; });
  dialog.addEventListener('cancel', (event) => event.preventDefault());
  button.addEventListener('click', () => {
    if (!checkbox.checked) return;
    accepted = true;
    try {
      localStorage.setItem(KEY, JSON.stringify({ version: VERSION, acknowledgedAt: new Date().toISOString() }));
    } catch { /* Подтверждение действует до закрытия страницы. */ }
    dialog.close();
    dialog.remove();
  });
  dialog.showModal();
})();
