// Drives the real app in headless Chrome over the DevTools protocol, against its own mock Jellyfin. No dependencies.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { OUTPUT_DIR } from './fixtures.mjs';
import { IDS, startMockJellyfin } from './mock-jellyfin.mjs';

const PHONE = { width: 375, height: 812 };
const DESKTOP = { width: 1280, height: 720 };
const KEY_CODES = { Escape: 27, Enter: 13, Tab: 9, ' ': 32, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until fn returns something truthy, in Node. Use page.waitFor for conditions inside the page. */
export async function eventually(fn, message, timeout = 8000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) assert.fail(`Timed out: ${message}`);
    await sleep(60);
  }
}

/**
 * One browser and one mock server for the whole test; `step` adds a named subtest and carries on if one fails.
 * Options: phone, blockAutoplay, signedIn (default true).
 */
export function appTest(name, options, body) {
  if (typeof options === 'function') { body = options; options = {}; }
  test(name, { timeout: 100_000 }, async (t) => {
    const mock = await startMockJellyfin();
    let page;
    try {
      page = await openPage(mock, options);
      const step = (title, fn) => t.test(title, async () => {
        try { await fn(); } catch (e) {
          await page.screenshot(`${name} - ${title}`).catch(() => {});
          throw e;
        }
      });
      await page.load();
      if (options.signedIn !== false) await page.signIn();
      await body({ page, mock, step });
      await step('no uncaught errors in the page', () => assert.deepEqual(page.exceptions, []));
    } finally {
      try { await page?.close(); } finally { await mock.close(); } // an open server would keep the process running
    }
  });
}

function findChrome() {
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
  const onPath = (process.env.PATH || '').split(path.delimiter).flatMap((dir) => names.map((n) => path.join(dir, n)));
  const found = [process.env.CHROME_PATH, ...onPath, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    .find((file) => file && fs.existsSync(file));
  assert.ok(found, 'Google Chrome not found. Install it, or set CHROME_PATH.');
  return found;
}

async function openPage(mock, { phone = false, blockAutoplay = false }) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'marquee-test-'));
  const size = phone ? PHONE : DESKTOP;
  const chrome = spawn(findChrome(), [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--mute-audio',
    `--window-size=${size.width},${size.height}`,
    ...(blockAutoplay ? [] : ['--autoplay-policy=no-user-gesture-required']),
    // Headless Chrome reports no mouse, which turns the app's hover previews off.
    ...(phone ? [] : ['--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4']),
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  // "close" comes after "exit", once Chrome's helper processes are gone too. Until then they still write to the profile.
  const closed = new Promise((resolve) => { chrome.once('close', resolve); });
  const closeChrome = async () => {
    chrome.kill();
    await closed;
    await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };

  try {
    const port = await new Promise((resolve, reject) => {
      let output = '';
      chrome.stderr.on('data', (data) => {
        output += data;
        const match = /127\.0\.0\.1:(\d+)/.exec(output);
        if (match) resolve(match[1]);
      });
      chrome.once('exit', () => reject(new Error(`Chrome did not start: ${output}`)));
    });
    const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    const socket = new WebSocket(targets.find((target) => target.type === 'page').webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    const page = new Page(socket, mock, closeChrome);
    await page.start(size, phone);
    return page;
  } catch (e) {
    await closeChrome();
    throw e;
  }
}

class Page {
  exceptions = [];
  #socket; #mock; #closeChrome;
  #calls = new Map();
  #lastCall = 0;

  constructor(socket, mock, closeChrome) {
    this.#socket = socket; this.#mock = mock; this.#closeChrome = closeChrome;
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.method === 'Runtime.exceptionThrown') {
        const { exception, text } = message.params.exceptionDetails;
        this.exceptions.push(exception?.description || text);
      }
      const call = this.#calls.get(message.id);
      if (!call) return;
      this.#calls.delete(message.id);
      if (message.error) call.reject(new Error(message.error.message)); else call.resolve(message.result);
    };
  }

  #send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const callId = ++this.#lastCall;
      this.#calls.set(callId, { resolve, reject });
      this.#socket.send(JSON.stringify({ id: callId, method, params }));
    });
  }

  async start(size, phone) {
    await this.#send('Runtime.enable');
    await this.#send('Page.enable');
    await this.resize(size.width, size.height, phone);
    if (!phone) return;
    await this.#send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
    await this.#send('Emulation.setEmulatedMedia', { features: [{ name: 'hover', value: 'none' }, { name: 'pointer', value: 'coarse' }] });
  }

  resize(width, height, mobile = true) {
    return this.#send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
  }

  async close() { this.#socket.close(); await this.#closeChrome(); }

  // ---------------------------------------------------------------- page scripts
  /** Runs fn inside the page. It can't see test variables, so pass them as arguments. */
  async eval(fn, ...args) {
    const { result, exceptionDetails } = await this.#send('Runtime.evaluate', {
      expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(`In the page: ${exceptionDetails.exception?.description || exceptionDetails.text}`);
    return result.value;
  }

  /** Waits until fn, run inside the page, returns something truthy. */
  waitFor(fn, { args = [], timeout, message = String(fn) } = {}) {
    return eventually(() => this.eval(fn, ...args).catch(() => false), message, timeout);
  }

  text(selector) { return this.eval((s) => document.querySelector(s)?.textContent.trim() ?? null, selector); }
  count(selector) { return this.eval((s) => document.querySelectorAll(s).length, selector); }
  hash() { return this.eval(() => location.hash); }

  waitForText(selector, text, timeout) {
    return this.waitFor((s, t) => document.querySelector(s)?.textContent.includes(t), { args: [selector, text], timeout, message: `"${text}" in ${selector}` });
  }
  waitForCount(selector, n) {
    return this.waitFor((s, wanted) => document.querySelectorAll(s).length === wanted, { args: [selector, n], message: `${n} × ${selector}` });
  }
  waitForGone(selector) { return this.waitForCount(selector, 0); }
  waitForElement(selector, timeout) {
    return this.waitFor((s) => !!document.querySelector(s), { args: [selector], timeout, message: `${selector} on the page` });
  }
  waitForHash(hash) {
    return this.waitFor((h) => location.hash === h, { args: [hash], message: `address ${hash}` });
  }

  // ---------------------------------------------------------------- navigation
  /** Loads the app from scratch, like opening a link. */
  async load(hash = '') {
    await this.#send('Page.navigate', { url: `${this.#mock.url}?load=${++this.#lastCall}${hash}` });
    await this.waitFor(() => document.readyState === 'complete' && !!document.querySelector('#main > *, .player'), { message: 'the app to start' });
  }
  async reload() {
    await this.eval(() => { window.__beforeReload = true; });
    await this.#send('Page.reload');
    await this.waitFor(() => !window.__beforeReload && document.readyState === 'complete', { message: 'the page to reload' });
  }
  /** Changes the address inside the running app. */
  goto(hash) { return this.eval((h) => { location.hash = h; }, hash); }

  /** Starts signed in as the user without a password, with nothing else saved in the browser. */
  async signIn() {
    await this.eval((token, userId) => {
      localStorage.clear();
      localStorage.setItem('mq.session', JSON.stringify({ server: '/jellyfin', token, user: { Id: userId, Name: 'open' } }));
    }, this.#mock.token, IDS.openUser);
    await this.load('#/browse');
    await this.waitForElement('.hero');
  }

  // ---------------------------------------------------------------- input
  /** Middle of the element, once it is on screen, has stopped moving and nothing covers it. */
  async #target(selector, block = 'nearest') {
    let blocker;
    const point = await eventually(async () => {
      const found = await this.eval(async (s, b) => {
        const el = document.querySelector(s);
        if (!el) return { blocker: 'nothing: it is not on the page' };
        el.scrollIntoView({ block: b, inline: 'nearest', behavior: 'instant' });
        const before = el.getBoundingClientRect();
        await new Promise((resolve) => setTimeout(resolve, 50));
        const box = el.getBoundingClientRect();
        if (box.x !== before.x || box.y !== before.y || box.width !== before.width) return { blocker: 'nothing: it is still moving' };
        const x = box.left + box.width / 2, y = box.top + box.height / 2;
        const top = document.elementFromPoint(x, y);
        return top && (el.contains(top) || top.contains(el)) ? { x, y } : { blocker: top?.outerHTML.slice(0, 80) };
      }, selector, block);
      blocker = found.blocker;
      return !blocker && found.x !== undefined && found;
    }, `${selector} to be clickable`).catch((e) => assert.fail(`${e.message}; covered by ${blocker}`));
    return point;
  }

  #mouse(type, x, y, extra = {}) { return this.#send('Input.dispatchMouseEvent', { type, x, y, ...extra }); }
  moveMouse(x, y) { return this.#mouse('mouseMoved', x, y); }
  /** Hovers in the middle of the screen: a hover card has to fit, because the app closes it when the page scrolls. */
  async hover(selector) {
    const { x, y } = await this.#target(selector, 'center');
    await this.moveMouse(x - 2, y);
    await this.moveMouse(x, y);
  }
  async clickAt(x, y) { await this.drag([x, y], [x, y]); }
  async click(selector) {
    const { x, y } = await this.#target(selector);
    await this.clickAt(x, y);
  }
  async drag([fromX, fromY], [toX, toY]) {
    const left = { button: 'left', clickCount: 1 };
    await this.moveMouse(fromX, fromY);
    await this.#mouse('mousePressed', fromX, fromY, left);
    if (fromX !== toX || fromY !== toY) await this.#mouse('mouseMoved', toX, toY, { button: 'left' });
    await this.#mouse('mouseReleased', toX, toY, left);
  }
  async tapAt(x, y) {
    await this.#send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await this.#send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  async tap(selector) {
    const { x, y } = await this.#target(selector);
    await this.tapAt(x, y);
  }
  async press(key) {
    const event = {
      key, windowsVirtualKeyCode: KEY_CODES[key] || key.toUpperCase().charCodeAt(0),
      text: key === 'Enter' ? '\r' : key.length === 1 ? key : undefined,
    };
    await this.#send('Input.dispatchKeyEvent', { type: 'keyDown', ...event });
    await this.#send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  }
  type(text) { return this.#send('Input.insertText', { text }); }
  async fill(selector, text) {
    await this.waitForElement(selector);
    await this.eval((s) => { const input = document.querySelector(s); input.focus(); input.select(); }, selector);
    await this.type(text);
  }
  select(selector, value) {
    return this.eval((s, v) => {
      const el = document.querySelector(s);
      el.value = v;
      el.dispatchEvent(new Event('change'));
    }, selector, value);
  }

  // ---------------------------------------------------------------- player
  video() {
    return this.eval(() => {
      const v = document.querySelector('video');
      return { time: v.currentTime, paused: v.paused, muted: v.muted, volume: v.volume, speed: v.playbackRate, fit: getComputedStyle(v).objectFit };
    });
  }
  seek(seconds) { return this.eval((s) => { document.querySelector('video').currentTime = s; }, seconds); }
  waitForPlaying() {
    return this.waitFor(() => {
      const v = document.querySelector('video');
      return !v.paused && v.readyState >= 3 && v.currentTime > 0.2;
    }, { timeout: 12_000, message: 'the video to play' });
  }
  /**
   * Waits until a seek has finished within `margin` seconds of a time. Without waiting, several seeks land in one frame,
   * which no person can do and which can leave Chrome's video stuck.
   */
  waitForTime(seconds, margin = 2) {
    return this.waitFor((s, m) => {
      const v = document.querySelector('video');
      return !v.seeking && Math.abs(v.currentTime - s) <= m;
    },
      { args: [seconds, margin], message: `the video to be at ${seconds} s` });
  }
  async watch(itemId, query = '') {
    await this.goto(`#/watch/${itemId}${query}`);
    await this.waitForPlaying();
  }
  async leavePlayer() {
    await this.press('Escape');
    await this.waitForGone('.player');
  }
  hasPlayerError() { return this.eval(() => !!document.querySelector('.player.has-error')); }
  waitForPlayerError(timeout) { return this.waitForElement('.player.has-error', timeout); }
  /** Opens a player menu by its button title and picks the option starting with `label`. */
  async pickOption(menu, label) {
    await this.moveMouse(500, 250);
    await this.click(`.p-btn[title="${menu}"]`);
    await this.waitForElement('.player-panel.open .panel-opt');
    const found = await this.eval((l) => {
      const option = [...document.querySelectorAll('.panel-opt')].find((el) => el.textContent.startsWith(l));
      option?.setAttribute('data-test-pick', '');
      return !!option;
    }, label);
    assert.ok(found, `no "${label}" in the "${menu}" menu`);
    await this.click('[data-test-pick]');
  }

  async screenshot(name) {
    const { data } = await this.#send('Page.captureScreenshot', { format: 'png' });
    const dir = path.join(OUTPUT_DIR, 'failures');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name.replace(/[^\w -]/g, '')}.png`), Buffer.from(data, 'base64'));
  }
}
