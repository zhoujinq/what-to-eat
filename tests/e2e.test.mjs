import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml"
};

function findChrome() {
  for (const p of [process.env.CHROME_PATH, "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].filter(Boolean)) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("Headless Chrome binary not found");
}

function startStaticServer() {
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
    const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
    const full = path.join(ROOT, rel);
    if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream" });
    fs.createReadStream(full).pipe(res);
  });
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function launchBrowser(baseUrl) {
  const chrome = spawn(findChrome(), [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0", "--window-size=1280,900", "about:blank"
  ], { stdio: ["ignore", "pipe", "pipe"] });

  const wsUrl = await new Promise((resolve, reject) => {
    let buf = "";
    chrome.stderr.on("data", c => {
      buf += c.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) resolve(m[1]);
    });
    chrome.on("exit", code => reject(new Error(`Chrome exited ${code}: ${buf}`)));
  });

  const targets = await (await fetch(`http://127.0.0.1:${new URL(wsUrl).port}/json/list`)).json();
  const ws = new WebSocket(targets.find(t => t.type === "page").webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener("open", r, { once: true }));

  let msgId = 0;
  const pending = new Map();
  const consoleErrors = [];
  const exceptions = [];
  const localBadResponses = [];
  const localFailedRequests = [];
  const reqUrls = new Map();

  ws.addEventListener("message", ev => {
    const d = JSON.parse(ev.data);
    if (d.id && pending.has(d.id)) {
      const { resolve, reject } = pending.get(d.id);
      pending.delete(d.id);
      if (d.error) reject(new Error(JSON.stringify(d.error)));
      else resolve(d.result);
    } else if (d.method === "Network.requestWillBeSent") {
      reqUrls.set(d.params.requestId, d.params.request.url);
    } else if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") {
      consoleErrors.push(d.params);
    } else if (d.method === "Runtime.exceptionThrown") {
      exceptions.push(d.params.exceptionDetails?.exception?.description || d.params.exceptionDetails?.text);
    } else if (d.method === "Network.responseReceived" && d.params.response.status >= 400) {
      if (d.params.response.url.startsWith(baseUrl)) {
        localBadResponses.push({ url: d.params.response.url, status: d.params.response.status });
      }
    } else if (d.method === "Network.loadingFailed") {
      const url = reqUrls.get(d.params.requestId) || "";
      if (url.startsWith(baseUrl)) {
        localFailedRequests.push({ url, errorText: d.params.errorText });
      }
    }
  });

  const cdp = (method, params = {}) => {
    const id = ++msgId;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  };
  const evalJs = async expression => {
    const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };

  await cdp("Page.enable");
  await cdp("Runtime.enable");
  await cdp("Network.enable");
  await cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });

  return {
    cdp, evalJs, consoleErrors, exceptions, localBadResponses, localFailedRequests,
    close() { ws.close(); chrome.kill(); }
  };
}

const delay = ms => new Promise(r => setTimeout(r, ms));

test("外卖吃啥 端到端交互、无放回随机袋与边界验证", async t => {
  const { server, baseUrl } = await startStaticServer();
  const browser = await launchBrowser(baseUrl);

  t.after(() => {
    browser.close();
    server.close();
  });

  const waitForReady = async () => {
    for (let i = 0; i < 60; i++) {
      if (await browser.evalJs("Boolean(window.WaimaiCore && document.getElementById('menuCount')?.textContent.includes('道菜'))")) return;
      await delay(100);
    }
    throw new Error("App did not become ready within timeout");
  };
  await browser.cdp("Page.navigate", { url: baseUrl + "/" });
  await waitForReady();

  await t.test("1. 首屏默认 12 道菜渲染完整且桌面无横向溢出", async () => {
    const info = await browser.evalJs(`({
      pool: document.getElementById("poolStatus").textContent,
      menuCount: document.getElementById("menuCount").textContent,
      spinDisabled: document.getElementById("spinButton").disabled,
      overflowX: document.documentElement.scrollWidth > window.innerWidth
    })`);
    assert.ok(info.pool.includes("12 个候选"));
    assert.ok(info.menuCount.includes("12 道菜"));
    assert.equal(info.spinDisabled, false);
    assert.equal(info.overflowX, false);
  });

  await t.test("2. 损坏存档中重复袋 ID 去重，确保单轮无放回不重复", async () => {
    const dedup = await browser.evalJs(`(() => {
      const foods = window.WaimaiCore.DEFAULT_FOODS.slice(0, 2);
      const norm = window.WaimaiCore.normalizeState({ bag: [foods[0].id, foods[0].id, foods[1].id] });
      const d1 = window.WaimaiCore.drawNext(foods, [foods[0].id, foods[0].id, foods[1].id], null, () => 0);
      const d2 = window.WaimaiCore.drawNext(foods, d1.bag, d1.item.id, () => 0);
      return { normLen: norm.bag.length, ids: [d1.item.id, d2.item.id] };
    })()`);
    assert.equal(dedup.normLen, 2);
    assert.notEqual(dedup.ids[0], dedup.ids[1]);
  });

  await t.test("3. 完整一轮筛选池（3 项）连续抽取 3 次绝不重复，且支持就吃这个与清空历史", async () => {
    await browser.evalJs(`(() => {
      const sel = document.getElementById("tasteFilter");
      sel.value = "清淡";
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await delay(50);
    const drawn = [];
    for (let i = 0; i < 3; i++) {
      await browser.evalJs("document.getElementById('spinButton').click()");
      await delay(90);
      drawn.push(await browser.evalJs("document.getElementById('resultName').textContent"));
    }
    assert.equal(new Set(drawn).size, 3, `expected 3 unique draws, got ${drawn}`);

    await browser.evalJs("document.getElementById('acceptButton').click()");
    assert.equal(await browser.evalJs("document.getElementById('acceptButton').disabled"), true);
    assert.equal(await browser.evalJs("document.querySelector('.history-status')?.textContent"), "已决定");

    await browser.evalJs("document.getElementById('clearHistory').click()");
    assert.equal(await browser.evalJs("document.querySelectorAll('#historyList li').length"), 0);
  });

  await t.test("4. 仅剩 1 个候选连续抽取时提示准确（不误报「不会紧接着抽到同一个」）", async () => {
    await browser.evalJs(`(() => {
      document.getElementById("resetFilters").click();
      const cat = document.getElementById("categoryFilter");
      cat.value = "轻食";
      cat.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await delay(50);
    await browser.evalJs("document.getElementById('spinButton').click()");
    await delay(90);
    await browser.evalJs("document.getElementById('spinButton').click()");
    await delay(90);
    const notice = await browser.evalJs("document.getElementById('shuffleNotice').textContent");
    assert.ok(notice.includes("只有 1 个候选"), `unexpected single-item notice: ${notice}`);
    assert.equal(notice.includes("不会紧接着抽到同一个"), false);
  });

  await t.test("5. 筛选空状态禁用转盘，重置筛选恢复候选池", async () => {
    await browser.evalJs(`(() => {
      const b = document.getElementById("budgetFilter");
      b.value = "20";
      b.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await delay(50);
    assert.equal(await browser.evalJs("document.getElementById('spinButton').disabled"), true);
    assert.ok((await browser.evalJs("document.getElementById('poolStatus').textContent")).includes("0 个候选"));

    await browser.evalJs("document.getElementById('resetFilters').click()");
    await delay(50);
    assert.equal(await browser.evalJs("document.getElementById('spinButton').disabled"), false);
  });

  await t.test("6. 新增自定义菜、刷新持久化与删除闭环", async () => {
    await browser.evalJs(`(() => {
      const form = document.getElementById("foodForm");
      form.elements.name.value = "烧鸭濑粉";
      form.elements.price.value = "28";
      form.elements.eta.value = "25";
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    })()`);
    await delay(50);
    assert.ok((await browser.evalJs("document.getElementById('menuCount').textContent")).includes("13 道菜"));

    await browser.cdp("Page.reload");
    await waitForReady();
    assert.ok((await browser.evalJs("document.getElementById('menuCount').textContent")).includes("13 道菜"));

    await browser.evalJs(`document.querySelector('button[data-action="delete"]').click()`);
    await delay(50);
    assert.ok((await browser.evalJs("document.getElementById('menuCount').textContent")).includes("12 道菜"));
  });

  await t.test("7. 移动端 390x844 视口无横向溢出且全程零报错/零 404", async () => {
    await browser.cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await browser.cdp("Page.reload");
    await waitForReady();
    const mob = await browser.evalJs("({ scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth })");
    assert.ok(mob.scrollW <= 390, `mobile overflow: ${mob.scrollW} > 390`);
    assert.deepEqual(browser.consoleErrors, []);
    assert.deepEqual(browser.exceptions, []);
    assert.deepEqual(browser.localBadResponses, []);
    assert.deepEqual(browser.localFailedRequests, []);
  });
});
