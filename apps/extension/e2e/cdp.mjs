/**
 * A small Chrome DevTools Protocol client, with no dependencies.
 *
 * The autofill content script acts only on trusted events (`isTrusted`), which
 * a page script or a DOM test environment cannot produce. CDP's Input domain
 * can: its clicks and keystrokes are indistinguishable from a person's. It can
 * also read inside a closed shadow root, which is where the extension draws.
 */

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

export class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.id) {
        const waiter = this.pending.get(message.id);
        if (!waiter) return;
        this.pending.delete(message.id);
        if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`));
        else waiter.resolve(message.result);
        return;
      }
      for (const listener of [...this.listeners]) listener(message);
    });
  }

  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener('open', () => resolve(new Cdp(ws)));
      ws.addEventListener('error', () => reject(new Error(`Could not connect to ${url}`)));
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  /** Resolve with the next event matching `method` (and session, and predicate). */
  waitFor(method, { sessionId, predicate, timeout = 15000 } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(listener);
        reject(new Error(`Timed out waiting for ${method}`));
      }, timeout);
      const listener = (message) => {
        if (message.method !== method) return;
        if (sessionId && message.sessionId !== sessionId) return;
        if (predicate && !predicate(message.params)) return;
        clearTimeout(timer);
        this.listeners.delete(listener);
        resolve(message.params);
      };
      this.listeners.add(listener);
    });
  }

  close() {
    this.ws.close();
  }
}

/**
 * Start a Chromium with an unpacked extension and connect to it.
 * @returns {Promise<{ cdp: Cdp, stop: () => void }>}
 */
export async function launchBrowser({ bin, extensionDir, userDataDir, hostRules }) {
  const child = spawn(
    bin,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      `--load-extension=${extensionDir}`,
      `--disable-extensions-except=${extensionDir}`,
      // Newer Chromium ignores --load-extension unless this is turned off.
      '--disable-features=DisableLoadExtensionCommandLineSwitch',
      `--host-resolver-rules=${hostRules}`,
      '--ignore-certificate-errors',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--window-size=1280,900',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(new Error(`Browser did not start:\n${log}`)), 30000);
    child.stderr.on('data', (chunk) => {
      log += chunk;
      const found = log.match(/DevTools listening on (ws:\/\/\S+)/);
      if (found) {
        clearTimeout(timer);
        resolve(found[1]);
      }
    });
    child.on('exit', (code) => reject(new Error(`Browser exited with ${code}:\n${log}`)));
  });

  const cdp = await Cdp.connect(wsUrl);
  return {
    cdp,
    stop: () => {
      try {
        cdp.close();
      } catch {
        /* already closed */
      }
      child.kill('SIGKILL');
    },
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until `probe` returns something truthy, and return it. */
export async function until(probe, { timeout = 8000, interval = 100, what = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(interval);
  }
}

function attrsOf(node) {
  const out = {};
  const flat = node.attributes || [];
  for (let i = 0; i < flat.length; i += 2) out[flat[i]] = flat[i + 1];
  return out;
}

function textOf(node) {
  if (node.nodeType === 3) return node.nodeValue || '';
  return (node.children || []).map(textOf).join('');
}

function walk(node, visit) {
  visit(node);
  for (const child of node.children || []) walk(child, visit);
  for (const root of node.shadowRoots || []) walk(root, visit);
  if (node.contentDocument) walk(node.contentDocument, visit);
}

/** One tab, driven with trusted input. */
export class Page {
  constructor(cdp, sessionId, targetId) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.targetId = targetId;
  }

  static async open(cdp, url = 'about:blank') {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const page = await Page.attach(cdp, targetId);
    if (url !== 'about:blank') await page.goto(url);
    return page;
  }

  /** Drive a tab or window that is already open. */
  static async attach(cdp, targetId) {
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page(cdp, sessionId, targetId);
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('DOM.enable');
    return page;
  }

  send(method, params) {
    return this.cdp.send(method, params, this.sessionId);
  }

  loaded(timeout = 15000) {
    return this.cdp.waitFor('Page.loadEventFired', { sessionId: this.sessionId, timeout });
  }

  async goto(url) {
    const done = this.loaded();
    await this.send('Page.navigate', { url });
    await done;
    // The content script runs at document_idle, just after load.
    await sleep(350);
  }

  async eval(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description || result.exceptionDetails.text
      );
    }
    return result.result.value;
  }

  async center(selector) {
    const box = await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!box) throw new Error(`No element matches ${selector}`);
    return box;
  }

  async clickAt(x, y) {
    const base = { x, y, button: 'left', clickCount: 1 };
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.send('Input.dispatchMouseEvent', { ...base, type: 'mousePressed' });
    await this.send('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased' });
  }

  async click(selector) {
    const { x, y } = await this.center(selector);
    await this.clickAt(x, y);
  }

  /** Type into whatever has focus, one real keystroke per character. */
  async type(text) {
    for (const char of text) {
      await this.send('Input.dispatchKeyEvent', { type: 'keyDown', text: char, key: char });
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: char });
    }
  }

  async press(key) {
    const codes = { Enter: 13, Escape: 27, ArrowDown: 40, ArrowUp: 38, Tab: 9 };
    const base = {
      key,
      code: key,
      windowsVirtualKeyCode: codes[key],
      nativeVirtualKeyCode: codes[key],
    };
    await this.send('Input.dispatchKeyEvent', {
      ...base,
      type: 'keyDown',
      ...(key === 'Enter' ? { text: '\r' } : {}),
    });
    await this.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  }

  /** A trusted click on the first visible element of `tag` whose text is exactly `text`. */
  async clickText(tag, text) {
    const box = await this.eval(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(tag)})].find(
        (node) => node.textContent.trim() === ${JSON.stringify(text)} && node.getClientRects().length
      );
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!box) throw new Error(`No <${tag}> reads "${text}"`);
    await this.clickAt(box.x, box.y);
  }

  /** Whether the page's visible text contains `text`. */
  async hasText(text) {
    return this.eval(`document.body.innerText.includes(${JSON.stringify(text)})`);
  }

  /** Choose a file in a file input, as the file chooser would. */
  async setFile(selector, path) {
    const { root } = await this.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await this.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    if (!nodeId) throw new Error(`No element matches ${selector}`);
    await this.send('DOM.setFileInputFiles', { nodeId, files: [path] });
  }

  /** Save a PNG of the viewport. */
  async screenshot(path) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path, Buffer.from(data, 'base64'));
  }

  /** Click a field and type into it. */
  async fill(selector, text) {
    await this.click(selector);
    await sleep(120);
    await this.type(text);
  }

  /**
   * What the extension has drawn in this tab, read through its closed shadow
   * root. `null` parts are not on screen.
   */
  async ui() {
    const { root } = await this.send('DOM.getDocument', { depth: -1, pierce: true });
    let host = null;
    walk(root, (node) => {
      if (!host && node.localName === 'marksyncr-autofill') host = node;
    });
    const empty = { present: false, bar: null, menu: null, button: null };
    if (!host?.shadowRoots?.length) return empty;

    const byClass = (cls) => {
      const found = [];
      walk(host.shadowRoots[0], (node) => {
        const classes = (attrsOf(node).class || '').split(/\s+/);
        if (classes.includes(cls)) found.push(node);
      });
      return found;
    };
    // Each part is hidden by its stylesheet until the script sets a display on it.
    const shown = (node) =>
      Boolean(node) && /display:\s*(block|flex)/.test(attrsOf(node).style || '');
    const describe = (node) => ({
      text: textOf(node).trim(),
      nodeId: node.nodeId,
      attrs: attrsOf(node),
    });

    const bar = byClass('bar')[0];
    const menu = byClass('menu')[0];
    const button = byClass('btn')[0];
    const within = (parent, cls) => {
      const found = [];
      walk(parent, (node) => {
        if ((attrsOf(node).class || '').split(/\s+/).includes(cls)) found.push(node);
      });
      return found;
    };

    return {
      present: true,
      shadowType: host.shadowRoots[0].shadowRootType,
      bar: shown(bar)
        ? {
            title: textOf(within(bar, 'bar-title')[0] || {}).trim(),
            detail: textOf(within(bar, 'bar-detail')[0] || {}).trim(),
            status: textOf(within(bar, 'bar-status')[0] || {}).trim(),
            actions: within(bar, 'act').map(describe),
            items: within(bar, 'item').map(describe),
            close: within(bar, 'x').map(describe)[0] || null,
            select: within(bar, 'bar-select').map(describe)[0] || null,
            options: within(bar, 'bar-select').flatMap((select) =>
              (select.children || []).map((option) => ({
                label: textOf(option).trim(),
                value: attrsOf(option).value,
              }))
            ),
            text: textOf(bar).trim(),
          }
        : null,
      menu: shown(menu)
        ? { text: textOf(menu).trim(), items: within(menu, 'item').map(describe) }
        : null,
      button: shown(button) ? describe(button) : null,
    };
  }

  /** A trusted click on a node inside the extension's UI. */
  async clickNode(nodeId) {
    const { model } = await this.send('DOM.getBoxModel', { nodeId });
    const q = model.content;
    await this.clickAt((q[0] + q[2] + q[4] + q[6]) / 4, (q[1] + q[3] + q[5] + q[7]) / 4);
  }

  /** Choose an option of a select inside the extension's UI. */
  async chooseOption(nodeId, value) {
    const { object } = await this.send('DOM.resolveNode', { nodeId });
    await this.send('Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: 'function (value) { this.value = value; }',
      arguments: [{ value }],
    });
  }

  async close() {
    await this.cdp.send('Target.closeTarget', { targetId: this.targetId });
  }
}

export { sleep };
