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
const PREFIX = KEY + '.unreadable.';

test('页面回归：覆盖无法读取的存档前先备份原文', async t => {
  const { server, baseUrl } = await startStaticServer();
  const browser = await launchBrowser();
  t.after(() => { browser.close(); server.close(); });
  const { cdp, evalJs } = browser;
  const J = JSON.stringify;

  async function until(expression) {
    for (let i = 0; i < 100; i += 1) {
      if (await evalJs('Boolean(' + expression + ')')) return;
      await delay(50);
    }
    throw new Error('等待超时：' + expression);
  }
  const ready = "Boolean(window.WaimaiCore && document.getElementById('menuCount')?.textContent.includes('道菜'))";

  async function openWith(raw, motion = 'reduce') {
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: motion }] });
    await evalJs('window.__oldPage = true');
    await cdp('Page.navigate', { url: baseUrl + '/' });
    await until('!window.__oldPage && ' + ready);
    await evalJs('localStorage.clear();' + (raw === null ? '' : 'localStorage.setItem(' + J(KEY) + ',' + J(raw) + ');') + 'window.__oldPage = true;');
    await cdp('Page.reload');
    await until('!window.__oldPage && ' + ready);
    await instrument();
  }

  function instrument() {
    return evalJs('(() => {' +
      'window.__writes = []; window.__failBackup = null; window.__downloads = [];' +
      'const original = Storage.prototype.setItem;' +
      'Storage.prototype.setItem = function(key, value) {' +
      ' key = String(key); value = String(value);' +
      ' if (key.startsWith(' + J(PREFIX) + ')) {' +
      '   if (window.__failBackup === "throw") throw new DOMException("quota", "QuotaExceededError");' +
      '   if (window.__failBackup === "partial") return original.call(this, key, value.slice(0, 1));' +
      '   if (window.__failBackup === "silent") return;' +
      ' }' +
      ' if (key === ' + J(KEY) + ' && window.__failMain) throw new Error("quota");' +
      ' window.__writes.push({key, value});' +
      ' return original.call(this, key, value);' +
      '};' +
      'HTMLAnchorElement.prototype.click = function() {' +
      ' if (this.download) {' +
      '   const filename = this.download;' +
      '   window.__downloads.push(fetch(this.href).then(r => r.text()).then(text => ({filename, text})));' +
      ' }' +
      '};' +
      '})()');
  }

  const main = () => evalJs('localStorage.getItem(' + J(KEY) + ')');
  const backups = () => evalJs('Object.keys(localStorage).filter(k => k.startsWith(' + J(PREFIX) + ')).sort().map(k => ({key:k, value:localStorage.getItem(k)}))');
  const notice = () => evalJs('(() => { const n = document.getElementById("storageBackupNotice"); if (!n || n.hidden) return null; const r = n.getBoundingClientRect(); return {text:n.innerText, visible:r.width > 0 && r.height > 0 && getComputedStyle(n).display !== "none", left:r.left, right:r.right, width:document.documentElement.clientWidth}; })()');

  function filter(value = '咸香') {
    return evalJs('(() => { const f = document.getElementById("tasteFilter"); f.value = ' + J(value) + '; f.dispatchEvent(new Event("change", {bubbles:true})); })()');
  }
  function addFood(name, second = false) {
    const d = second ? 'document.getElementById("second").contentDocument' : 'document';
    return evalJs('(() => { const f = ' + d + '.getElementById("foodForm"); f.elements.name.value = ' + J(name) + '; f.requestSubmit(); })()');
  }
  async function addSecondPage() {
    await evalJs('(() => { const f = document.createElement("iframe"); f.id = "second"; f.src = "/second"; document.body.append(f); })()');
    await until('document.getElementById("second").contentWindow?.WaimaiCore && document.getElementById("second").contentDocument.getElementById("menuCount")?.textContent.includes("道菜")');
  }
  async function spin() {
    await evalJs('window.__spinBefore = document.getElementById("spinButton").textContent; document.getElementById("spinButton").click()');
  }
  async function downloadAll() {
    return evalJs('(async () => { window.__downloads = []; [...document.querySelectorAll("#storageBackupNotice button")].filter(b => b.textContent.includes("下载")).forEach(b => b.click()); return await Promise.all(window.__downloads); })()');
  }

  async function assertBackedUp(original) {
    const list = await backups();
    assert.deepEqual(list.map(b => b.value), [original], '无法读取的原文应完整备份：' + original);
    assert.notEqual(list[0].key, KEY);
    const saved = JSON.parse(await main());
    assert.ok(saved && typeof saved === 'object' && !Array.isArray(saved));
    const writes = await evalJs('window.__writes');
    const backupIndex = writes.findIndex(w => w.key === list[0].key && w.value === original);
    const mainIndex = writes.findIndex(w => w.key === KEY);
    if (backupIndex !== -1) assert.ok(backupIndex < mainIndex, '必须先备份再覆盖原存档');
    const n = await notice();
    assert.ok(n && n.visible, '应显示备份提示');
    assert.match(n.text, /备份/);
  }

  await t.test('截断 JSON 在修改筛选前完整备份，提示可下载原文且后续保存不重复备份', async () => {
    const original = '  {"foods":[{"id":"custom-a","name":"<img src=x onerror=alert(1)> 猪脚饭"}]\n';
    await openWith(original);
    assert.equal(await main(), original);
    assert.deepEqual(await backups(), []);
    await filter();
    await assertBackedUp(original);
    assert.equal(JSON.parse(await main()).filters.taste, '咸香');
    assert.equal(await evalJs('document.querySelectorAll("#storageBackupNotice img").length'), 0);
    const downloads = await downloadAll();
    assert.equal(downloads.length, 1);
    assert.equal(downloads[0].text, original);
    assert.ok(downloads[0].filename);
    await addFood('新加的菜');
    assert.equal((await backups()).length, 1);
    assert.ok((await notice())?.visible, '后续操作不应隐藏备份提示');

    const second = '[1, 2]';
    await evalJs('localStorage.setItem(' + J(KEY) + ',' + J(second) + '); window.__writes = [];');
    await filter('清淡');
    assert.deepEqual((await backups()).map(b => b.value).sort(), [original, second].sort());
  });

  await t.test('顶层为数组、null、字符串、数字或布尔值时，保存前备份原文', async () => {
    const values = ['[]', '[1,2,3]', 'null', '"broken"', '123', '0', 'false', 'true', '   '];
    for (const original of values) {
      await openWith(original);
      await addFood('测试加菜');
      await assertBackedUp(original);
      assert.ok(JSON.parse(await main()).foods.some(f => f.name === '测试加菜'));
    }
  });

  await t.test('转动转盘和清空记录也会先备份无法读取的存档', async () => {
    const original = '{"history":[';
    await openWith(original);
    await spin();
    await until('(() => { try { return JSON.parse(localStorage.getItem(' + J(KEY) + ')).history.length === 1; } catch { return false; } })()');
    await assertBackedUp(original);

    const valid = await main();
    await openWith(valid);
    const second = 'null';
    // 同一页面直接写入不会触发 storage 事件，模拟清空时存储中已是损坏原文。
    await evalJs('localStorage.setItem(' + J(KEY) + ',' + J(second) + '); window.__writes = [];');
    await evalJs('document.getElementById("clearHistory").click()');
    await assertBackedUp(second);
  });

  await t.test('备份失败或备份内容不完整时不覆盖原文，恢复后可重试并保留未保存改动', async () => {
    for (const mode of ['throw', 'partial', 'silent']) {
      const original = '{"foods":[{"name":"原文菜"}';
      await openWith(original);
      await evalJs('window.__failBackup = ' + J(mode));
      await addFood('未保存的菜');
      assert.equal(await main(), original, '备份失败时不得覆盖原文：' + mode);
      assert.equal((await evalJs('window.__writes')).filter(w => w.key === KEY).length, 0);
      const n = await notice();
      assert.ok(n && n.visible, '备份失败时应显示提示');
      assert.match(n.text, /备份.*失败|失败/);
      const downloads = await downloadAll();
      assert.ok(downloads.some(d => d.text === original));

      await filter('香辣');
      assert.equal(await main(), original);

      await evalJs('window.__failBackup = null');
      await addFood('恢复后的菜');
      if (mode !== 'partial') await assertBackedUp(original);
      else {
        const writes = await evalJs('window.__writes');
        const mainIndex = writes.findIndex(w => w.key === KEY);
        assert.ok(writes.slice(0, mainIndex).some(w => w.key.startsWith(PREFIX) && w.value === original));
      }
      assert.ok((await backups()).some(b => b.value === original));
      const saved = JSON.parse(await main());
      assert.ok(saved.foods.some(f => f.name === '未保存的菜'));
      assert.ok(saved.foods.some(f => f.name === '恢复后的菜'));
      assert.equal(saved.filters.taste, '香辣');
    }
  });

  await t.test('备份成功但保存失败后重试，复用已有备份', async () => {
    const original = '[broken';
    await openWith(original);
    await evalJs('window.__failMain = true');
    await addFood('稍后保存的菜');
    assert.equal(await main(), original);
    assert.deepEqual((await backups()).map(b => b.value), [original]);
    await evalJs('window.__failMain = false');
    await filter();
    await assertBackedUp(original);
    assert.ok(JSON.parse(await main()).foods.some(f => f.name === '稍后保存的菜'));
  });

  await t.test('缺失键、空字符串、合法空对象和局部无效的对象不创建备份', async () => {
    const values = [
      null,
      '',
      '{}',
      J({ foods: 'bad', filters: null, history: 42, bag: 'bad', rotation: 'bad' }),
      J({ foods: [], history: [], filters: { budget: 0, taste: '全部', category: '全部' }, bag: [], lastResultId: null, rotation: 0 })
    ];
    for (const original of values) {
      await openWith(original);
      await evalJs('window.__failBackup = "throw"');
      await filter();
      assert.deepEqual(await backups(), []);
      assert.equal(JSON.parse(await main()).filters.taste, '咸香');
      assert.equal(await notice(), null);
    }
  });

  await t.test('备份失败后另一页面写入新存档，仍合并两边改动', async () => {
    await openWith('{bad');
    await addSecondPage();
    await evalJs('window.__failBackup = "throw"');
    await addFood('备份失败未存菜');
    assert.equal(await main(), '{bad');
    await evalJs('window.__failBackup = null');
    await addFood('另一页的菜', true);
    await until('[...document.querySelectorAll(".menu-name")].some(e => e.textContent === "另一页的菜")');
    await until('(() => { try { const s = JSON.parse(localStorage.getItem(' + J(KEY) + ')); return s.foods.some(f => f.name === "备份失败未存菜") && s.foods.some(f => f.name === "另一页的菜"); } catch { return false; } })()');
    assert.deepEqual((await backups()).map(b => b.value), ['{bad']);
  });

  await t.test('转动期间另一页面写入损坏存档，结束时先备份再保存', async () => {
    await openWith('{}');
    await addSecondPage();
    const original = '{"foods":';
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
    await delay(50);
    await spin();
    await evalJs('document.getElementById("second").contentWindow.localStorage.setItem(' + J(KEY) + ',' + J(original) + ')');
    await until('(() => { try { return JSON.parse(localStorage.getItem(' + J(KEY) + ')).history !== undefined; } catch { return false; } })()');
    await assertBackedUp(original);
  });

  await t.test('手机宽度下备份提示不超出视口，且可以关闭', async () => {
    await openWith('false');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    try {
      await filter();
      assert.deepEqual((await backups()).map(b => b.value), ['false'], '无法读取的原文应完整备份');
      const n = await notice();
      assert.ok(n && n.visible);
      assert.ok(n.left >= 0 && n.right <= n.width);
      assert.ok(await evalJs('document.documentElement.scrollWidth <= document.documentElement.clientWidth'));
      await evalJs('[...document.querySelectorAll("#storageBackupNotice button")].find(b => b.textContent === "关闭提示").click()');
      assert.equal(await notice(), null);
    } finally {
      await cdp('Emulation.clearDeviceMetricsOverride');
    }
  });

  await t.test('页面运行无控制台错误', async () => {
    assert.deepEqual(browser.errors, []);
  });
});
