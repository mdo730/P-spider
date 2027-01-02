const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

async function run() {
  const browser = await chromium.launch({
    channel: process.env.PSPIDER_TEST_BROWSER || 'chrome',
    headless: true,
    chromiumSandbox: true,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(5000);
    const dist = path.resolve('hpoi-qa/frontend-queue');
    await page.route('**/*', (route) => {
      const url = new URL(route.request().url());
      const file = path.resolve(dist, '.' + (url.pathname === '/' ? '/index.html' : url.pathname));
      if (url.origin !== 'https://queue.test' || !file.startsWith(dist + path.sep) || !fs.existsSync(file))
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
        if (request.cmd === 'file_size' && window.qaSize) return done(window.qaSize);
        if (request.cmd === 'hist_append') {
          window.historyWrites = (window.historyWrites || 0) + 1;
          return done();
        }
        if (request.cmd === 'write_site_json') return done();
        if (request.__tauriModule === 'Path')
          return done(
            method === 'basename' ? msg.path : method === 'join' ? msg.paths.join('/') : 'C:/synthetic-only',
          );
        if (request.__tauriModule === 'Fs') {
          if (method === 'renameFile' && window.profile) {
            const oldName = msg.oldPath.split('/').pop();
            if (oldName in profile) {
              profile[msg.newPath.split('/').pop()] = profile[oldName];
              delete profile[oldName];
            }
            return done();
          }
          const file = msg.path?.split('/').pop();
          if (file && window.profile && /^(settings|app-state|subscriptions)\.json(\.tmp)?$/.test(file)) {
            if (method === 'exists') return done(file in profile);
            if (method === 'readTextFile') return done(JSON.stringify(profile[file]));
            if (method === 'writeFile') profile[file] = JSON.parse(new TextDecoder().decode(new Uint8Array(msg.contents)));
            return done();
          }
          if (msg.path?.includes('failed-downloads.json')) {
            if (method === 'writeFile') window.saved = new TextDecoder().decode(new Uint8Array(msg.contents));
            if (method === 'exists') return done(!!window.saved);
            if (method === 'readTextFile') return done(window.saved);
          }
          return done(method === 'exists' ? false : undefined);
        }
        if (request.__tauriModule === 'Dialog') {
          window.confirmation = msg.message;
          return done(window.accept !== false);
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
    if (process.argv.includes('--upgrade')) {
      await require('./check-upgrade.cjs')(page);
      assert.deepEqual(errors, []);
      return;
    }
    if (process.argv.includes('--aria')) {
      await require('./check-transfer.cjs')(page);
      assert.deepEqual(errors, []);
      return;
    }
    await page.goto('https://queue.test/#download-management');
    const click = (name) => page.getByRole('button', { name, exact: true }).click();
    const tab = (name) => page.getByRole('tab', { name }).click();
    const choose = async (num) => {
      await page.locator('.ant-select-selector').first().click();
      await page
        .locator('.ant-select-item-option')
        .filter({ hasText: '#' + num })
        .click();
    };
    page.on('pageerror', (e) => console.log(e.message));
    await page
      .locator('#queue-batches')
      .waitFor()
      .catch((e) => {
        console.log(errors);
        throw e;
      });
    await choose('111111');
    await page.getByText('a1.jpg').waitFor();
    const row = page.locator('[data-agent-snapshot-id=a1]');
    await page.evaluate(() => {
      const t = qa.tasks().find((t) => t.gid === 'a1');
      window.progressNode = document.querySelector('[data-agent-snapshot-id=a1] [role=progressbar]');
      qa.state().updateDownloadTask({ ...t, completeSize: 0, totalSize: 0, updatedAt: Date.now() + 5000 });
    });
    await row.getByText('等待响应', { exact: true }).waitFor();
    await page.evaluate(() => {
      const t = qa.tasks().find((t) => t.gid === 'a1');
      // 第一个模拟快照为阻止后台轮询覆盖而设置了未来时间，按同一时钟提交下一帧。
      qa.state().updateDownloadTask({ ...t, completeSize: 5, totalSize: Infinity, updatedAt: Date.now() + 1000 }, t.updatedAt);
    });
    await row.getByText('总量未知', { exact: true }).waitFor();
    await row.locator('.download-indeterminate').waitFor();
    assert.equal(await row.locator('[role=progressbar]').getAttribute('aria-valuenow'), null);
    await row.getByText('5%', { exact: true }).waitFor();
    assert(await page.evaluate(() => progressNode.isConnected));
    assert.equal(await page.getByText('b1.jpg').count(), 0);
    await page.locator('.ant-select-dropdown:visible').waitFor({ state: 'hidden' });
    await page.evaluate(() => {
      qa.calls.length = 0;
    });
    await page.screenshot({ path: 'hpoi-qa/queue-800.png' });
    await click('暂停 2 项');
    await click('继续 2 项');
    assert.deepEqual(await page.evaluate(() => qa.calls.slice(0, 4)), [
      ['aria2.pause', 'a1'],
      ['aria2.pause', 'a2'],
      ['aria2.unpause', 'a1'],
      ['aria2.unpause', 'a2'],
    ]);
    await tab(/错误/);
    const snapshot = await page.evaluate(
      () => qa.createAgentSnapshot({ id: 'download-management', name: '下载管理' }).context.downloads,
    );
    assert.equal(snapshot.total, 4);
    assert.deepEqual(
      snapshot.recentFailures.map((t) => t.id),
      ['a3'],
    );
    await page.evaluate(() => {
      window.accept = false;
    });
    await click('重试 1 项');
    assert.equal(await page.evaluate(() => qa.calls.length), 4);
    await page.evaluate(() => {
      window.accept = true;
    });
    await click('重试 1 项');
    await page.waitForFunction(() =>
      qa.tasks().some((t) => t.gid === 'new-a3' && t.batch.id === 'groupA111111'),
    );
    assert.equal(await page.evaluate(() => qa.tasks().find((t) => t.gid === 'b2').status), 'error');
    await tab(/已完成/);
    await click('移除 1 项');
    await page.waitForFunction(() => !qa.tasks().some((t) => t.gid === 'a4'));
    assert(await page.evaluate(() => qa.tasks().some((t) => t.gid === 'b4')));
    await tab(/下载中/);
    await choose('333333');
    await click('暂停 1 项');
    await page.getByText(/不支持暂停/).waitFor();
    const saved = await page.evaluate(async () => {
      qa.schedulePersistFailedTasks(qa.tasks(), true);
      await qa.flushFailedDownloadTasks();
      const restored = await qa.loadFailedDownloadTasks();
      return restored.map((t) => [t.fileName, t.batch?.id, t.autoRetryDisabled]);
    });
    assert(saved.some(([name, id, off]) => name === 'pending-c1.jpg' && id === 'groupC333333' && off));
    await click('继续 1 项');
    await page.waitForFunction(() =>
      qa.tasks().some((t) => t.gid.startsWith('pending-') && t.status === 'waiting'),
    );
    const outcome = await page.evaluate(async () => {
      const a = qa.make('a', 'fail', 'active'),
        b = qa.make('a', 'done', 'active'),
        c = qa.make('a', 'good', 'waiting');
      qa.queue.setState({
        downloadTasks: [a, { ...b, status: 'complete' }, c, qa.make('a', 'later', 'active')],
      });
      const result = await qa.runQueueAction('pause', [a, b, c]);
      const rows = Array.from({ length: 10000 }, (_, i) => qa.make('batch' + (i % 500), 'g' + i, 'error'));
      const grouped = qa.groupDownloads(rows);
      const legacy = qa.groupDownloads([
        qa.make(null, 'old1', 'error', { batch: undefined }),
        qa.make(null, 'old2', 'error', { batch: undefined }),
      ]);
      return [result, qa.calls.slice(-2), grouped.size, grouped.get('batch0').length, legacy.size];
    });
    assert.deepEqual(outcome, [
      { skipped: 1, failed: 1 },
      [
        ['aria2.pause', 'fail'],
        ['aria2.pause', 'good'],
      ],
      500,
      20,
      2,
    ]);
    await page.getByText('本批已清空', { exact: true }).first().waitFor();
    assert.equal(await page.locator('[role=listitem][data-agent-snapshot-id]').count(), 0);
    await click('查看全部');
    await page.getByText('fail.jpg').waitFor();
    const created = await page.evaluate(async () => {
      const params = (id) => ({
        source: 'figmemo',
        post: { id: 'test' },
        media: { fileName: id + '.jpg', url: 'https://test.invalid/' + id },
      });
      const batch = qa.newDownloadBatch();
      qa.queue.setState({ downloadTasks: [] });
      await qa.state().batchCreateDownloadTask([params('x1'), params('x2')], batch);
      await qa.state().batchCreateDownloadTask([params('x3')], batch);
      await qa.state().batchCreateDownloadTask([params('y1')]);
      const groups = Array.from(qa.groupDownloads(qa.tasks()).values(), (group) => group.length);
      await qa.state().createDownloadTask(params('single'));
      return [groups, qa.tasks().map((t) => [t.completeSize, t.totalSize, t.downloadSpeed])];
    });
    assert.deepEqual(created, [[3, 1], Array(5).fill([5, 100, 35])]);
    const paused = await page.evaluate(async () => {
      const rows = Array.from({ length: 1000 }, (_, i) =>
        qa.make('pause-test', 'pending-' + i, 'waiting', { source: 'pawchive' }),
      );
      qa.queue.setState({ downloadTasks: rows });
      let updates = 0;
      const stop = qa.queue.subscribe((s, prev) => {
        if (s.downloadTasks !== prev.downloadTasks) updates++;
      });
      await qa.runQueueAction('pause', rows);
      stop();
      return [updates, qa.tasks().filter((t) => t.status === 'paused').length];
    });
    assert.deepEqual(paused, [1, 1000]);
    assert.deepEqual(errors, []);
    console.log(
      'Passed batch isolation, pause/resume, retry, cancellation, removal, failed-task persistence, MEGA, pending, concurrent changes and 10000-task grouping.',
    );
  } finally {
    await browser.close();
  }
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
