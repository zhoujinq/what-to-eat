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

function fixture() {
  const core = loadCore();
  return {
    foods: [...core.DEFAULT_FOODS.map(f => ({ ...f })), custom('custom-a', '楼下猪脚饭'), custom('custom-b', '巷口黄焖鸡')],
    history: [
      { id: 'h2', foodId: 'custom-a', foodName: '楼下猪脚饭', createdAt: '2026-01-02T12:00:00.000Z', accepted: false },
      { id: 'h1', foodId: 'rice-chicken', foodName: '香菇滑鸡饭', createdAt: '2026-01-01T12:00:00.000Z', accepted: false }
    ],
    filters: { budget: 0, taste: '全部', category: '全部' },
    bag: [],
    lastResultId: 'custom-a',
    rotation: 0
  };
}

test('页面回归：保存失败后另一页面保存，两边改动都保留', async t => {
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
  const names = list => list.map(item => item.name);
  const historyIds = list => list.map(item => item.id);

  async function pair() {
    await openWith(fixture());
    await addSecondPage();
  }

  async function setBlocked(blocked) {
    if (blocked) {
      await evalJs("(() => { if (!window.__originalSet) { window.__originalSet = Storage.prototype.setItem; Storage.prototype.setItem = function(key) { if (key === " + JSON.stringify(KEY) + ") throw new Error('quota'); return window.__originalSet.apply(this, arguments); }; } })()");
    } else {
      await evalJs("(() => { if (window.__originalSet) { Storage.prototype.setItem = window.__originalSet; delete window.__originalSet; } })()");
    }
  }

  async function failed(action) {
    await setBlocked(true);
    await action();
  }

  function menuAction(action, id, who = 'first') {
    return evalJs("[..." + doc(who) + ".querySelectorAll('[data-action]')].find(e => e.dataset.action === " + JSON.stringify(action) + " && e.dataset.id === " + JSON.stringify(id) + ").click()");
  }

  function filter(id, value, who = 'first') {
    return evalJs("(() => { const f = " + doc(who) + ".getElementById(" + JSON.stringify(id) + "); f.value = " + JSON.stringify(value) + "; f.dispatchEvent(new Event('change', { bubbles: true })); })()");
  }

  const menuNames = (who = 'first') => evalJs("[..." + doc(who) + ".querySelectorAll('.menu-name')].map(e => e.textContent)");
  const historyNames = (who = 'first') => evalJs("[..." + doc(who) + ".querySelectorAll('.history-name')].map(e => e.textContent)");

  async function spinAndWait(who = 'first') {
    await click('spinButton', who);
    await until(doc(who) + ".getElementById('spinButton') && !" + doc(who) + ".getElementById('spinButton').textContent.includes('WAIT')");
    await delay(30);
  }

  // 等存储通知送达；远端标记菜用来确认第一页已经收到同步。
  async function syncMarker() {
    await addFood('同步标记菜', 'second');
    await until(hasFood('同步标记菜'));
  }

  t.afterEach(async () => { await setBlocked(false); });

  await t.test('本页加菜保存失败，另一页加菜后同步仍保留两边的菜并补存', async () => {
    await pair();
    await failed(() => addFood('本页未存菜'));
    await addFood('本页第二道未存菜');
    await setBlocked(false);
    await syncMarker();
    for (const name of ['本页未存菜', '本页第二道未存菜', '同步标记菜']) {
      assert.ok((await menuNames()).includes(name), '页面缺少 ' + name);
      assert.ok(names((await stored()).foods).includes(name), '存档缺少 ' + name);
    }
    await until(hasFood('本页未存菜', 'second'));
  });

  await t.test('持续无法保存时保留合并结果，通知未到就操作也不会丢失', async () => {
    await pair();
    await failed(() => addFood('持续失败菜'));
    await syncMarker();
    assert.ok((await menuNames()).includes('持续失败菜'));
    assert.ok(!names((await stored()).foods).includes('持续失败菜'));

    // 继续有另一页的改动到达，仍无法保存。
    await addFood('再次同步菜', 'second');
    await until(hasFood('再次同步菜'));
    assert.ok((await menuNames()).includes('持续失败菜'));

    // 同一页面直接写存档，模拟另一页的通知尚未送达。
    const latest = await stored();
    latest.foods.push(custom('custom-late', '通知未到的菜'));
    await evalJs("window.__originalSet.call(localStorage, " + JSON.stringify(KEY) + ", " + JSON.stringify(JSON.stringify(latest)) + ")");
    await setBlocked(false);
    await addFood('恢复后加的菜');
    const saved = names((await stored()).foods);
    for (const name of ['持续失败菜', '同步标记菜', '再次同步菜', '通知未到的菜', '恢复后加的菜']) {
      assert.equal(saved.filter(n => n === name).length, 1, name + ': ' + saved.join('|'));
    }
  });

  await t.test('未保存的删除和停用不会丢失，另一页的停用也会保留', async () => {
    await pair();
    await failed(() => menuAction('delete', 'custom-a'));
    await menuAction('toggle', 'noodle-beef');
    await menuAction('toggle', 'noodle-wonton', 'second');
    await syncMarker();
    await setBlocked(false);
    await addFood('触发补存菜');
    const saved = await stored();
    assert.ok(!saved.foods.some(f => f.id === 'custom-a'));
    assert.ok(!saved.history.some(h => h.foodId === 'custom-a'));
    assert.equal(saved.foods.find(f => f.id === 'noodle-beef').disabled, true);
    assert.equal(saved.foods.find(f => f.id === 'noodle-wonton').disabled, true);
  });

  await t.test('另一页删除菜品后，本页未保存的抽取不会让该菜复活', async () => {
    await pair();
    await failed(() => addFood('本页保留菜'));
    await menuAction('delete', 'custom-a', 'second');
    await setBlocked(false);
    await syncMarker();
    const saved = await stored();
    assert.ok(names(saved.foods).includes('本页保留菜'));
    assert.ok(!saved.foods.some(f => f.id === 'custom-a'));
    assert.ok(!saved.history.some(h => h.foodId === 'custom-a'));
  });

  await t.test('未保存的清空记录会生效，同时保留另一页新抽的记录', async () => {
    await pair();
    await failed(() => click('clearHistory'));
    await spinAndWait('second');
    const other = await stored();
    assert.equal(other.history.length, 3);
    const newId = other.history[0].id;
    await setBlocked(false);
    await syncMarker();
    assert.deepEqual(historyIds((await stored()).history), [newId]);
  });

  await t.test('另一页清空记录后，本页确认和旧记录不会复活', async () => {
    await pair();
    await failed(() => click('acceptButton'));
    await click('clearHistory', 'second');
    await setBlocked(false);
    await syncMarker();
    assert.deepEqual((await stored()).history, []);
    assert.deepEqual(await historyNames(), []);
  });

  await t.test('未保存的确认会保留，另一页新抽的记录也保留', async () => {
    await pair();
    await failed(() => click('acceptButton'));
    await setBlocked(false);
    await spinAndWait('second');
    const other = await stored();
    await until("document.querySelectorAll('.history-item').length === 3");
    await delay(50);
    const saved = await stored();
    assert.equal(saved.history.find(h => h.id === 'h2').accepted, true);
    assert.ok(saved.history.some(h => h.id === other.history[0].id));
  });

  await t.test('未保存的抽取记录与另一页的抽取记录合并，转盘指向当前结果', async () => {
    await pair();
    await delay(5);
    await failed(() => spinAndWait());
    const localName = await text('resultName');
    const localHistory = await historyNames();
    assert.equal(localHistory.length, 3);
    await spinAndWait('second');
    const other = await stored();
    await setBlocked(false);
    await syncMarker();
    const saved = await stored();
    assert.equal(saved.history.length, 4);
    assert.ok(saved.history.some(h => h.id === other.history[0].id));
    assert.equal(saved.history.filter(h => h.id === 'h1' || h.id === 'h2').length, 2);
    assert.ok(await historyNames().then(list => list.includes(localName)));
  });

  await t.test('保存失败后开始转动，转动期间另一页改动仍保留先前未保存的菜', async () => {
    await openWith(fixture(), 'no-preference');
    await addSecondPage();
    await failed(() => addFood('转动前未保存'));
    await click('spinButton');
    await addFood('转动中另一页', 'second');
    await until("!document.getElementById('spinButton').textContent.includes('WAIT')");
    await delay(50);
    const menu = await menuNames();
    assert.ok(menu.includes('转动前未保存'), menu.join('|'));
    assert.ok(menu.includes('转动中另一页'), menu.join('|'));
    assert.equal((await historyNames()).length, 3);
    await setBlocked(false);
    await syncMarker();
    const saved = await stored();
    assert.ok(names(saved.foods).includes('转动前未保存'));
    assert.ok(names(saved.foods).includes('转动中另一页'));
    assert.equal(saved.history.length, 3);
  });

  await t.test('筛选条件只合并本页改过的字段；两边加入同名菜不重复', async () => {
    await pair();
    await failed(() => filter('tasteFilter', '咸香'));
    await addFood('两边都加的菜');
    await filter('budgetFilter', '40', 'second');
    await addFood('两边都加的菜', 'second');
    await setBlocked(false);
    await syncMarker();
    const saved = await stored();
    assert.equal(saved.filters.taste, '咸香');
    assert.equal(saved.filters.budget, 40);
    assert.equal(saved.foods.filter(f => f.name === '两边都加的菜').length, 1);
  });

  await t.test('页面运行无控制台错误', async () => {
    assert.deepEqual(browser.errors, []);
  });
});
