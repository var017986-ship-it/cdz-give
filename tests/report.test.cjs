const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const tick = () => new Promise((resolve) => setImmediate(resolve));

function prepare(value) {
  const context = { atob, Date }; vm.createContext(context);
  vm.runInContext(fs.readFileSync('extension/report-data.js', 'utf8'), context);
  return JSON.parse(JSON.stringify(context.CdzReportData.prepare(value)));
}
const item = (taskNum, answer = {}) => ({ taskNum, payload: { answer: { question: 'Решите $x+2=5$', answer: '$x=3$', explanation: 'Вычтем $2$ из обеих частей.', options: [], ...answer } } });

test('report sorts tasks and exports only explicit answer fields, excluding keys and action tokens', () => {
  const report = prepare({ title: 'Проверочная работа', apiKey: 'secret-key', items: [item(2, { action_token: 'secret-token', apiKey: 'secret-key' }), item(1)] });
  assert.deepEqual(report.items.map((row) => row.taskNum), [1, 2]);
  assert.equal(JSON.stringify(report).includes('secret'), false);
  assert.equal(report.items[0].confirmed, false);
});

test('remote images, SVG and disguised SVG are excluded from PDF data', () => {
  for (const image of ['https://example.com/track.png', 'data:image/svg+xml;base64,' + btoa('<svg/>'), 'data:image/png;base64,' + btoa('<svg onload="alert(1)"/>')]) {
    const report = prepare({ items: [{ ...item(1), previewImg: image }] });
    assert.equal(report.items[0].image, ''); assert.equal(report.droppedImages, 1);
  }
});

test('empty reports and oversized item lists fail clearly', () => {
  assert.throws(() => prepare({ items: [] }), /хотя бы одно/);
  assert.throws(() => prepare({ items: Array.from({ length: 101 }, () => item(1)) }), /100 заданий/);
});

async function viewer(report) {
  const dom = new JSDOM(fs.readFileSync('extension/report.html', 'utf8'), { runScripts: 'outside-only', url: 'https://extension.invalid/report.html?id=test' });
  const context = dom.getInternalVMContext();
  dom.window.chrome = { runtime: { sendMessage: async () => ({ ok: true, report }) } };
  dom.window.HTMLImageElement.prototype.decode = async () => {};
  vm.runInContext(fs.readFileSync('extension/vendor/katex/katex.min.js', 'utf8'), context);
  vm.runInContext(fs.readFileSync('extension/report.js', 'utf8'), context);
  await tick(); return dom;
}

test('PDF preview renders Cyrillic and formulas; HTML in answers remains inert text', async () => {
  const malicious = '<img src=x onerror="window.attacked=true"><script>window.attacked=true</script>';
  const report = prepare({ title: malicious, items: [item(1, { question: 'Решите $\\frac{x}{2}=3$', answer: malicious, explanation: '$\\href{javascript:alert(1)}{link}$' })] });
  const dom = await viewer(report); const document = dom.window.document;
  assert.equal(document.querySelectorAll('#tasks script, #tasks img, #tasks a[href]').length, 0);
  assert.ok(document.querySelector('#tasks .katex'));
  assert.ok(document.querySelector('.answer-body').textContent.includes(malicious));
  assert.equal(dom.window.attacked, undefined);
  assert.equal(document.getElementById('print').disabled, false);
  assert.equal(document.getElementById('report').getAttribute('aria-busy'), 'false');
  dom.window.close();
});

test('PDF options affect explanation, images and pagination; save invokes local print', async () => {
  const dom = await viewer(prepare({ title: 'Математика', items: [item(1)] }));
  const document = dom.window.document; let printed = 0;
  dom.window.print = () => { printed++; };
  const explanations = document.getElementById('show-explanations'); explanations.checked = false; explanations.dispatchEvent(new dom.window.Event('change'));
  const pagination = document.getElementById('one-per-page'); pagination.checked = true; pagination.dispatchEvent(new dom.window.Event('change'));
  assert.ok(document.getElementById('report').classList.contains('no-explanations'));
  assert.ok(document.getElementById('report').classList.contains('one-per-page'));
  document.getElementById('print').click(); await tick();
  assert.equal(printed, 1); assert.equal(document.getElementById('print').disabled, false);
  dom.window.close();
});
