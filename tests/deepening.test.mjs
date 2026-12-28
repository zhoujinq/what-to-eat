import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const KEY = 'what-to-eat:v0.1.0';

function loadCore() {
  const match = html.match(/<script id="core-logic">([\s\S]*?)<\/script>/);
  assert.ok(match, '缺少核心脚本');
  const sandbox = { window: {}, console };
  vm.createContext(sandbox);
  vm.runInContext(match[1], sandbox);
  return sandbox.window.WaimaiCore;
}

test('存档里重复的历史记录 id 会被改成互不相同，记录本身保留', () => {
  const core = loadCore();
  const state = core.normalizeState({
    history: [
      { id: 'h1', foodId: 'rice-chicken', foodName: '香菇滑鸡饭', createdAt: '', accepted: false },
      { id: 'h1', foodId: 'noodle-beef', foodName: '兰州牛肉面', createdAt: '', accepted: false },
      { id: 'h2', foodId: 'noodle-hot', foodName: '重庆小面', createdAt: '', accepted: true }
    ]
  });
  const ids = Array.from(state.history, item => item.id);
  assert.equal(state.history.length, 3);
  assert.equal(new Set(ids).size, 3);
  assert.equal(ids[0], 'h1');
  assert.equal(ids[2], 'h2');
  assert.deepEqual(Array.from(state.history, item => item.foodId), ['rice-chicken', 'noodle-beef', 'noodle-hot']);
});

const MIME = { '.html': 'text/html; charset=utf-8' };

function findChrome() {
  for (const p of [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean)) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Headless Chrome binary not found');
}

function startStaticServer() {
  const server = http.createServer((req, res) => {
    const full = path.join(ROOT, 'index.html');
    res.writeHead(200, { 'Content-Type': MIME['.html'] });
    fs.createReadStream(full).pipe(res);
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

test('深化回归：复制时间、抽取中开关、重复历史 id、菜单焦点', async t => {
  const { server, baseUrl } = await startStaticServer();
  const browser = await launchBrowser();
  t.after(() => { browser.close(); server.close(); });

  const motion = value => browser.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
  const waitForReady = async () => {
    for (let i = 0; i < 80; i += 1) {
      if (await browser.evalJs("Boolean(window.WaimaiCore && document.getElementById('menuCount')?.textContent.includes('道菜'))")) return;
      await delay(100);
    }
    throw new Error('页面没有就绪');
  };
  const openWith = async state => {
    await motion('reduce');
    await browser.cdp('Page.navigate', { url: baseUrl + '/' });
    await waitForReady();
    await browser.evalJs('localStorage.clear()');
    if (state) await browser.evalJs('localStorage.setItem(' + JSON.stringify(KEY) + ', ' + JSON.stringify(JSON.stringify(state)) + ')');
    await browser.cdp('Page.reload');
    await waitForReady();
  };
  const activeInfo = "(() => { const a = document.activeElement; return { tag: a.tagName, action: a.dataset?.action || '', id: a.dataset?.id || '', summary: a.tagName === 'SUMMARY' }; })()";

  await t.test('复制结果里的决定时间是这次抽中的时间，不是复制时的时间', async () => {
    const createdAt = '2026-12-20T04:05:00.000Z';
    await openWith({ history: [{ id: 'h1', foodId: 'rice-chicken', foodName: '香菇滑鸡饭', createdAt, accepted: false }], lastResultId: 'rice-chicken' });
    await browser.evalJs("window.__copied = null; navigator.clipboard.writeText = async text => { window.__copied = text; };");
    await browser.evalJs("document.getElementById('copyButton').click()");
    await delay(150);
    const copied = await browser.evalJs('window.__copied');
    const expected = await browser.evalJs("(() => { const d = new Date('" + createdAt + "'); const p = n => String(n).padStart(2, '0'); return d.getFullYear() + '/' + p(d.getMonth() + 1) + '/' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()); })()");
    assert.ok(copied && copied.includes('决定时间：' + expected), '复制内容：' + copied);
  });

  await t.test('刷新后复制旧结果，决定时间仍取记录里的时间', async () => {
    await openWith();
    await browser.evalJs("document.getElementById('spinButton').click()");
    await delay(300);
    const saved = JSON.parse(await browser.evalJs('localStorage.getItem(' + JSON.stringify(KEY) + ')'));
    saved.history[0].createdAt = '2026-12-01T01:02:00.000Z';
    await browser.evalJs('localStorage.setItem(' + JSON.stringify(KEY) + ', ' + JSON.stringify(JSON.stringify(saved)) + ')');
    await browser.cdp('Page.reload');
    await waitForReady();
    await browser.evalJs("window.__copied = null; navigator.clipboard.writeText = async text => { window.__copied = text; };");
    await browser.evalJs("document.getElementById('copyButton').click()");
    await delay(150);
    const copied = await browser.evalJs('window.__copied');
    assert.ok(copied && copied.includes('决定时间：2026/12/01 09:02'), '复制内容：' + copied);
  });

  await t.test('抽取过程中点菜库开关，开关显示与实际启用状态保持一致', async () => {
    await openWith();
    await motion('no-preference');
    await browser.evalJs("document.getElementById('spinButton').click()");
    await delay(200);
    await browser.evalJs("document.querySelector('input[data-action=toggle]').click()");
    await delay(2100);
    const after = await browser.evalJs("JSON.stringify({ checked: document.querySelector('input[data-action=toggle]').checked, count: document.getElementById('menuCount').textContent, disabled: JSON.parse(localStorage.getItem('" + KEY + "')).foods[0].disabled })");
    const info = JSON.parse(after);
    assert.equal(info.disabled, false);
    assert.equal(info.checked, true, '开关显示成了停用，但菜仍启用：' + after);
  });

  await t.test('重复历史 id 时，就吃这个只标记当前结果那一条', async () => {
    await openWith({
      history: [
        { id: 'h1', foodId: 'rice-chicken', foodName: '香菇滑鸡饭', createdAt: '', accepted: false },
        { id: 'h1', foodId: 'noodle-beef', foodName: '兰州牛肉面', createdAt: '', accepted: false }
      ],
      lastResultId: 'noodle-beef'
    });
    await browser.evalJs("document.getElementById('acceptButton').click()");
    await delay(80);
    const statuses = await browser.evalJs("JSON.stringify([...document.querySelectorAll('.history-item')].map(li => li.querySelector('.history-name').textContent + ':' + li.querySelector('.history-status').textContent))");
    assert.deepEqual(JSON.parse(statuses), ['香菇滑鸡饭:转到了', '兰州牛肉面:已决定']);
  });

  await t.test('键盘切换菜库开关后，焦点仍在同一个开关上', async () => {
    await openWith();
    await browser.evalJs("document.querySelectorAll('input[data-action=toggle]')[2].focus()");
    const targetId = await browser.evalJs("document.activeElement.dataset.id");
    await browser.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' });
    await browser.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
    await delay(80);
    const active = await browser.evalJs(activeInfo);
    assert.equal(active.action, 'toggle', JSON.stringify(active));
    assert.equal(active.id, targetId);
    assert.equal(await browser.evalJs("document.querySelectorAll('input[data-action=toggle]')[2].checked"), false);
  });

  await t.test('键盘删除自定义菜后，焦点移到相邻的菜库开关而不是页面开头', async () => {
    await openWith();
    await browser.evalJs("(() => { const f = document.getElementById('foodForm'); f.elements.name.value = '测试菜甲'; f.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); })()");
    await delay(80);
    await browser.evalJs("document.querySelector('button[data-action=delete]').focus()");
    await browser.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
    await browser.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await delay(80);
    assert.equal(await browser.evalJs("document.getElementById('menuCount').textContent.includes('12 道菜')"), true);
    const active = await browser.evalJs(activeInfo);
    assert.notEqual(active.tag, 'BODY', JSON.stringify(active));
    assert.equal(active.action, 'toggle', JSON.stringify(active));
  });

  await t.test('两种视口无横向溢出且无控制台错误', async () => {
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await browser.cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
      await openWith();
      const size = await browser.evalJs('({ scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth })');
      assert.ok(size.scrollW <= size.innerW, width + ' 横向溢出 ' + size.scrollW);
    }
    assert.deepEqual(browser.errors, []);
  });
});
