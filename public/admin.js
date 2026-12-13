(function () {
        try {
          var t = localStorage.getItem('cdz-theme-v1');
          if (!t && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
            t = 'dark';
          }
          if (t === 'dark') {
            document.documentElement.dataset.theme = 'dark';
            var m = document.querySelector('meta[name="theme-color"]');
            if (m) m.content = '#0B1120';
          }
        } catch (e) {}
      })();
;
const $ = (s) => document.querySelector(s);
      const TOKEN_KEY = 'cdz-admin-token';
      const state = {
        token: '',
        status: 'all',
        items: [],
      };

      function esc(v) {
        return String(v ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
      }

      let toastTimer = null;
      function toast(msg) {
        const node = $('#toast');
        $('#toast-message').textContent = msg;
        node.hidden = false;
        requestAnimationFrame(() => node.classList.add('is-visible'));
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
          node.classList.remove('is-visible');
          setTimeout(() => (node.hidden = true), 180);
        }, 2400);
      }

      async function api(url, opts = {}) {
        const headers = Object.assign({}, opts.headers || {}, {
          'X-Admin-Token': state.token,
        });
        const resp = await fetch(url, Object.assign({}, opts, { headers }));
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
        return data;
      }

      async function loadOverview() {
        const data = await api('/api/admin/overview');
        const st = data.stats;
        $('#kpi-grid').innerHTML = [
          ['В базе', st.answers],
          ['Ожидают', st.pending],
          ['Всего записей', st.answers_total],
          ['Выдано из базы', st.served],
          ['Голоса', `👍 ${st.votes_up} / 👎 ${st.votes_down}`],
        ]
          .map(([label, val]) => `<div class="kpi"><div class="kpi-label">${label}</div><div class="kpi-val">${esc(val)}</div></div>`)
          .join('');

        const renderPills = (list) =>
          list.length
            ? list.slice(0, 12).map((x) => `<span class="badge">${esc(x.name)}: ${x.count}</span>`).join('')
            : '<span class="muted">Нет данных</span>';

        $('#breakdown').innerHTML = `
          <div class="breakdown-card">
            <h3>Предметы в базе</h3>
            <div class="breakdown-list">${renderPills(data.subjects || [])}</div>
          </div>
          <div class="breakdown-card">
            <h3>Модели и статусы</h3>
            <div class="breakdown-list">${renderPills(data.models || [])}${renderPills(data.statuses || [])}</div>
          </div>
        `;
      }

      function statusBadge(st) {
        if (st === 'verified' || st === 'active') return '<span class="badge badge-verified">в базе</span>';
        if (st === 'pending') return '<span class="badge badge-warn">ожидает</span>';
        return `<span class="badge badge-danger">${esc(st)}</span>`;
      }

      async function loadList() {
        const p = new URLSearchParams();
        p.set('limit', '100');
        if (state.status !== 'all') p.set('status', state.status);
        const q = $('#admin-q').value.trim();
        if (q) p.set('q', q);

        const items = await api(`/api/admin/recent?${p.toString()}`);
        state.items = items;

        const list = $('#admin-list');
        if (items.length === 0) {
          list.innerHTML = '<p class="search-empty">По выбранному фильтру записей нет.</p>';
          return;
        }

        list.innerHTML = items
          .map((item) => {
            const opts = (item.options || [])
              .map((o, i) => {
                const ok = (item.answer_indexes || []).includes(i) || item.answer_index === i;
                return `<div>${ok ? '✅' : '·'} [${i}] ${esc(o)}</div>`;
              })
              .join('');

            const safeThumb =
              typeof item.task_image === 'string' &&
              /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(item.task_image)
                ? `<div style="margin-bottom:10px"><img src="${item.task_image}" alt="Фото задания #${item.id}" style="display:block;max-width:100%;max-height:220px;object-fit:contain;border-radius:8px;border:1px solid var(--border);background:#FFFFFF;padding:4px" /></div>`
                : '';

            return `
            <article class="admin-item" data-id="${item.id}">
              <div class="admin-item-head">
                <span class="badge">#${item.id}</span>
                ${statusBadge(item.status)}
                ${item.subject ? `<span class="badge">${esc(item.subject)}</span>` : ''}
                ${item.model ? `<span class="badge">${esc(item.model)}</span>` : ''}
                <span class="badge">👍 ${item.votes_up} · 👎 ${item.votes_down} · uses ${item.uses}</span>
              </div>
              ${safeThumb}
              <p class="admin-item-q">${esc(item.question)}</p>
              ${opts ? `<div style="font-size:13.5px;color:var(--muted);margin-bottom:8px">${opts}</div>` : ''}
              <div class="admin-item-a">Ответ: ${esc(item.answer)}</div>
              ${item.explanation ? `<p class="explanation" style="margin-top:6px">${esc(item.explanation)}</p>` : ''}
              <div class="result-actions">
                ${
                  item.status !== 'verified' && item.status !== 'active'
                    ? `<button class="btn-verify btn-sm" data-act="verify" data-id="${item.id}" type="button">Подтвердить в базу</button>`
                    : ''
                }
                <button class="btn-ghost btn-sm" data-act="toggle-edit" data-id="${item.id}" type="button">Редактировать</button>
                <button class="btn-retry btn-sm" data-act="delete" data-id="${item.id}" type="button">Удалить</button>
              </div>
              <form class="admin-edit" id="edit-${item.id}" hidden>
                <div class="admin-edit-row">
                  <label>Предмет
                    <input type="text" name="subject" value="${esc(item.subject)}" />
                  </label>
                  <label>Статус
                    <select name="status">
                      <option value="verified" ${item.status === 'verified' || item.status === 'active' ? 'selected' : ''}>verified</option>
                      <option value="pending" ${item.status === 'pending' ? 'selected' : ''}>pending</option>
                      <option value="flagged" ${item.status === 'flagged' ? 'selected' : ''}>flagged</option>
                      <option value="rejected" ${item.status === 'rejected' ? 'selected' : ''}>rejected</option>
                    </select>
                  </label>
                  <label>Индексы (через запятую, с 0)
                    <input type="text" name="answer_indexes" value="${esc((item.answer_indexes || []).join(','))}" />
                  </label>
                </div>
                <label>Вопрос
                  <textarea name="question" rows="2" style="min-height:68px">${esc(item.question)}</textarea>
                </label>
                <label>Ответ
                  <input type="text" name="answer" value="${esc(item.answer)}" />
                </label>
                <label>Объяснение
                  <textarea name="explanation" rows="2" style="min-height:68px">${esc(item.explanation)}</textarea>
                </label>
                <div>
                  <button class="btn-verify btn-sm" type="submit">Сохранить изменения</button>
                </div>
              </form>
            </article>`;
          })
          .join('');
      }

      async function enterAdmin(token) {
        state.token = token.trim();
        if (!state.token) return;
        $('#login-error').hidden = true;
        try {
          await loadOverview();
          await loadList();
          sessionStorage.setItem(TOKEN_KEY, state.token);
          $('#login-card').hidden = true;
          $('#admin-app').hidden = false;
          $('#backup-btn').hidden = false;
          $('#logout-btn').hidden = false;
        } catch (err) {
          sessionStorage.removeItem(TOKEN_KEY);
          $('#login-error').textContent = err.message;
          $('#login-error').hidden = false;
        }
      }

      $('#login-form').addEventListener('submit', (e) => {
        e.preventDefault();
        enterAdmin($('#token-input').value);
      });

      $('#logout-btn').addEventListener('click', () => {
        sessionStorage.removeItem(TOKEN_KEY);
        state.token = '';
        $('#admin-app').hidden = true;
        $('#backup-btn').hidden = true;
        $('#logout-btn').hidden = true;
        $('#login-card').hidden = false;
      });

      $('#backup-btn').addEventListener('click', async () => {
        try {
          const resp = await fetch('/api/admin/backup', {
            headers: { 'X-Admin-Token': state.token },
          });
          if (!resp.ok) throw new Error('Ошибка скачивания');
          const blob = await resp.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = 'answers.db';
          a.click();
          URL.revokeObjectURL(url);
        } catch {
          toast('Не удалось скачать бэкап');
        }
      });

      $('#status-tabs').addEventListener('click', (e) => {
        const btn = e.target.closest('[data-status]');
        if (!btn) return;
        state.status = btn.dataset.status;
        document.querySelectorAll('#status-tabs .tab').forEach((t) =>
          t.classList.toggle('is-active', t.dataset.status === state.status),
        );
        loadList();
      });

      let qTimer = null;
      $('#admin-q').addEventListener('input', () => {
        clearTimeout(qTimer);
        qTimer = setTimeout(loadList, 180);
      });

      $('#admin-list').addEventListener('click', async (e) => {
        const btn = e.target.closest('button[data-act]');
        if (!btn) return;
        const id = Number(btn.dataset.id);
        const act = btn.dataset.act;

        if (act === 'toggle-edit') {
          const form = $(`#edit-${id}`);
          if (form) form.hidden = !form.hidden;
          return;
        }

        if (act === 'verify') {
          await api(`/api/admin/answer/${id}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ status: 'verified' }),
          });
          toast('Запись подтверждена в базу');
          await Promise.all([loadOverview(), loadList()]);
          return;
        }

        if (act === 'delete') {
          if (!confirm(`Удалить запись #${id} навсегда?`)) return;
          await api(`/api/admin/answer/${id}`, { method: 'DELETE' });
          toast('Запись удалена');
          await Promise.all([loadOverview(), loadList()]);
        }
      });

      $('#admin-list').addEventListener('submit', async (e) => {
        const form = e.target.closest('.admin-edit');
        if (!form) return;
        e.preventDefault();
        const id = Number(form.id.replace('edit-', ''));
        const fd = new FormData(form);
        const rawIdx = String(fd.get('answer_indexes') || '')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s !== '')
          .map((s) => Number(s))
          .filter((n) => Number.isInteger(n) && n >= 0);

        await api(`/api/admin/answer/${id}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            question: String(fd.get('question') || ''),
            subject: String(fd.get('subject') || ''),
            answer: String(fd.get('answer') || ''),
            answer_indexes: rawIdx,
            explanation: String(fd.get('explanation') || ''),
            status: String(fd.get('status') || ''),
          }),
        });
        toast('Изменения сохранены');
        await Promise.all([loadOverview(), loadList()]);
      });

      const savedToken = sessionStorage.getItem(TOKEN_KEY);
      if (savedToken) {
        enterAdmin(savedToken);
      }
