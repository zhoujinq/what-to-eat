import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

test('候选加固回归：恢复默认去重、确认与清空后的焦点、复制备用路径焦点', async t => {
  const { server, baseUrl } = await startStaticServer();
  const browser = await launchBrowser();
  t.after(() => { browser.close(); server.close(); });

  const waitForReady = async () => {
    for (let i = 0; i < 80; i += 1) {
      if (await browser.evalJs("Boolean(window.WaimaiCore && document.getElementById('menuCount')?.textContent.includes('道菜'))")) return;
      await delay(100);
    }
    throw new Error('页面没有就绪');
  };
  const openWith = async state => {
    await browser.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await browser.cdp('Page.navigate', { url: baseUrl + '/' });
    await waitForReady();
    await browser.evalJs('localStorage.clear()');
    if (state) await browser.evalJs('localStorage.setItem(' + JSON.stringify(KEY) + ', ' + JSON.stringify(JSON.stringify(state)) + ')');
    await browser.cdp('Page.reload');
    await waitForReady();
  };
  const pressEnter = async () => {
    await browser.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await browser.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  };
  const active = () => browser.evalJs("(() => { const a = document.activeElement; return { tag: a.tagName, id: a.id, action: a.dataset?.action || '' }; })()");
  const menuNames = async () => JSON.parse(await browser.evalJs("JSON.stringify([...document.querySelectorAll('.menu-name')].map(e => e.textContent))"));
  const storedFoods = async () => JSON.parse(await browser.evalJs("JSON.stringify(JSON.parse(localStorage.getItem('" + KEY + "')).foods)"));

  await t.test('恢复默认菜库时，与默认菜重名的自定义菜不再重复出现', async () => {
    await openWith({ foods: [custom('custom-x', '香菇滑鸡饭'), custom('custom-y', '楼下猪脚饭')] });
    await browser.evalJs("document.getElementById('restoreDefaults').click()");
    await delay(80);
    const names = await menuNames();
    assert.equal(names.filter(name => name === '香菇滑鸡饭').length, 1, names.join('|'));
    assert.ok(names.includes('楼下猪脚饭'), names.join('|'));
    assert.equal(names.length, 13, names.join('|'));
    const pool = await browser.evalJs("document.getElementById('wheel').getAttribute('aria-label')");
    assert.equal(pool.split('香菇滑鸡饭').length - 1, 1, pool);
  });

  await t.test('恢复默认菜库时，自定义菜占用默认菜 id 也不会产生重复 id，且仍可删除', async () => {
    await openWith({
      foods: [custom('rice-chicken', '我的私房菜')],
      history: [{ id: 'h1', foodId: 'rice-chicken', foodName: '我的私房菜', createdAt: '', accepted: false }]
    });
    await browser.evalJs("document.getElementById('restoreDefaults').click()");
    await delay(80);
    const foods = await storedFoods();
    const ids = foods.map(food => food.id);
    assert.equal(new Set(ids).size, ids.length, JSON.stringify(ids));
    assert.equal(foods.length, 13);
    const mine = foods.find(food => food.name === '我的私房菜');
    assert.ok(mine && mine.custom, JSON.stringify(foods));
    const historyName = await browser.evalJs("document.querySelector('.history-name')?.textContent");
    assert.equal(historyName, '我的私房菜');
    await browser.evalJs("[...document.querySelectorAll('button[data-action=delete]')].find(b => b.dataset.id === " + JSON.stringify(mine.id) + ").click()");
    await delay(80);
    const after = await menuNames();
    assert.ok(!after.includes('我的私房菜'), after.join('|'));
    assert.equal(after.length, 12, after.join('|'));
  });

  await t.test('键盘确认「就吃这个」后，焦点不掉回页面开头', async () => {
    await openWith();
    await browser.evalJs("document.getElementById('spinButton').click()");
    await delay(300);
    await browser.evalJs("document.getElementById('acceptButton').focus()");
    await pressEnter();
    await delay(100);
    assert.equal(await browser.evalJs("document.getElementById('acceptButton').disabled"), true);
    const info = await active();
    assert.notEqual(info.tag, 'BODY', JSON.stringify(info));
  });

  await t.test('键盘清空记录后，焦点不掉回页面开头', async () => {
    await openWith();
    await browser.evalJs("document.getElementById('spinButton').click()");
    await delay(300);
    await browser.evalJs("document.getElementById('clearHistory').focus()");
    await pressEnter();
    await delay(100);
    assert.equal(await browser.evalJs("document.querySelectorAll('.history-item').length"), 0);
    assert.equal(await browser.evalJs("document.getElementById('clearHistory').disabled"), true);
    const info = await active();
    assert.notEqual(info.tag, 'BODY', JSON.stringify(info));
  });

  await t.test('剪贴板不可用而走备用复制时，焦点仍留在复制按钮上', async () => {
    await openWith();
    await browser.evalJs("document.getElementById('spinButton').click()");
    await delay(300);
    await browser.evalJs("navigator.clipboard.writeText = async () => { throw new Error('denied'); }; document.execCommand = () => true;");
    await browser.evalJs("document.getElementById('copyButton').focus()");
    await pressEnter();
    await delay(150);
    assert.equal(await browser.evalJs("document.querySelectorAll('textarea').length"), 0);
    const info = await active();
    assert.equal(info.id, 'copyButton', JSON.stringify(info));
  });

  await t.test('页面运行无控制台错误', async () => {
    assert.deepEqual(browser.errors, []);
  });
});
