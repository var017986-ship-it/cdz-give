const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(page, script) {
  const dom = new JSDOM(fs.readFileSync('extension/'+page,'utf8'), { runScripts:'outside-only', url:'https://preview.invalid/'+page });
  const context = dom.getInternalVMContext();
  vm.runInContext(fs.readFileSync('tests/fixtures/ui-chrome.js','utf8'),context);
  dom.window.close = () => {};
  vm.runInContext(fs.readFileSync('extension/'+script,'utf8'),context);
  return dom;
}
test('redesigned popup preserves actions, settings and the automatic helper toggle',async()=>{
  const dom=fixture('popup.html','popup.js'); const document=dom.window.document;
  const actions={ 'btn-screen':'TRIGGER_SOLVE_SCREEN','btn-walk':'TRIGGER_SCROLL_ALL','btn-autopilot':'TRIGGER_AUTOPILOT','btn-pdf':'TRIGGER_EXPORT_PDF','btn-area':'TRIGGER_AREA_SELECT','btn-open':'OPEN_PANEL' };
  for(const [id,type] of Object.entries(actions)) { document.getElementById(id).click(); await tick(); assert.ok(dom.window.cdzPreviewCalls.some(call=>call.type===type),id); }
  document.getElementById('btn-ai-options').click(); await tick(); assert.ok(dom.window.cdzPreviewCalls.some(call=>call.type==='OPEN_OPTIONS'));
  const toggle=document.getElementById('auto-helper-toggle'); toggle.checked=true; toggle.dispatchEvent(new dom.window.Event('change')); await tick();
  assert.ok(dom.window.cdzPreviewCalls.some(call=>call.type==='STORAGE_SET_UI_PREFS'&&call.prefs.settings.mode==='auto'));
  assert.ok(dom.window.cdzPreviewCalls.some(call=>call.type==='SET_AUTO_HELPER_MODE'&&call.enabled===true));
  assert.equal(document.getElementById('err').hidden,true);
});
test('redesigned settings save the chosen model and clear the key field without enabling sharing or submission',async()=>{
  const dom=fixture('options.html','options.js'); const document=dom.window.document; await tick();
  assert.equal(document.getElementById('auto-submit').checked,false); assert.equal(document.getElementById('sharing').checked,false);
  document.getElementById('key').value='fake-design-test-key'; document.getElementById('model').value='example-model';
  document.getElementById('settings').dispatchEvent(new dom.window.Event('submit',{cancelable:true})); await tick();
  const saved=dom.window.cdzPreviewCalls.find(call=>call.type==='AI_SAVE_CONFIG');
  assert.equal(saved.config.model,'example-model'); assert.equal(saved.config.autoSubmit,false); assert.equal(saved.config.allowSharing,false);
  assert.equal(document.getElementById('key').value,''); assert.equal(document.getElementById('status').textContent,'Настройки сохранены.');
});
