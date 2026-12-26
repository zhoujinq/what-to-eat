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

function loadCore() {
  const match = html.match(/<script id="core-logic">([\s\S]*?)<\/script>/);
  assert.ok(match, '缺少核心脚本');
  const sandbox = { window: {}, console };
  vm.createContext(sandbox);
  vm.runInContext(match[1], sandbox);
  return sandbox.window.WaimaiCore;
}

test('空菜单抽取返回空结果，不抛错', () => {
  const core = loadCore();
  const draw = core.drawNext([], ['rice-chicken'], 'rice-chicken', () => 0);
  assert.equal(draw.item, null);
  assert.deepEqual(Array.from(draw.bag), []);
  assert.equal(draw.reshuffled, false);
});

test('单项候选可以反复抽到，且不会被当成跨轮重复清掉', () => {
  const core = loadCore();
  const foods = core.DEFAULT_FOODS.slice(0, 1);
  let bag = [];
  let last = null;
  for (let i = 0; i < 4; i += 1) {
    const draw = core.drawNext(foods, bag, last, () => 0);
    assert.equal(draw.item.id, foods[0].id);
    bag = draw.bag;
    last = draw.item.id;
  }
});

test('全部停用后筛选池为空，抽取没有结果', () => {
  const core = loadCore();
  const foods = core.DEFAULT_FOODS.map(food => ({ ...food, disabled: true }));
  const pool = core.filterFoods(foods, { budget: 0, taste: '全部', category: '全部' });
  assert.equal(pool.length, 0);
  assert.equal(core.drawNext(pool, [], null).item, null);
});

test('损坏存档里上一结果若仍留在剩余袋中，不会在本轮再抽到它', () => {
  const core = loadCore();
  const foods = core.DEFAULT_FOODS.slice(0, 3);
  const draw = core.drawNext(foods, [foods[0].id, foods[1].id], foods[0].id, () => 0);
  assert.equal(draw.item.id, foods[1].id);
  assert.equal(draw.reshuffled, false);
  const onlyLast = core.drawNext(foods, [foods[0].id], foods[0].id, () => 0);
  assert.notEqual(onlyLast.item.id, foods[0].id);
  assert.equal(onlyLast.reshuffled, true);
});

test('存档中的同名菜只保留先出现的一项', () => {
  const core = loadCore();
  const first = core.createCustomFood({ name: '猪脚饭', price: 22, eta: 25 }, 'custom-a');
  const second = core.createCustomFood({ name: '  猪脚饭  ', price: 30, eta: 20 }, 'custom-b');
  const sameAsDefault = core.createCustomFood({ name: '香菇滑鸡饭', price: 18, eta: 20 }, 'custom-c');
  const state = core.normalizeState({ foods: [core.DEFAULT_FOODS[0], first, second, sameAsDefault] });
  const names = Array.from(state.foods, food => food.name);
  assert.equal(names.filter(name => name === '猪脚饭').length, 1);
  assert.equal(names.filter(name => name === '香菇滑鸡饭').length, 1);
  assert.equal(state.foods.find(food => food.name === '猪脚饭').id, 'custom-a');
});

test('不在选项里的预算会回到不限预算', () => {
  const core = loadCore();
  const state = core.normalizeState({ filters: { budget: 15, taste: '全部', category: '全部' } });
  assert.equal(state.filters.budget, 0);
  const kept = core.normalizeState({ filters: { budget: 25, taste: '清淡', category: '米饭' } });
  assert.equal(kept.filters.budget, 25);
});

test('历史时间若不是字符串则丢弃，避免坏日期进入页面', () => {
  const core = loadCore();
  const state = core.normalizeState({ history: [{ id: 'h1', foodId: 'rice-chicken', foodName: '香菇滑鸡饭', createdAt: { bad: true } }] });
  assert.equal(state.history[0].createdAt, '');
});

test('自定义菜名中的标记不会通过 innerHTML 直接插入菜名', () => {
  const core = loadCore();
  const food = core.createCustomFood({ name: '<b>测试菜</b>', note: '<i>备注</i>' }, 'custom-x');
  assert.equal(food.name, '<b>测试菜</b>');
  assert.match(html, /function escapeXml/);
  assert.doesNotMatch(html, /innerHTML\s*=\s*[^;]*food\.name/);
});

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

function findChrome() {
  for (const p of [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean)) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Headless Chrome binary not found');
}

function startStaticServer() {
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const full = path.join(ROOT, rel);
    if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ server, baseUrl: 'http://127.0.0.1:' + server.address().port }));
  });
}

async function launchBrowser() {
  const chrome = spawn(findChrome(), [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', '--window-size=1440,900', 'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    chrome.stderr.on('data', chunk => {
      buf += chunk.toString();
      const match = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) resolve(match[1]);
    });
    chrome.on('exit', code => reject(new Error('Chrome exited ' + code + ': ' + buf)));
  });
  const targets = await (await fetch('http://127.0.0.1:' + new URL(wsUrl).port + '/json/list')).json();
  const ws = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
  await new Promise(resolve => ws.addEventListener('open', resolve, { once: true }));
  let msgId = 0;
  const pending = new Map();
  const consoleErrors = [];
  const exceptions = [];
  ws.addEventListener('message', event => {
    const data = JSON.parse(event.data);
    if (data.id && pending.has(data.id)) {
      const { resolve, reject } = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) reject(new Error(JSON.stringify(data.error)));
      else resolve(data.result);
    } else if (data.method === 'Runtime.consoleAPICalled' && data.params.type === 'error') {
      consoleErrors.push(data.params.args?.map(arg => arg.value || arg.description).join(' ') || 'console error');
    } else if (data.method === 'Runtime.exceptionThrown') {
      exceptions.push(data.params.exceptionDetails?.exception?.description || data.params.exceptionDetails?.text);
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
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  return {
    cdp, evalJs, consoleErrors, exceptions,
    close() { ws.close(); chrome.kill(); }
  };
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function press(browser, key, modifiers = 0) {
  const isEnter = key === 'Enter';
  const vk = isEnter ? 13 : 32;
  const payload = {
    key: isEnter ? 'Enter' : ' ',
    code: isEnter ? 'Enter' : 'Space',
    windowsVirtualKeyCode: vk,
    nativeVirtualKeyCode: vk,
    modifiers,
    text: !isEnter && modifiers === 0 ? ' ' : undefined
  };
  await browser.cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...payload });
  await browser.cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...payload });
}

test('加固回归：去重、损坏存档、组合键、焦点、布局与隐私', async t => {
  const { server, baseUrl } = await startStaticServer();
  const browser = await launchBrowser();
  t.after(() => {
    browser.close();
    server.close();
  });

  const waitForReady = async () => {
    for (let i = 0; i < 60; i += 1) {
      if (await browser.evalJs("Boolean(window.WaimaiCore && document.getElementById('menuCount')?.textContent.includes('道菜'))")) return;
      await delay(100);
    }
    throw new Error('页面没有就绪');
  };
  const openFresh = async () => {
    await browser.cdp('Page.navigate', { url: baseUrl + '/' });
    await waitForReady();
    await browser.evalJs('localStorage.clear()');
    await browser.cdp('Page.reload');
    await waitForReady();
  };

  await openFresh();

  await t.test('同名自定义菜和与默认菜重名都会被拒绝', async () => {
    const result = await browser.evalJs(`(() => {
      document.getElementById('addDetails').open = true;
      const form = document.getElementById('foodForm');
      const add = name => {
        form.elements.name.value = name;
        form.elements.price.value = '22';
        form.elements.eta.value = '25';
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      };
      add('猪脚饭');
      add('  猪脚饭 ');
      add('香菇滑鸡饭');
      return {
        menu: document.getElementById('menuCount').textContent,
        pork: [...document.querySelectorAll('.menu-name')].filter(node => node.textContent === '猪脚饭').length,
        chicken: [...document.querySelectorAll('.menu-name')].filter(node => node.textContent === '香菇滑鸡饭').length,
        toast: document.getElementById('toast').textContent
      };
    })()`);
    assert.match(result.menu, /13 道菜/);
    assert.equal(result.pork, 1);
    assert.equal(result.chicken, 1);
    assert.match(result.toast, /已经有/);
  });

  await t.test('自定义菜名中的标记按文本显示，不生成节点', async () => {
    const result = await browser.evalJs(`(() => {
      const form = document.getElementById('foodForm');
      form.elements.name.value = '<img src=x onerror=alert(1)>';
      form.elements.note.value = '<svg onload=alert(1)>';
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      const names = [...document.querySelectorAll('.menu-name')].map(node => node.innerHTML);
      return { imgs: document.querySelectorAll('img').length, escaped: names.some(item => item.includes('&lt;img')), rawNode: names.some(item => item.includes('<img')) };
    })()`);
    assert.equal(result.imgs, 0);
    assert.equal(result.escaped, true);
    assert.equal(result.rawNode, false);
  });

  await t.test('损坏存档回退，非法预算不会让下拉框空白', async () => {
    await browser.evalJs("localStorage.setItem('what-to-eat:v0.1.0', '{bad')");
    await browser.cdp('Page.reload');
    await waitForReady();
    assert.match(await browser.evalJs("document.getElementById('poolStatus').textContent"), /12 个候选/);

    await browser.evalJs("localStorage.setItem('what-to-eat:v0.1.0', JSON.stringify({ filters: { budget: 15, taste: '全部', category: '全部' }, history: [{ id: 'h1', foodId: 'gone', foodName: '<img src=x onerror=alert(1)>', createdAt: { bad: true } }] }))");
    await browser.cdp('Page.reload');
    await waitForReady();
    const info = await browser.evalJs(`({
      budget: document.getElementById('budgetFilter').value,
      index: document.getElementById('budgetFilter').selectedIndex,
      pool: document.getElementById('poolStatus').textContent,
      history: document.getElementById('historyList').innerText,
      imgs: document.querySelectorAll('img').length
    })`);
    assert.equal(info.budget, '0');
    assert.equal(info.index, 0);
    assert.match(info.pool, /12 个候选/);
    assert.match(info.history, /<img src=x onerror=alert/);
    assert.equal(info.imgs, 0);
  });

  await t.test('全部停用后转盘禁用，恢复默认后可再转', async () => {
    await openFresh();
    await browser.evalJs(`(() => {
      const foods = window.WaimaiCore.DEFAULT_FOODS.map(food => ({ ...food, disabled: true }));
      localStorage.setItem('what-to-eat:v0.1.0', JSON.stringify({ foods }));
    })()`);
    await browser.cdp('Page.reload');
    await waitForReady();
    const off = await browser.evalJs(`({ pool: document.getElementById('poolStatus').textContent, disabled: document.getElementById('spinButton').disabled })`);
    assert.match(off.pool, /0 个候选/);
    assert.equal(off.disabled, true);
    await browser.evalJs("document.getElementById('restoreDefaults').click()");
    await delay(50);
    const on = await browser.evalJs(`({ pool: document.getElementById('poolStatus').textContent, disabled: document.getElementById('spinButton').disabled })`);
    assert.match(on.pool, /12 个候选/);
    assert.equal(on.disabled, false);
  });

  await t.test('焦点在转盘按钮时，Ctrl/Meta/Alt 加空格或回车不会抽取', async () => {
    await openFresh();
    await browser.evalJs("document.getElementById('spinButton').focus()");
    for (const modifiers of [2, 4, 1]) {
      await press(browser, ' ', modifiers);
      await press(browser, 'Enter', modifiers);
    }
    await delay(200);
    const blocked = await browser.evalJs(`({ hist: document.querySelectorAll('#historyList li').length, result: document.getElementById('resultName').textContent })`);
    assert.equal(blocked.hist, 0);
    assert.equal(blocked.result, '还没转，先别点单');

    await browser.evalJs("document.getElementById('spinButton').focus()");
    await press(browser, ' ', 0);
    await delay(200);
    const spun = await browser.evalJs(`({ hist: document.querySelectorAll('#historyList li').length, active: document.activeElement.id })`);
    assert.equal(spun.hist, 1);
    assert.equal(spun.active, 'spinButton');
  });

  await t.test('键盘点再转一次后焦点仍留在该按钮', async () => {
    await browser.evalJs("document.getElementById('againButton').focus()");
    await press(browser, ' ', 0);
    await delay(200);
    const info = await browser.evalJs(`({ hist: document.querySelectorAll('#historyList li').length, active: document.activeElement.id })`);
    assert.equal(info.hist, 2);
    assert.equal(info.active, 'againButton');
  });

  await t.test('1440×900 与 390×844 无横向溢出，跳到主要内容可用键盘到达', async () => {
    await browser.cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await browser.cdp('Page.reload');
    await waitForReady();
    const desktop = await browser.evalJs(`({ scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth })`);
    assert.ok(desktop.scrollW <= desktop.innerW + 1, 'desktop overflow ' + desktop.scrollW);

    await browser.evalJs('document.body.focus()');
    await browser.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await browser.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    const skip = await browser.evalJs(`({ text: document.activeElement.textContent, outline: getComputedStyle(document.activeElement).outlineStyle })`);
    assert.match(skip.text, /跳到主要内容/);
    assert.equal(skip.outline, 'solid');

    await browser.cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await browser.cdp('Page.reload');
    await waitForReady();
    const mobile = await browser.evalJs(`({ scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth })`);
    assert.ok(mobile.scrollW <= 390, 'mobile overflow ' + mobile.scrollW);
  });

  await t.test('公开文件不含密钥，页面运行无控制台错误', async () => {
    const files = ['index.html', 'README.md', 'CHANGELOG.md', 'package.json', 'docs/需求依赖矩阵.md', 'docs/验收记录.md'];
    const joined = files.map(file => fs.readFileSync(path.join(ROOT, file), 'utf8')).join('\n');
    assert.doesNotMatch(joined, /BEGIN (RSA |OPENSSH )?PRIVATE KEY|ghp_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}/);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.exceptions, []);
  });
});
