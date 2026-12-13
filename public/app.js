const $ = (selector) => document.querySelector(selector);

const HISTORY_KEY = 'cdz-history-v2';
const THEME_KEY = 'cdz-theme-v1';
const AUTO_SOLVE_KEY = 'cdz-auto-solve-v1';
const MAX_IMAGE_SIDE = 1280;

const numberFmt = new Intl.NumberFormat('ru-RU');
const secFmt = new Intl.NumberFormat('ru-RU', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

const state = {
  images: [], // [{ id, dataUrl, name }]
  busy: false,
  timerInterval: null,
  history: [],
  undoHistory: null,
  dailyLimit: null,
  remainingLimit: null,
  batchResults: [], // [{ uid, dataUrl, status, result?, error? }]
  currentAnswer: null,
};

let seqId = 1;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderMath(root) {
  if (!root || !window.renderMathInElement) return;
  try {
    window.renderMathInElement(root, {
      delimiters: [
        { left: '$$', right: '$$', display: true },
        { left: '$', right: '$', display: false },
      ],
      throwOnError: false,
    });
  } catch {
    /* игнорируем сбои парсинга неполных формул */
  }
}

// --- Тема и уведомления ----------------------------------------------------

function applyTheme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = dark ? '#0B1120' : '#F6F8FB';
  const btn = $('#theme-toggle');
  if (btn) btn.setAttribute('aria-pressed', String(dark));
}

function initTheme() {
  const isDark = document.documentElement.dataset.theme === 'dark';
  applyTheme(isDark);
  $('#theme-toggle')?.addEventListener('click', () => {
    const nextDark = document.documentElement.dataset.theme !== 'dark';
    applyTheme(nextDark);
    try {
      localStorage.setItem(THEME_KEY, nextDark ? 'dark' : 'light');
    } catch {
      /* приватный режим */
    }
  });
}

let toastTimer = null;
function toast(message, { undo = false } = {}) {
  const node = $('#toast');
  const msgNode = $('#toast-message');
  const undoBtn = $('#toast-undo');

  msgNode.textContent = message;
  undoBtn.hidden = !undo;
  node.hidden = false;
  requestAnimationFrame(() => node.classList.add('is-visible'));

  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.classList.remove('is-visible');
    setTimeout(() => {
      node.hidden = true;
      state.undoHistory = null;
    }, 180);
  }, undo ? 5000 : 2500);
}

function showError(message) {
  const node = $('#error');
  node.textContent = message;
  node.hidden = !message;
}

function updateQuotaUi() {
  const text =
    state.dailyLimit != null && state.remainingLimit != null
      ? `Из базы безлимитно · осталось ${numberFmt.format(state.remainingLimit)} из ${numberFmt.format(state.dailyLimit)} решений ИИ на сегодня`
      : '';
  ['#quota-image', '#quota-text'].forEach((selector) => {
    const node = $(selector);
    if (node) node.textContent = text;
  });
}

function setBusy(busy, baseLabel, loaderSelector, textNodeSelector) {
  state.busy = busy;

  ['#loader', '#loader-text-pane'].forEach((selector) => {
    const node = $(selector);
    if (node) node.hidden = true;
  });

  const imgBtn = $('#solve-image');
  const textBtn = $('#solve-text');
  imgBtn.disabled = busy || state.images.length === 0;
  textBtn.disabled = busy;

  clearInterval(state.timerInterval);
  state.timerInterval = null;

  if (!busy) return;

  if (loaderSelector) {
    const loader = $(loaderSelector);
    if (loader) loader.hidden = false;
  }

  const startedAt = performance.now();
  const labelNode = textNodeSelector ? $(textNodeSelector) : null;
  if (labelNode) {
    labelNode.textContent = baseLabel;
    state.timerInterval = setInterval(() => {
      const elapsed = (performance.now() - startedAt) / 1000;
      labelNode.textContent = `${baseLabel} ${secFmt.format(elapsed)}\u00a0с`;
    }, 200);
  }
}

// --- Работа с изображениями и пакетной очередью ----------------------------

async function prepareImage(file) {
  if (!file.type.startsWith('image/')) {
    throw new Error('Выберите изображение в формате PNG, JPG или WEBP.');
  }
  if (file.size > 25 * 1024 * 1024) {
    throw new Error('Файл больше 25\u00a0МБ — сделайте скриншот поменьше.');
  }

  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && file.size <= 300 * 1024) {
      bitmap.close?.();
      return await readAsDataUrl(file);
    }

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    return canvas.toDataURL('image/jpeg', 0.85);
  } catch {
    return await readAsDataUrl(file);
  }
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Не удалось прочитать файл изображения.'));
    reader.readAsDataURL(file);
  });
}

function syncImageWorkspace() {
  const count = state.images.length;
  const preview = $('#preview');
  const dropInner = $('#drop-inner');
  const tools = $('#image-tools');
  const queue = $('#batch-queue');
  const solveBtn = $('#solve-image');

  if (count === 0) {
    preview.removeAttribute('src');
    preview.hidden = true;
    dropInner.hidden = false;
    tools.hidden = true;
    queue.hidden = true;
    solveBtn.disabled = true;
    solveBtn.textContent = 'Решить задание';
    return;
  }

  if (count === 1) {
    preview.src = state.images[0].dataUrl;
    preview.hidden = false;
    dropInner.hidden = true;
    tools.hidden = false;
    queue.hidden = true;
    solveBtn.disabled = state.busy;
    solveBtn.textContent = 'Решить задание';
    return;
  }

  preview.removeAttribute('src');
  preview.hidden = true;
  dropInner.hidden = false;
  tools.hidden = true;
  queue.hidden = false;
  $('#batch-queue-count').textContent = `Добавлено ${count} фото — будут решены параллельно`;
  $('#batch-thumbs').innerHTML = state.images
    .map(
      (img, index) => `
      <div class="batch-thumb">
        <img src="${img.dataUrl}" alt="Скриншот ${index + 1}" />
        <button class="batch-thumb-rm" type="button" data-remove-index="${index}" aria-label="Удалить фото ${index + 1}">✕</button>
      </div>`,
    )
    .join('');

  solveBtn.disabled = state.busy;
  solveBtn.textContent = `Решить все (${count})`;
}

async function acceptFiles(fileList, { appendIfBatch = false } = {}) {
  const files = [...fileList].filter((f) => f && f.type.startsWith('image/'));
  if (files.length === 0) {
    showError('Выберите картинку в формате PNG, JPG или WEBP.');
    return;
  }

  showError('');
  const prepared = [];
  for (const file of files.slice(0, 12)) {
    try {
      const dataUrl = await prepareImage(file);
      prepared.push({ id: seqId++, dataUrl, name: file.name || 'screenshot.png' });
    } catch (error) {
      showError(error.message);
    }
  }
  if (prepared.length === 0) return;

  if (prepared.length > 1 || (appendIfBatch && state.images.length >= 2)) {
    state.images = [...state.images, ...prepared].slice(0, 12);
  } else {
    state.images = [prepared[0]];
  }

  $('#result').hidden = true;
  syncImageWorkspace();

  if ($('#auto-solve')?.checked && !state.busy) {
    solveImageFlow();
  }
}

function resetImages() {
  state.images = [];
  $('#file').value = '';
  const cam = $('#camera-file');
  if (cam) cam.value = '';
  syncImageWorkspace();
}

function rotateCurrentImage90() {
  if (state.images.length !== 1 || state.busy) return;
  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement('canvas');
    canvas.width = img.height;
    canvas.height = img.width;
    const ctx = canvas.getContext('2d');
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(img, -img.width / 2, -img.height / 2);
    state.images[0].dataUrl = canvas.toDataURL('image/jpeg', 0.88);
    syncImageWorkspace();
    toast('Повёрнуто на 90°');
  };
  img.src = state.images[0].dataUrl;
}

// --- Модальное окно обрезки -----------------------------------------------

const cropper = {
  img: null,
  rect: null, // { x, y, w, h } в координатах canvas
  dragging: false,
  startX: 0,
  startY: 0,
};

function drawCropCanvas() {
  const canvas = $('#crop-canvas');
  const img = cropper.img;
  if (!canvas || !img) return;
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  if (cropper.rect && cropper.rect.w > 6 && cropper.rect.h > 6) {
    const { x, y, w, h } = cropper.rect;
    ctx.fillStyle = 'rgba(15, 23, 42, 0.55)';
    ctx.fillRect(0, 0, canvas.width, y);
    ctx.fillRect(0, y, x, h);
    ctx.fillRect(x + w, y, canvas.width - (x + w), h);
    ctx.fillRect(0, y + h, canvas.width, canvas.height - (y + h));

    ctx.strokeStyle = '#3B82F6';
    ctx.lineWidth = 2;
    ctx.strokeRect(x, y, w, h);
  }
}

function openCropDialog() {
  if (state.images.length !== 1 || state.busy) return;
  const dialog = $('#crop-dialog');
  const canvas = $('#crop-canvas');
  const img = new Image();
  img.onload = () => {
    const maxW = Math.min(640, window.innerWidth - 64);
    const maxH = Math.min(440, window.innerHeight * 0.56);
    const scale = Math.min(maxW / img.width, maxH / img.height, 1);
    canvas.width = Math.max(120, Math.round(img.width * scale));
    canvas.height = Math.max(120, Math.round(img.height * scale));
    cropper.img = img;
    cropper.rect = null;
    drawCropCanvas();
    dialog.showModal();
  };
  img.src = state.images[0].dataUrl;
}

function bindCropper() {
  const canvas = $('#crop-canvas');
  const dialog = $('#crop-dialog');
  if (!canvas || !dialog) return;

  const canvasCoords = (event) => {
    const rect = canvas.getBoundingClientRect();
    const x = Math.max(0, Math.min(canvas.width, ((event.clientX - rect.left) / rect.width) * canvas.width));
    const y = Math.max(0, Math.min(canvas.height, ((event.clientY - rect.top) / rect.height) * canvas.height));
    return { x, y };
  };

  canvas.addEventListener('pointerdown', (event) => {
    canvas.setPointerCapture(event.pointerId);
    const pt = canvasCoords(event);
    cropper.dragging = true;
    cropper.startX = pt.x;
    cropper.startY = pt.y;
    cropper.rect = { x: pt.x, y: pt.y, w: 0, h: 0 };
    drawCropCanvas();
  });

  canvas.addEventListener('pointermove', (event) => {
    if (!cropper.dragging) return;
    const pt = canvasCoords(event);
    cropper.rect = {
      x: Math.min(cropper.startX, pt.x),
      y: Math.min(cropper.startY, pt.y),
      w: Math.abs(pt.x - cropper.startX),
      h: Math.abs(pt.y - cropper.startY),
    };
    drawCropCanvas();
  });

  const endDrag = () => {
    cropper.dragging = false;
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  $('#crop-reset').addEventListener('click', () => {
    cropper.rect = null;
    drawCropCanvas();
  });

  $('#crop-cancel').addEventListener('click', () => dialog.close());

  $('#crop-apply').addEventListener('click', () => {
    if (!cropper.img || !cropper.rect || cropper.rect.w < 16 || cropper.rect.h < 16) {
      dialog.close();
      return;
    }
    const sx = cropper.img.width / canvas.width;
    const sy = cropper.img.height / canvas.height;
    const srcX = Math.round(cropper.rect.x * sx);
    const srcY = Math.round(cropper.rect.y * sy);
    const srcW = Math.max(16, Math.round(cropper.rect.w * sx));
    const srcH = Math.max(16, Math.round(cropper.rect.h * sy));

    const out = document.createElement('canvas');
    out.width = srcW;
    out.height = srcH;
    const ctx = out.getContext('2d');
    ctx.drawImage(cropper.img, srcX, srcY, srcW, srcH, 0, 0, srcW, srcH);
    state.images[0].dataUrl = out.toDataURL('image/jpeg', 0.88);
    syncImageWorkspace();
    dialog.close();
    toast('Скриншот обрезан');
  });
}

// --- Вывод результата, исправление и подтверждение --------------------------

function isOptionCorrect(answer, index) {
  if (Array.isArray(answer.answer_indexes) && answer.answer_indexes.length > 0) {
    return answer.answer_indexes.includes(index);
  }
  return index === answer.answer_index;
}

function renderSourceBadge(payload) {
  const answer = payload.answer;
  if (answer.cached) {
    return '<span class="badge badge-verified">✓ Из базы проверенных</span>';
  }
  const ms = Number(payload.elapsed_ms || 0);
  if (ms > 0) {
    const secs = secFmt.format(Math.max(0.1, ms / 1000));
    return `<span class="badge">Решил ИИ за ${secs}\u00a0с</span>`;
  }
  return '<span class="badge">Решил ИИ</span>';
}

function renderCorrectPanel(answer) {
  const opts = answer.options || [];
  const optionChips = opts.length
    ? `<div class="correct-options" id="correct-options">
        ${opts
          .map((opt, idx) => {
            const picked = isOptionCorrect(answer, idx);
            return `<button class="correct-chip${picked ? ' is-picked' : ''}" type="button" data-opt-index="${idx}" aria-pressed="${picked}">${escapeHtml(opt)}</button>`;
          })
          .join('')}
       </div>`
    : '';

  return `
    <div class="correct-panel" id="correct-panel" hidden>
      <p class="correct-panel-title">${opts.length ? 'Выберите правильные варианты или впишите ответ:' : 'Укажите правильный ответ для базы:'}</p>
      ${optionChips}
      <div class="correct-fields">
        <input id="correct-answer-input" name="correct_answer" type="text" maxlength="2000" autocomplete="off" value="${escapeHtml(answer.answer)}" placeholder="Правильный ответ…" />
        <input id="correct-note-input" name="correct_note" type="text" maxlength="1000" autocomplete="off" placeholder="Краткое пояснение (необязательно)…" />
        <div>
          <button class="btn-verify btn-sm" data-action="submit-correct" data-id="${answer.id}" type="button">
            Сохранить правильный ответ
          </button>
        </div>
      </div>
    </div>
  `;
}

function renderVerifyBlock(answer) {
  if (answer.cached || answer.status === 'verified' || answer.status === 'active') {
    return `
      <div class="verify-box is-confirmed">
        <div class="verify-copy">
          <p class="verify-title">Ответ сохранён в общей базе</p>
          <p class="verify-desc">Если в решении есть ошибка, перерешайте или предложите правку.</p>
        </div>
        <div class="verify-actions">
          <button class="btn-ghost btn-sm" data-action="toggle-correct" type="button">Предложить правку</button>
          <button class="btn-retry" data-action="retry" data-id="${answer.id}" type="button">Ошибка — перерешать</button>
        </div>
      </div>
      ${renderCorrectPanel(answer)}
    `;
  }

  return `
    <div class="verify-box" id="verify-box">
      <div class="verify-copy">
        <p class="verify-title">Ответ верный?</p>
        <p class="verify-desc">Подтвердите, если ответ подошёл — он сохранится в базу для остальных.</p>
      </div>
      <div class="verify-actions">
        <button class="btn-verify" data-action="verify" data-id="${answer.id}" type="button">Верно — запомнить</button>
        <button class="btn-retry" data-action="retry" data-id="${answer.id}" type="button">Неверно — перерешать</button>
        <button class="btn-ghost btn-sm" data-action="toggle-correct" type="button">Указать свой ответ</button>
      </div>
    </div>
    ${renderCorrectPanel(answer)}
  `;
}

function renderResult(payload, { animate = true } = {}) {
  const answer = payload.answer;
  state.currentAnswer = answer;
  const card = $('#result');

  const options = (answer.options || [])
    .map((option, index) => {
      const correct = isOptionCorrect(answer, index);
      return `<div class="option${correct ? ' is-correct' : ''}">
        <span class="option-mark" aria-hidden="true">${correct ? '✓' : '·'}</span>
        <span>${escapeHtml(option)}</span>
      </div>`;
    })
    .join('');

  const lowConfidenceBadge =
    !answer.cached && answer.confidence < 0.6
      ? '<span class="badge badge-warn">Низкая уверенность — проверьте</span>'
      : '';

  const usesBadge =
    answer.uses > 1
      ? `<span class="badge">Помог ${numberFmt.format(answer.uses)}\u00a0раз</span>`
      : '';

  const safePhoto =
    typeof answer.task_image === 'string' &&
    /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(answer.task_image)
      ? answer.task_image
      : '';
  const photoBlock = safePhoto
    ? `<figure class="result-photo" id="result-photo"><button class="result-photo-btn" type="button" data-action="zoom-photo" title="Нажмите, чтобы увеличить"><img src="${safePhoto}" alt="Фото задания" loading="lazy" /></button></figure>`
    : '';

  card.innerHTML = `
    <div class="result-meta">
      ${answer.subject ? `<span class="badge">${escapeHtml(answer.subject)}</span>` : ''}
      ${renderSourceBadge(payload)}
      ${lowConfidenceBadge}
      ${usesBadge}
    </div>
    ${photoBlock}
    <h2 class="result-question">${escapeHtml(answer.question)}</h2>
    ${options ? `<div class="options">${options}</div>` : ''}
    <div class="answer-box">
      <div class="answer-label">Правильный ответ</div>
      <div class="answer-value">${escapeHtml(answer.answer)}</div>
    </div>
    ${answer.explanation ? `<p class="explanation">${escapeHtml(answer.explanation)}</p>` : ''}
    ${renderVerifyBlock(answer)}
    <div class="result-actions">
      <button class="btn-ghost" data-action="copy" type="button">Скопировать ответ</button>
      <button class="btn-ghost" data-action="share" data-id="${answer.id}" type="button">Поделиться ответом</button>
      <button class="btn-ghost" data-action="download-txt" type="button">Скачать TXT</button>
    </div>
  `;

  card.hidden = false;
  card.dataset.answerId = String(answer.id);
  card.dataset.copyText = answer.answer;
  renderMath(card);

  if (animate) {
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

async function verifyAnswer(id, button = null, actionToken = '') {
  if (button) button.disabled = true;
  try {
    const token =
      actionToken ||
      (state.currentAnswer && state.currentAnswer.id === id ? state.currentAnswer.action_token : '') ||
      '';
    const response = await fetch('/api/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id, helpful: true, action_token: token }),
    });
    if (!response.ok) throw new Error();

    if (state.currentAnswer && state.currentAnswer.id === id) {
      state.currentAnswer.status = 'verified';
      state.currentAnswer.cached = true;
      renderResult({ cached: true, score: 1, elapsed_ms: 0, answer: state.currentAnswer }, { animate: false });
    }
    updateHistoryStatus(id, 'verified');
    refreshStats();
    toast('Ответ сохранён в базу');
    return true;
  } catch {
    if (button) button.disabled = false;
    toast('Не удалось сохранить в базу');
    return false;
  }
}

async function retryAnswer(button) {
  if (state.busy) return;
  const id = Number(button.dataset.id);
  showError('');
  button.disabled = true;
  button.textContent = 'Перерешиваю…';
  state.busy = true;

  try {
    const token = state.currentAnswer?.id === id ? state.currentAnswer?.action_token || '' : '';
    const data = await postJson('/api/retry', { id, action_token: token });
    if (data.remaining_limit != null) {
      state.remainingLimit = data.remaining_limit;
      updateQuotaUi();
    }
    renderResult(data);
    remember(data.answer);
    refreshStats();
    toast('Готово — проверьте новое решение');
  } catch (error) {
    button.disabled = false;
    button.textContent = 'Неверно — перерешать';
    showError(error.message);
  } finally {
    state.busy = false;
  }
}

async function submitCorrection(button) {
  const id = Number(button.dataset.id);
  const ansInput = $('#correct-answer-input');
  const noteInput = $('#correct-note-input');
  const picked = [...document.querySelectorAll('#correct-options .correct-chip.is-picked')].map((el) =>
    Number(el.dataset.optIndex),
  );
  const answerText = (ansInput?.value || '').trim();
  if (!answerText) {
    toast('Введите правильный ответ');
    ansInput?.focus();
    return;
  }

  button.disabled = true;
  try {
    const token = state.currentAnswer?.id === id ? state.currentAnswer?.action_token || '' : '';
    const data = await postJson('/api/correct', {
      id,
      action_token: token,
      answer: answerText,
      answer_indexes: picked,
      explanation: noteInput?.value.trim() || null,
    });
    if (data.answer) {
      remember(data.answer);
      renderResult({ cached: data.answer.cached, score: 1, elapsed_ms: 0, answer: data.answer }, { animate: false });
    }
    refreshStats();
    toast(
      data.created_suggestion
        ? 'Предложение правки отправлено на проверку'
        : 'Правильный ответ сохранён в базу',
    );
  } catch (error) {
    button.disabled = false;
    toast(error.message || 'Не удалось сохранить правку');
  }
}

async function copyAnswer() {
  const text = $('#result').dataset.copyText || '';
  try {
    await navigator.clipboard.writeText(text);
    toast('Ответ скопирован');
  } catch {
    toast('Не удалось скопировать в буфер');
  }
}

function downloadCurrentTxt() {
  const ans = state.currentAnswer;
  if (!ans) return;
  const parts = [`РешуЦДЗ — готовый ответ\n`];
  if (ans.subject) parts.push(`Предмет: ${ans.subject}\n`);
  parts.push(`Задание:\n${ans.question}\n`);
  if (Array.isArray(ans.options) && ans.options.length > 0) {
    const opts = ans.options
      .map((opt, idx) => {
        const hit = Array.isArray(ans.answer_indexes) && ans.answer_indexes.includes(idx);
        return `${hit ? '✅' : '·'} ${idx + 1}. ${opt}`;
      })
      .join('\n');
    parts.push(`Варианты ответа:\n${opts}\n`);
  }
  parts.push(`Правильный ответ:\n${ans.answer}\n`);
  if (ans.explanation) parts.push(`Объяснение:\n${ans.explanation}\n`);
  const blob = new Blob([parts.join('\n')], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `cdz-otvet-${ans.id || 'ai'}.txt`;
  a.click();
  URL.revokeObjectURL(url);
}

async function shareAnswer() {
  const ans = state.currentAnswer;
  if (!ans) return;
  const text = [
    ans.question,
    `Ответ: ${ans.answer}`,
    ans.explanation ? `Объяснение: ${ans.explanation}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  if (navigator.share) {
    try {
      await navigator.share({ title: 'Ответ — РешуЦДЗ', text });
      return;
    } catch {
      /* пользователь отменил — копируем текст */
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    toast('Разбор скопирован');
  } catch {
    toast('Не удалось скопировать разбор');
  }
}

// --- Запросы решения и пакетный режим --------------------------------------

async function postJson(url, body) {
  if (url === '/api/solve' && !window.cdzLegalAccepted?.()) {
    throw new Error('Ознакомьтесь с условиями и нажмите «Подтверждаю» перед отправкой задания.');
  }
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || 'Не удалось выполнить запрос. Попробуйте ещё раз.');
  }
  return data;
}

async function solveImageFlow() {
  if (state.busy || state.images.length === 0) return;

  if (state.images.length === 1) {
    showError('');
    $('#batch-results').hidden = true;
    setBusy(true, 'Распознаю и решаю…', '#loader', '#loader-text');
    try {
      const hint = $('#hint').value.trim();
      const payload = await postJson('/api/solve', {
        image: state.images[0].dataUrl,
        hint,
      });
      if (payload.remaining_limit != null) {
        state.remainingLimit = payload.remaining_limit;
        updateQuotaUi();
      }
      renderResult(payload);
      remember(payload.answer);
      refreshStats();
    } catch (error) {
      showError(error.message);
    } finally {
      setBusy(false);
    }
    return;
  }

  await solveBatchImages();
}

async function solveBatchImages() {
  const hint = $('#hint').value.trim();
  const queue = state.images.map((img, index) => ({
    uid: img.id,
    index,
    dataUrl: img.dataUrl,
    status: 'loading',
    result: null,
    error: null,
  }));
  state.batchResults = queue;

  showError('');
  $('#result').hidden = true;
  $('#batch-results').hidden = false;
  renderBatchList();

  let doneCount = 0;
  setBusy(true, `Решаю 0 из ${queue.length}…`, '#loader', '#loader-text');

  let cursor = 0;
  async function worker() {
    while (cursor < queue.length) {
      const item = queue[cursor++];
      try {
        const payload = await postJson('/api/solve', { image: item.dataUrl, hint });
        item.status = 'done';
        item.result = payload;
        if (payload.remaining_limit != null) {
          state.remainingLimit = payload.remaining_limit;
          updateQuotaUi();
        }
        remember(payload.answer);
      } catch (error) {
        item.status = 'error';
        item.error = error.message;
      }
      doneCount += 1;
      const labelNode = $('#loader-text');
      if (labelNode) labelNode.textContent = `Решено ${doneCount} из ${queue.length}…`;
      renderBatchList();
    }
  }

  await Promise.all([worker(), worker()]);
  setBusy(false);
  refreshStats();
  toast(`Готово: решено ${doneCount} заданий`);
}

function renderBatchList() {
  const list = $('#batch-list');
  list.innerHTML = state.batchResults
    .map((item, idx) => {
      if (item.status === 'loading') {
        return `
          <div class="batch-card">
            <img class="batch-card-thumb" src="${item.dataUrl}" alt="Фото ${idx + 1}" />
            <div class="batch-card-body">
              <span class="badge">Задание ${idx + 1} · Решаю…</span>
            </div>
          </div>`;
      }
      if (item.status === 'error') {
        return `
          <div class="batch-card">
            <img class="batch-card-thumb" src="${item.dataUrl}" alt="Фото ${idx + 1}" />
            <div class="batch-card-body">
              <span class="badge badge-danger">Задание ${idx + 1} · Ошибка</span>
              <p class="batch-card-q">${escapeHtml(item.error)}</p>
            </div>
          </div>`;
      }
      const ans = item.result.answer;
      const verified = ans.cached || ans.status === 'verified';
      return `
        <div class="batch-card">
          <img class="batch-card-thumb" src="${item.dataUrl}" alt="Фото ${idx + 1}" />
          <div class="batch-card-body">
            <span class="badge ${verified ? 'badge-verified' : ''}">
              Задание ${idx + 1} · ${verified ? '✓ В базе' : 'Ожидает проверки'}
            </span>
            <p class="batch-card-q">${escapeHtml(ans.question)}</p>
            <p class="batch-card-a">${escapeHtml(ans.answer)}</p>
            <div class="batch-card-actions">
              <button class="btn-ghost btn-sm" type="button" data-batch-open="${idx}">Подробнее</button>
              ${
                !verified
                  ? `<button class="btn-verify btn-sm" type="button" data-batch-verify="${idx}">✓ Верно</button>`
                  : ''
              }
            </div>
          </div>
        </div>`;
    })
    .join('');

  renderMath(list);
}

function downloadBatchTxt() {
  const solved = state.batchResults.filter((item) => item.status === 'done' && item.result);
  if (solved.length === 0) {
    toast('Нет решённых заданий для скачивания');
    return;
  }
  const chunks = solved.map((item, i) => {
    const a = item.result.answer;
    const opts = (a.options || [])
      .map((o, idx) => `${isOptionCorrect(a, idx) ? '✅' : '·'} ${idx + 1}. ${o}`)
      .join('\n');
    return [
      `=== Задание ${i + 1}${a.subject ? ` (${a.subject})` : ''} ===`,
      a.question,
      opts ? `\nВарианты:\n${opts}` : '',
      `\nОтвет: ${a.answer}`,
      a.explanation ? `Объяснение: ${a.explanation}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  });

  const blob = new Blob([`РешуЦДЗ — пакет ответов\n\n${chunks.join('\n\n')}\n`], {
    type: 'text/plain;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'cdz-test.txt';
  a.click();
  URL.revokeObjectURL(url);
}

async function solveText() {
  if (state.busy) return;
  const text = $('#text').value.trim();
  if (text.length < 10) {
    showError('Впишите задание полностью — минимум пару слов и условие.');
    $('#text').focus();
    return;
  }
  showError('');
  $('#batch-results').hidden = true;
  setBusy(true, 'Решаю задание…', '#loader-text-pane', '#loader-text-label');
  try {
    const payload = await postJson('/api/solve', { text });
    if (payload.remaining_limit != null) {
      state.remainingLimit = payload.remaining_limit;
      updateQuotaUi();
    }
    renderResult(payload);
    remember(payload.answer);
    refreshStats();
  } catch (error) {
    showError(error.message);
  } finally {
    setBusy(false);
  }
}

// --- Локальная история с подтверждением постфактум ------------------------

function loadHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    state.history = Array.isArray(raw) ? raw.slice(0, 12) : [];
  } catch {
    state.history = [];
  }
}

function saveHistory() {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history));
  } catch {
    /* приватный режим */
  }
}

function remember(answer) {
  state.history = [
    {
      id: answer.id,
      question: answer.question,
      subject: answer.subject,
      options: answer.options,
      answer: answer.answer,
      answer_index: answer.answer_index,
      answer_indexes: answer.answer_indexes || [],
      explanation: answer.explanation,
      confidence: answer.confidence,
      cached: answer.cached,
      status: answer.status,
      uses: answer.uses,
    },
    ...state.history.filter((item) => item.id !== answer.id && item.question !== answer.question),
  ].slice(0, 12);
  saveHistory();
  renderHistory();
}

function updateHistoryStatus(id, status) {
  const item = state.history.find((entry) => entry.id === id);
  if (!item) return;
  item.status = status;
  item.cached = status === 'verified' || status === 'active';
  saveHistory();
  renderHistory();
}

function renderHistory() {
  const section = $('#history');
  const list = $('#history-list');
  section.hidden = state.history.length === 0;
  list.innerHTML = state.history
    .map((item, index) => {
      const status = item.status || (item.cached ? 'verified' : 'pending');
      const isPending = status === 'pending';
      const statusBadge =
        status === 'verified' || status === 'active'
          ? '<span class="badge badge-verified">В базе</span>'
          : status === 'rejected'
            ? '<span class="badge badge-danger">Неверно</span>'
            : `<div class="history-quick">
                <button class="pill-vote is-ok" type="button" data-history-vote="1" data-id="${item.id}" title="Подтвердить в базу">✓ Верно</button>
                <button class="pill-vote is-bad" type="button" data-history-vote="0" data-id="${item.id}" title="Отметить как ошибку">✕</button>
              </div>`;

      return `
      <div class="history-row">
        <button class="history-main" type="button" data-index="${index}">
          <span class="history-q">${escapeHtml(item.question)}</span>
          <span class="history-a">${escapeHtml(item.answer)}</span>
        </button>
        ${isPending ? statusBadge : statusBadge}
      </div>`;
    })
    .join('');
}

// --- Статистика, мета и share-target --------------------------------------

async function refreshStats() {
  /* статистика скрыта */
}

async function loadMeta() {
  try {
    const response = await fetch('/api/meta');
    if (!response.ok) return;
    const meta = await response.json();
    if (meta.bot_username) {
      const link = $('#tg-link');
      link.href = `https://t.me/${meta.bot_username}`;
      link.hidden = false;
    }
    state.dailyLimit = meta.daily_limit;
    state.remainingLimit = meta.remaining_limit;
    updateQuotaUi();

    if (!meta.ai_ready) {
      showError('Решение новых заданий временно отключено — работают только сохранённые ответы.');
    }
  } catch {
    /* не критично */
  }
}

async function checkSharedIntake() {
  const url = new URL(window.location.href);
  if (url.searchParams.get('shared') !== '1') return;
  url.searchParams.delete('shared');
  history.replaceState(null, '', url);

  if (!('caches' in window)) return;
  try {
    const cache = await caches.open('cdz-share-v1');
    const imgResp = await cache.match('/__shared_image');
    if (imgResp) {
      const blob = await imgResp.blob();
      await cache.delete('/__shared_image');
      const file = new File([blob], 'shared.png', { type: blob.type || 'image/png' });
      setTab('image');
      await acceptFiles([file]);
      toast('Скриншот получен');
      return;
    }
    const textResp = await cache.match('/__shared_text');
    if (textResp) {
      const sharedText = await textResp.text();
      await cache.delete('/__shared_text');
      if (sharedText.trim()) {
        setTab('text');
        $('#text').value = sharedText.trim();
        toast('Текст задания загружен');
      }
    }
  } catch {
    /* игнорируем */
  }
}

// --- Вкладки и события -----------------------------------------------------

function setTab(name, { syncUrl = true } = {}) {
  const tabName = name === 'text' ? 'text' : 'image';
  document.querySelectorAll('.tab').forEach((tab) => {
    const active = tab.dataset.tab === tabName;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  });

  $('#pane-image').hidden = tabName !== 'image';
  $('#pane-text').hidden = tabName !== 'text';
  showError('');

  if (syncUrl) {
    const url = new URL(window.location.href);
    url.searchParams.set('tab', tabName);
    history.replaceState(null, '', url);
  }
}

function bind() {
  const drop = $('#drop');
  const fileInput = $('#file');
  const cameraInput = $('#camera-file');
  const autoSolve = $('#auto-solve');

  try {
    autoSolve.checked = localStorage.getItem(AUTO_SOLVE_KEY) === '1';
  } catch {
    /* приватный режим */
  }
  autoSolve.addEventListener('change', () => {
    try {
      localStorage.setItem(AUTO_SOLVE_KEY, autoSolve.checked ? '1' : '0');
    } catch {
      /* приватный режим */
    }
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files?.length) acceptFiles(fileInput.files, { appendIfBatch: true });
  });
  cameraInput?.addEventListener('change', () => {
    if (cameraInput.files?.length) acceptFiles(cameraInput.files);
  });

  ['dragenter', 'dragover'].forEach((type) =>
    drop.addEventListener(type, (event) => {
      event.preventDefault();
      drop.classList.add('is-over');
    }),
  );
  ['dragleave', 'drop'].forEach((type) =>
    drop.addEventListener(type, (event) => {
      event.preventDefault();
      drop.classList.remove('is-over');
    }),
  );
  drop.addEventListener('drop', (event) => {
    if (event.dataTransfer?.files?.length) {
      acceptFiles(event.dataTransfer.files, { appendIfBatch: true });
    }
  });

  window.addEventListener('dragover', (event) => {
    if ([...(event.dataTransfer?.types || [])].includes('Files')) {
      event.preventDefault();
    }
  });
  window.addEventListener('drop', (event) => {
    const files = [...(event.dataTransfer?.files || [])].filter((f) =>
      f.type.startsWith('image/'),
    );
    if (files.length === 0) return;
    event.preventDefault();
    setTab('image');
    acceptFiles(files, { appendIfBatch: true });
  });

  $('#rotate-btn').addEventListener('click', rotateCurrentImage90);
  $('#crop-btn').addEventListener('click', openCropDialog);
  $('#clear').addEventListener('click', () => {
    resetImages();
    $('#file').focus();
  });
  $('#batch-clear').addEventListener('click', resetImages);

  $('#batch-thumbs').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-remove-index]');
    if (!btn) return;
    const idx = Number(btn.dataset.removeIndex);
    state.images.splice(idx, 1);
    syncImageWorkspace();
  });

  $('#solve-image').addEventListener('click', solveImageFlow);
  $('#solve-text').addEventListener('click', solveText);
  $('#text').addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      solveText();
    }
  });

  document.addEventListener('paste', (event) => {
    const items = [...(event.clipboardData?.items || [])].filter((entry) =>
      entry.type.startsWith('image/'),
    );
    if (items.length === 0) return;
    const files = items.map((item) => item.getAsFile()).filter(Boolean);
    if (files.length === 0) return;
    setTab('image');
    acceptFiles(files, { appendIfBatch: true });
    toast('Скриншот вставлен');
  });

  const tabs = [...document.querySelectorAll('.tab')];
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => setTab(tab.dataset.tab));
    tab.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      const next =
        event.key === 'ArrowRight'
          ? tabs[(index + 1) % tabs.length]
          : tabs[(index - 1 + tabs.length) % tabs.length];
      setTab(next.dataset.tab);
      next.focus();
    });
  });

  $('#result').addEventListener('click', (event) => {
    const optChip = event.target.closest('#correct-options .correct-chip');
    if (optChip) {
      const pickedNow = !optChip.classList.contains('is-picked');
      optChip.classList.toggle('is-picked', pickedNow);
      optChip.setAttribute('aria-pressed', String(pickedNow));
      const pickedTexts = [...document.querySelectorAll('#correct-options .correct-chip.is-picked')].map(
        (el) => el.textContent.trim(),
      );
      if (pickedTexts.length > 0) {
        $('#correct-answer-input').value = pickedTexts.join('; ');
      }
      return;
    }

    const button = event.target.closest('button');
    if (!button) return;
    const action = button.dataset.action;
    if (action === 'copy') copyAnswer();
    if (action === 'share') shareAnswer();
    if (action === 'download-txt') downloadCurrentTxt();
    if (action === 'zoom-photo') {
      const fig = $('#result-photo');
      if (fig) fig.classList.toggle('is-zoomed');
      return;
    }
    if (action === 'verify') verifyAnswer(Number(button.dataset.id), button);
    if (action === 'retry') retryAnswer(button);
    if (action === 'toggle-correct') {
      const panel = $('#correct-panel');
      if (panel) {
        panel.hidden = !panel.hidden;
        if (!panel.hidden) $('#correct-answer-input')?.focus();
      }
    }
    if (action === 'submit-correct') submitCorrection(button);
  });

  $('#batch-list').addEventListener('click', async (event) => {
    const openBtn = event.target.closest('[data-batch-open]');
    if (openBtn) {
      const item = state.batchResults[Number(openBtn.dataset.batchOpen)];
      if (item?.result) renderResult(item.result);
      return;
    }
    const verifyBtn = event.target.closest('[data-batch-verify]');
    if (verifyBtn) {
      const idx = Number(verifyBtn.dataset.batchVerify);
      const item = state.batchResults[idx];
      if (!item?.result) return;
      const ok = await verifyAnswer(
        item.result.answer.id,
        verifyBtn,
        item.result.answer.action_token || '',
      );
      if (ok) {
        item.result.answer.status = 'verified';
        item.result.answer.cached = true;
        renderBatchList();
      }
    }
  });

  $('#batch-download-txt').addEventListener('click', downloadBatchTxt);
  $('#batch-hide').addEventListener('click', () => {
    $('#batch-results').hidden = true;
  });

  $('#history-list').addEventListener('click', async (event) => {
    const voteBtn = event.target.closest('[data-history-vote]');
    if (voteBtn) {
      const id = Number(voteBtn.dataset.id);
      const helpful = voteBtn.dataset.historyVote === '1';
      const histItem = state.history.find((entry) => entry.id === id);
      voteBtn.disabled = true;
      try {
        await postJson('/api/feedback', {
          id,
          helpful,
          action_token: histItem?.action_token || '',
        });
        updateHistoryStatus(id, helpful ? 'verified' : 'rejected');
        refreshStats();
        toast(helpful ? 'Сохранено в базу' : 'Отмечено как ошибка');
      } catch {
        voteBtn.disabled = false;
        toast('Не удалось сохранить оценку');
      }
      return;
    }

    const item = event.target.closest('.history-main');
    if (!item) return;
    const entry = state.history[Number(item.dataset.index)];
    if (!entry) return;
    renderResult({ cached: entry.cached, score: 1, elapsed_ms: 0, answer: entry });
  });

  $('#clear-history').addEventListener('click', () => {
    state.undoHistory = [...state.history];
    state.history = [];
    saveHistory();
    renderHistory();
    toast('История очищена', { undo: true });
  });

  $('#toast-undo').addEventListener('click', () => {
    if (!state.undoHistory) return;
    state.history = state.undoHistory;
    state.undoHistory = null;
    saveHistory();
    renderHistory();
    toast('История восстановлена');
  });

  bindCropper();
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

initTheme();
const initialTab = new URL(window.location.href).searchParams.get('tab');
if (initialTab === 'text') {
  setTab(initialTab, { syncUrl: false });
}

loadHistory();
renderHistory();
bind();
refreshStats();
loadMeta();
checkSharedIntake();
