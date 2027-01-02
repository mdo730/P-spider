const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { SETTINGS_INDEX, SETTINGS_SECTIONS, searchSettings } = require('../src/content/settings-search.ts');

async function run() {
  const browser = await chromium.launch({
    channel: process.env.PSPIDER_TEST_BROWSER || 'chrome',
    headless: true,
    chromiumSandbox: true,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const dist = path.resolve('dist');
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      const file = path.resolve(dist, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      if (url.origin !== 'https://settings.test' || !file.startsWith(dist + path.sep) || !fs.existsSync(file))
        return route.abort();
      return route.fulfill({ path: file });
    });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // 浏览器预览无桌面 IPC。事件、路径与文件操作仅模拟返回值，所有调用都留在测试页面。
    await page.addInitScript(() => {
      window.calls = [];
      window.__TAURI_IPC__ = (request) => {
        const msg = request.message;
        const method = msg?.cmd;
        window.calls.push([request.cmd, request.__tauriModule, method, msg?.path ?? request.name]);
        const done = window['_' + request.callback];
        if (request.cmd === 'write_site_json') return done();
        if (request.__tauriModule === 'Path')
          return done(method === 'join' ? msg.paths.join('/') : 'C:/synthetic-only');
        if (request.__tauriModule === 'Fs') {
          const seeded = location.search === '?seed' && msg.path?.endsWith('/settings.json');
          if (method === 'exists') return done(!!seeded);
          if (method === 'readTextFile' && seeded) {
            return done(
              JSON.stringify({
                version: 10,
                state: {
                  app: { theme: 'dark' },
                  vision: { engine: 'external' },
                  agentSnapshot: { directory: 'C:/fake-inbox', allowLiveAccess: true },
                  download: { saveDirBase: 'C:/fake-downloads' },
                  pixiv: { userName: 'synthetic-account', refreshToken: 'synthetic-credential' },
                },
              }),
            );
          }
          return done();
        }
        if (request.__tauriModule === 'Os') return window['_' + request.callback]('Windows_NT');
        const event = request.__tauriModule === 'Event';
        const reply = event ? request.callback : request.error;
        window['_' + reply]?.(
          event
            ? 1
            : 'Desktop unavailable: ' +
                request.cmd +
                '/' +
                request.__tauriModule +
                '/' +
                request.message?.cmd,
        );
      };
    });
    await page.goto('https://settings.test/#settings');
    const input = page.getByRole('combobox', { name: '搜索设置' });
    await input.waitFor().catch((e) => {
      console.log(errors.slice(0, 5), e.message);
      throw e;
    });
    const checkFocus = async (section, target) => {
      const actual = await page.evaluate(() => {
        const el = document.activeElement;
        const rect = el.getBoundingClientRect();
        const main = document.querySelector('main');
        const search = document.querySelector('input[aria-label="搜索设置"]').getBoundingClientRect();
        return {
          section: el.closest('[data-settings-section]')?.dataset.settingsSection,
          target: el.dataset.setting ?? el.dataset.guide?.replace(/^settings-/, ''),
          highlighted: getComputedStyle(el).outlineStyle === 'solid',
          visible: rect.y >= 0 && rect.bottom <= main.clientHeight + 1,
          sticky: search.y >= 0 && search.bottom <= main.clientHeight,
          fits: main.scrollWidth <= main.clientWidth,
        };
      });
      assert.deepEqual(actual, {
        section,
        target,
        highlighted: true,
        visible: true,
        sticky: true,
        fits: true,
      });
    };
    const initial = await page.evaluate(() => window.calls.length);
    const proxy = page.locator('[data-guide="settings-proxy-address"] input');
    await proxy.evaluate((el) => {
      el.value = 'synthetic-user-secret';
    });
    await input.fill('synthetic-user-secret');
    await page.getByText(/未找到设置/).waitFor();
    await input.press('Escape');
    await input.fill('模板');
    await page.screenshot({ path: 'hpoi-qa/settings-search-800.png' });
    await input.press('ArrowDown');
    await input.press('Enter');
    await page.screenshot({ path: 'hpoi-qa/settings-locate-800.png' });
    await checkFocus('download', 'fileNameTemplate');
    await page.keyboard.press('Control+f');
    assert(await input.evaluate((el) => el === document.activeElement));
    await input.fill('观察');
    assert.equal(await page.locator('#settings-results').count(), 0);
    await page.getByText(/单个作者的「观察」/).waitFor();
    await input.press('Escape');
    assert.equal(await input.inputValue(), '');
    await input.fill('不存在的搜索项');
    await page.getByText(/未找到设置/).waitFor();
    await input.fill('备份');
    await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    assert.equal(await input.inputValue(), '备份');
    await page.locator('#settings-results [role="option"]').filter({ hasText: '全量迁移' }).click();
    await checkFocus('fullSync', 'full-sync');
    await input.fill('下载');
    await input.press('ArrowUp');
    const last = page.locator('#settings-results [role="option"]').last();
    assert.equal(await last.getAttribute('aria-selected'), 'true');
    const box = await last.boundingBox();
    assert(box.y > 0 && box.y + box.height < 548);
    await input.press('Tab');
    assert.equal(await page.locator('#settings-results').count(), 0);
    await input.fill('超级旁观者');
    await input.press('Enter');
    await checkFocus('app', 'spectator');

    const hidden = {
      live: 'agent',
      'library-permission': 'agent',
      'hpoi-permission': 'agent',
      actions: 'agent',
      nodes: 'clash-options',
      python: 'wd14',
    };
    const failures = [];
    for (const entry of SETTINGS_INDEX) {
      await input.fill(entry.title);
      const i = searchSettings(entry.title).results.indexOf(entry);
      assert(i >= 0);
      for (let n = 0; n < i; n++) await input.press('ArrowDown');
      await input.press('Enter');
      try {
        await checkFocus(entry.section, hidden[entry.target] ?? entry.target);
        assert.equal(
          await page.locator('[aria-current="true"][data-guide="settings-tab-' + entry.group + '"]').count(),
          1,
        );
      } catch (e) {
        failures.push([entry.title, e.message]);
      }
    }
    console.log(
      'Checked',
      SETTINGS_INDEX.length,
      'settings across',
      Object.keys(SETTINGS_SECTIONS).length,
      'sections. Failures:',
      failures.length,
      failures.slice(0, 5),
    );
    assert.equal(failures.length, 0);
    await page.locator('[data-guide="settings-tab-general"]').click();
    assert.equal(await page.locator('main').evaluate((el) => el.scrollTop), 0);
    const copyMenu = page.locator('[data-guide=settings-agent]').getByRole('button', { name: /复制 MCP 接入指令/ });
    await copyMenu.click();
    for (const client of ['Codex', 'DSH']) {
      await page.getByRole('menuitem').filter({ hasText: '复制给 ' + client }).waitFor();
    }
    await copyMenu.click();
    const calls = await page.evaluate((i) => window.calls.slice(i), initial);
    const writes = calls.filter(
      ([cmd, mod, op, file]) =>
        (mod === 'Fs' && /write|remove|rename/i.test(op) && file?.includes('settings.json')) ||
        /^(set_|apply_|undo_|export_|allow_|clash_start|relaunch_)/.test(cmd) ||
        mod === 'Dialog',
    );
    assert.deepEqual(writes, []);
    await page.setViewportSize({ width: 1280, height: 920 });
    await page.goto('https://settings.test/?seed#settings');
    await page.locator('html[data-theme="dark"]').waitFor();
    await input.waitFor();
    for (const key of ['live', 'library-permission', 'hpoi-permission', 'actions', 'python']) {
      const entry = SETTINGS_INDEX.find((r) => r.target === key);
      await input.fill(entry.title);
      await input.press('Enter');
      await checkFocus(entry.section, key);
    }
    for (const value of ['fake-inbox', 'fake-downloads', 'synthetic-account', 'synthetic-credential']) {
      await input.fill(value);
      await page.getByText(/未找到设置/).waitFor();
    }
    await input.fill('登录');
    await page.screenshot({ path: 'hpoi-qa/settings-login-wide.png' });
    await input.press('Enter');
    await checkFocus('pixiv', 'pixiv-login');
    assert.equal(await page.locator('[role="dialog"]:visible').count(), 0);
    assert.deepEqual(errors, []);
    console.log('Passed keyboard, pointer, IME, navigation, prerequisite and layout checks.');
  } finally {
    await browser.close();
  }
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
