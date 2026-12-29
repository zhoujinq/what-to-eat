import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const KEY = 'what-to-eat:v0.1.0';

function findChrome() {
  for (const p of [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean)) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Headless Chrome binary not found');
}

function startStaticServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(path.join(ROOT, 'index.html')).pipe(res);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, baseUrl: 'http://127.0.0.1:' + server.address().port })));
}

async function launchBrowser() {
  const chrome = spawn(findChrome(), ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', '--window-size=1440,900', 'about:blank'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    chrome.stderr.on('data', chunk => {
      buf += chunk.toString();
      const match = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) resolve(match[1]);
    });
    chrome.on('exit', code => reject(new Error('Chrome exited ' + code)));
  });
  const targets = await (await fetch('http://127.0.0.1:' + new URL(wsUrl).port + '/json/list')).json();
  const ws = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
  await new Promise(resolve => ws.addEventListener('open', resolve, { once: true }));
  let msgId = 0;
  const pending = new Map();
  const errors = [];
  ws.addEventListener('message', event => {
    const data = JSON.parse(event.data);
    if (data.id && pending.has(data.id)) {
      const { resolve, reject } = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) reject(new Error(JSON.stringify(data.error)));
      else resolve(data.result);
    } else if (data.method === 'Runtime.consoleAPICalled' && data.params.type === 'error') {
      errors.push('console');
    } else if (data.method === 'Runtime.exceptionThrown') {
      errors.push(data.params.exceptionDetails?.exception?.description || 'exception');
    }
  });
  const cdp = (method, params = {}) => {
    const id = ++msgId;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  };
  const evalJs = async expression => {
    const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  };
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  return { cdp, evalJs, errors, close() { ws.close(); chrome.kill(); } };
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const custom = (id, name) => ({ id, name, category: '米饭', taste: '咸香', price: 24, eta: 30, note: '', custom: true, disabled: false });

function loadCore() {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const match = html.match(/<script id="core-logic">([\s\S]*?)<\/script>/);
  assert.ok(match);
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(match[1], sandbox);
  return sandbox.window.WaimaiCore;
}

test('读档把转盘角度归一化到一圈以内，巨大量级角度也不会让指针停错格', () => {
  const core = loadCore();
  for (const angle of [0, 12.5, 359.5, 360, 765.5, 1e20, 1e20 + 65536, Number.MAX_VALUE]) {
    const state = core.normalizeState({ rotation: angle });
    assert.ok(state.rotation >= 0 && state.rotation < 360, String(angle) + ' -> ' + state.rotation);
    assert.equal(state.rotation, angle % 360);
    for (let index = 0; index < 12; index += 1) {
      const next = core.computeSpinRotation(state.rotation, index, 12, () => 0.5);
      const sector = Math.floor((((-next % 360) + 360) % 360) / 30);
      assert.equal(sector, index, '角度 ' + angle + '，应停在第 ' + index + ' 格');
    }
  }
  for (const angle of [-1, NaN, Infinity, '90', null]) assert.equal(core.normalizeState({ rotation: angle }).rotation, 0);
});

test('读档严格解析停用和确认标记，字符串 false 不再当成 true', () => {
  const core = loadCore();
  const cases = [
    [true, true], [false, false], ['true', true], ['false', false],
    [undefined, false], [null, false], ['', false], ['yes', false], [[], false], [{}, false]
  ];
  for (const [value, expected] of cases) {
    const state = core.normalizeState({
      foods: [{ ...custom('custom-a', '楼下猪脚饭'), disabled: value }],
      history: [{ id: 'h1', foodId: 'custom-a', foodName: '楼下猪脚饭', createdAt: '', accepted: value }]
    });
    assert.equal(state.foods[0].disabled, expected, 'disabled = ' + JSON.stringify(value));
    assert.equal(state.history[0].accepted, expected, 'accepted = ' + JSON.stringify(value));
  }
});

test('读档时上次结果若已停用则清除当前结果，历史记录保留', () => {
  const core = loadCore();
  const history = [{ id: 'h1', foodId: 'custom-a', foodName: '楼下猪脚饭', createdAt: '', accepted: true }];
  const disabled = core.normalizeState({ foods: [{ ...custom('custom-a', '楼下猪脚饭'), disabled: true }], history, lastResultId: 'custom-a' });
  assert.equal(disabled.lastResultId, null);
  assert.equal(disabled.history.length, 1);
  assert.equal(disabled.history[0].accepted, true);
  const enabled = core.normalizeState({ foods: [custom('custom-a', '楼下猪脚饭')], history, lastResultId: 'custom-a' });
  assert.equal(enabled.lastResultId, 'custom-a');
});

test('页面回归：多页面同步与停用结果', async t => {
  const { server, baseUrl } = await startStaticServer();
  const browser = await launchBrowser();
  t.after(() => { browser.close(); server.close(); });
  const { cdp, evalJs } = browser;

  async function until(expression, description = expression) {
    for (let i = 0; i < 100; i += 1) {
      if (await evalJs('Boolean(' + expression + ')')) return;
      await delay(50);
    }
    throw new Error('等待超时：' + description);
  }

  const ready = "Boolean(window.WaimaiCore && document.getElementById('menuCount')?.textContent.includes('道菜'))";
  async function openWith(state, motion = 'reduce') {
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: motion }] });
    await evalJs('window.__oldPage = true');
    await cdp('Page.navigate', { url: baseUrl + '/' });
    await until('!window.__oldPage && ' + ready);
    await evalJs('localStorage.clear(); localStorage.setItem(' + JSON.stringify(KEY) + ', ' + JSON.stringify(JSON.stringify(state || {})) + '); window.__oldPage = true;');
    await cdp('Page.reload');
    await until('!window.__oldPage && ' + ready);
  }

  // 两个同源页面共用 localStorage，用 iframe 作为第二个页面。
  async function addSecondPage() {
    await evalJs("(() => { const f = document.createElement('iframe'); f.id = 'second'; f.src = '/second'; document.body.append(f); })()");
    await until("document.getElementById('second').contentWindow?.WaimaiCore && document.getElementById('second').contentDocument.getElementById('menuCount')?.textContent.includes('道菜')");
  }
  const doc = who => who === 'second' ? "document.getElementById('second').contentDocument" : 'document';
  const click = (id, who = 'first') => evalJs(doc(who) + '.getElementById(' + JSON.stringify(id) + ').click()');
  const stored = () => evalJs('JSON.parse(localStorage.getItem(' + JSON.stringify(KEY) + '))');
  const text = (id, who = 'first') => evalJs(doc(who) + '.getElementById(' + JSON.stringify(id) + ').textContent');
  function addFood(name, who = 'first') {
    return evalJs('(() => { const d = ' + doc(who) + "; const f = d.getElementById('foodForm'); f.elements.name.value = " + JSON.stringify(name) + "; f.requestSubmit(); })()");
  }
  const hasFood = (name, who = 'first') => "[... " + doc(who) + ".querySelectorAll('.menu-name')].some(e => e.textContent === " + JSON.stringify(name) + ")";

  await t.test('刷新后上次结果已停用时，结果卡回到未抽取状态，历史仍在', async () => {
    const core = loadCore();
    const foods = core.DEFAULT_FOODS.map(food => ({ ...food, disabled: food.id === 'rice-chicken' }));
    await openWith({
      foods,
      history: [{ id: 'h1', foodId: 'rice-chicken', foodName: '香菇滑鸡饭', createdAt: '', accepted: false }],
      lastResultId: 'rice-chicken'
    });
    assert.equal(await text('resultName'), '还没转，先别点单');
    assert.equal(await evalJs("document.getElementById('resultActions').hidden"), true);
    assert.equal(await evalJs("document.querySelector('.history-name').textContent"), '香菇滑鸡饭');

    await openWith({
      history: [{ id: 'h1', foodId: 'rice-chicken', foodName: '香菇滑鸡饭', createdAt: '', accepted: 'false' }],
      lastResultId: 'rice-chicken'
    });
    assert.equal(await text('resultName'), '香菇滑鸡饭');
    assert.equal(await evalJs("document.getElementById('resultActions').hidden"), false);
    assert.equal(await evalJs("document.getElementById('acceptButton').disabled"), false);
  });

  await t.test('两个页面交替加菜会保留两边的改动，并保留未提交的输入和焦点', async () => {
    await openWith();
    await addSecondPage();
    await evalJs("document.getElementById('second').contentDocument.getElementById('foodName').value = '还没提交'; [...document.querySelectorAll('input[data-action=toggle]')].find(e => e.dataset.id === 'noodle-beef').focus();");
    await addFood('第一页猪脚饭');
    await until(hasFood('第一页猪脚饭', 'second'));
    assert.equal(await evalJs("document.getElementById('second').contentDocument.getElementById('foodName').value"), '还没提交');
    await evalJs("[...document.querySelectorAll('input[data-action=toggle]')].find(e => e.dataset.id === 'noodle-beef').focus()");
    await addFood('第二页牛肉饭', 'second');
    await until(hasFood('第二页牛肉饭'));
    const names = (await stored()).foods.map(food => food.name);
    assert.ok(names.includes('第一页猪脚饭') && names.includes('第二页牛肉饭'), names.join('|'));
    assert.equal(await evalJs('document.activeElement.dataset.id'), 'noodle-beef');

    await evalJs("(() => { const d = document.getElementById('second').contentDocument; const f = d.getElementById('tasteFilter'); f.value = '清淡'; f.dispatchEvent(new Event('change', { bubbles: true })); })()");
    await until("document.getElementById('tasteFilter').value === '清淡'");
    await click('spinButton');
    await until("!document.getElementById('resultActions').hidden");
    await until("!document.getElementById('second').contentDocument.getElementById('resultActions').hidden");
    assert.equal(await text('resultName', 'second'), await text('resultName'));
    await click('acceptButton', 'second');
    await until("document.getElementById('acceptButton').disabled");
    await click('clearHistory');
    await until("document.getElementById('second').contentDocument.querySelectorAll('.history-item').length === 0");
    assert.equal(await text('resultName', 'second'), '还没转，先别点单');
  });

  await t.test('同步通知还没送达时，下一次操作也会基于最新存档', async () => {
    await openWith();
    // 同一页面直接改存档不会触发自身的 storage 事件，用来模拟通知尚未送达。
    await evalJs("(() => { const foods = window.WaimaiCore.DEFAULT_FOODS.map(f => ({ ...f })); foods.push(" + JSON.stringify(custom('custom-late', '另一页新菜')) + "); localStorage.setItem(" + JSON.stringify(KEY) + ", JSON.stringify({ foods })); })()");
    await addFood('本页新菜');
    const names = (await stored()).foods.map(food => food.name);
    assert.ok(names.includes('另一页新菜') && names.includes('本页新菜'), names.join('|'));
  });

  await t.test('抽取过程中另一页面加菜，转完后两边的菜和抽取记录都保留', async () => {
    await openWith(null, 'no-preference');
    await addSecondPage();
    await click('spinButton');
    await delay(100);
    await addFood('转动时加入的菜', 'second');
    await delay(150);
    await until("document.getElementById('spinButton').textContent.includes('转一下')");
    await delay(100);
    const saved = await stored();
    assert.ok(saved.foods.some(food => food.name === '转动时加入的菜'));
    assert.equal(saved.history.length, 1);
    await until(hasFood('转动时加入的菜'));
    assert.equal(await evalJs("document.getElementById('spinButton').disabled"), false);
  });

  await t.test('只有一道菜时另一页面再抽一次，本页确认的是最新那条记录', async () => {
    await openWith({ foods: [custom('custom-a', '楼下猪脚饭')] });
    await click('spinButton');
    await until("!document.getElementById('resultActions').hidden");
    await click('acceptButton');
    await addSecondPage();
    await click('spinButton', 'second');
    await until("document.getElementById('second').contentDocument.querySelectorAll('.history-item').length === 2");
    await until("document.querySelectorAll('.history-item').length === 2");
    assert.equal(await evalJs("document.getElementById('acceptButton').disabled"), false);
    await click('acceptButton');
    const saved = await stored();
    assert.deepEqual(saved.history.map(item => item.accepted), [true, true]);
  });

  await t.test('抽取过程中另一页面确认旧结果，本次洗好的随机袋不会丢失', async () => {
    await openWith({
      history: [{ id: 'h1', foodId: 'rice-chicken', foodName: '香菇滑鸡饭', createdAt: '', accepted: false }],
      lastResultId: 'rice-chicken',
      rotation: 1e20
    }, 'no-preference');
    await addSecondPage();
    await click('spinButton');
    await click('acceptButton', 'second');
    await delay(100);
    await until("!document.getElementById('spinButton').textContent.includes('WAIT')");
    await delay(100);
    const saved = await stored();
    assert.equal(saved.history.length, 2);
    assert.equal(saved.history.find(item => item.id === 'h1').accepted, true);
    assert.equal(saved.bag.length, 11);
    assert.ok(!saved.bag.includes(saved.lastResultId));
  });

  await t.test('抽取过程中另一页面停用或删除抽中的菜，结束后不显示该菜', async () => {
    for (const action of ['toggle', 'delete']) {
      await openWith({ foods: [custom('custom-a', '楼下猪脚饭')] }, 'no-preference');
      await addSecondPage();
      await click('spinButton');
      await evalJs("document.getElementById('second').contentDocument.querySelector('[data-action=" + JSON.stringify(action) + "]').click()");
      await delay(100);
      await until("!document.getElementById('spinButton').textContent.includes('WAIT')");
      await delay(100);
      const saved = await stored();
      assert.equal(saved.lastResultId, null, action);
      assert.equal(await text('resultName'), '还没转，先别点单');
      assert.equal(await evalJs("document.getElementById('resultActions').hidden"), true);
      assert.equal(saved.history.length, action === 'delete' ? 0 : 1);
    }
  });

  await t.test('另一页面写入损坏存档时回到默认状态，浏览器禁止保存时仍能连续操作', async () => {
    await openWith({ foods: [custom('custom-a', '楼下猪脚饭')] });
    await addSecondPage();
    await evalJs("document.getElementById('second').contentWindow.localStorage.setItem(" + JSON.stringify(KEY) + ", '{bad json')");
    await until("document.getElementById('menuCount').textContent === '12 道菜 · 12 道启用'");

    await evalJs("(() => { const original = Storage.prototype.setItem; window.__restoreStorage = () => { Storage.prototype.setItem = original; }; Storage.prototype.setItem = function() { throw new Error('quota'); }; })()");
    try {
      await addFood('保存失败的菜一');
      await addFood('保存失败的菜二');
      assert.equal(await evalJs(hasFood('保存失败的菜一')), true);
      assert.equal(await evalJs(hasFood('保存失败的菜二')), true);
    } finally {
      await evalJs('window.__restoreStorage()');
    }
  });

  await t.test('无关的存储变化不影响页面，另一页面清空全部存储后恢复默认', async () => {
    await openWith({ foods: [custom('custom-a', '楼下猪脚饭')] });
    await addSecondPage();
    await evalJs("(() => { const w = document.getElementById('second').contentWindow; w.localStorage.setItem('unrelated', '1'); w.sessionStorage.setItem(" + JSON.stringify(KEY) + ", '{}'); })()");
    await delay(150);
    assert.equal(await text('menuCount'), '1 道菜 · 1 道启用');
    await evalJs("document.getElementById('second').contentWindow.localStorage.clear()");
    await until("document.getElementById('menuCount').textContent === '12 道菜 · 12 道启用'");
    assert.equal(await evalJs('localStorage.getItem(' + JSON.stringify(KEY) + ')'), null);
  });

  await t.test('页面运行无控制台错误', async () => {
    assert.deepEqual(browser.errors, []);
  });
});
