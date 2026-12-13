(function () {
        try {
          var t = localStorage.getItem('cdz-theme-v1');
          if (!t && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) t = 'dark';
          if (t === 'dark') {
            document.documentElement.dataset.theme = 'dark';
            var m = document.querySelector('meta[name="theme-color"]');
            if (m) m.content = '#0B1120';
          }
        } catch (e) {}
      })();
;
document.addEventListener('DOMContentLoaded', function () {
        if (window.renderMathInElement) {
          window.renderMathInElement(document.querySelector('main'), {
            delimiters: [
              { left: '$$', right: '$$', display: true },
              { left: '$', right: '$', display: false }
            ],
            throwOnError: false, trust: false, maxExpand: 500, maxSize: 10
          });
        }
        function bindCopy(btn, labelAfter) {
          if (!btn) return;
          var orig = btn.textContent;
          btn.addEventListener('click', function () {
            if (!navigator.clipboard) return;
            navigator.clipboard.writeText(btn.dataset.copy || '').then(function () {
              btn.textContent = labelAfter;
              setTimeout(function () { btn.textContent = orig; }, 1500);
            });
          });
        }
        bindCopy(document.getElementById('copy-link'), 'Ссылка скопирована ✓');
        bindCopy(document.getElementById('copy-all'), 'Ответы скопированы ✓');
        document.querySelectorAll('.copy-item').forEach(function (b) { bindCopy(b, 'Скопировано ✓'); });

        var lb = document.getElementById('sheet-lightbox');
        var lbImg = document.getElementById('sheet-lightbox-img');
        var lbClose = document.getElementById('sheet-lightbox-close');
        function closeLb() {
          if (!lb) return;
          lb.hidden = true;
          if (lbImg) lbImg.removeAttribute('src');
        }
        document.querySelectorAll('.sheet-photo-btn[data-zoom-src]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var src = btn.getAttribute('data-zoom-src');
            if (!src || !lb || !lbImg) return;
            lbImg.src = src;
            lb.hidden = false;
          });
        });
        if (lbClose) lbClose.addEventListener('click', closeLb);
        if (lb) lb.addEventListener('click', function (e) { if (e.target === lb) closeLb(); });
        document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && lb && !lb.hidden) closeLb(); });
      });
