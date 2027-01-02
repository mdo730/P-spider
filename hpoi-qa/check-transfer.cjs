// node hpoi-qa/check-queue.cjs --aria。下载源与 aria2 RPC 都只在回环地址监听。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');

module.exports = async function checkTransfer(page) {
  const dir = fs.mkdtempSync(path.resolve('hpoi-qa/frontend-queue/transfer-'));
  const file = 'sample.bin';
  const data = Buffer.alloc(12 * 1024 * 1024, 73);
  const starts = [];
  const source = http.createServer((req, res) => {
    const start = Number(req.headers.range?.match(/bytes=(\d+)-/)?.[1] || 0);
    starts.push(start);
    res.writeHead(start ? 206 : 200, {
      'Accept-Ranges': 'bytes',
      'Content-Length': data.length - start,
      ...(start ? { 'Content-Range': 'bytes ' + start + '-' + (data.length - 1) + '/' + data.length } : {}),
    });
    let n = start;
    const timer = setInterval(() => {
      res.write(data.subarray(n, n + 65536));
      n += 65536;
      if (n >= data.length) res.end();
    }, 45);
    res.on('close', () => clearInterval(timer));
  });
  source.listen(0, '127.0.0.1');
  await once(source, 'listening');
  const url = 'http://127.0.0.1:' + source.address().port + '/' + file;
  const secret = randomUUID();
  let port, child, stopped, gid;
  async function rpc(method, ...params) {
    const res = await fetch('http://127.0.0.1:' + port + '/jsonrpc', {
      method: 'POST',
      body: JSON.stringify({ id: 'qa', jsonrpc: '2.0', method: 'aria2.' + method, params: ['token:' + secret, ...params] }),
      signal: AbortSignal.timeout(3000),
    });
    const reply = await res.json();
    if (reply.error) throw Error(reply.error.message);
    return reply.result;
  }
  async function start() {
    const probe = http.createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    port = probe.address().port;
    await new Promise((ok) => probe.close(ok));
    child = spawn(path.resolve('src-tauri/binaries/aria2c-x86_64-pc-windows-msvc.exe'), [
      '--no-conf', '--enable-rpc', '--rpc-listen-all=false', '--rpc-listen-port=' + port,
      '--rpc-secret=' + secret, '--auto-save-interval=1', '--file-allocation=none',
      '--no-proxy=127.0.0.1', '--split=1',
    ], { cwd: dir, windowsHide: true, stdio: 'ignore' });
    stopped = once(child, 'exit');
    for (let i = 0; i < 60; i++) {
      if (await rpc('getVersion').catch(() => false)) return;
      await sleep(100);
    }
    throw Error('aria2 start failed');
  }
  async function stop() {
    if (child && child.exitCode === null) {
      await rpc('shutdown').catch(() => child.kill());
      const timeout = setTimeout(() => child.kill(), 7000);
      await stopped;
      clearTimeout(timeout);
    }
  }
  try {
    await start();
    const submit = async () => gid = await rpc('addUri', [url], { dir, out: file });
    await page.exposeFunction('localTransfer', async (action, id) => {
      if (action === 'addUri') return submit();
      assert(['pause', 'unpause', 'tellStatus'].includes(action));
      assert.equal(id, gid);
      return rpc(action, id);
    });
    const load = async (saved) => {
      await page.goto('https://queue.test/#download-management');
      await page.waitForFunction(() => window.qa);
      await page.evaluate(async ({ saved, gid, file, dir, url }) => {
        qa.queue.setState({ downloadTasks: [] });
        window.qaSize = 12582912;
        qa.aria2.tellStatus = async (ids) => Array.isArray(ids)
          ? Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await localTransfer('tellStatus', id)])))
          : localTransfer('tellStatus', ids);
        qa.aria2.invoke = (method, arg) => method === 'aria2.changeGlobalOption'
          ? Promise.resolve('OK') : localTransfer(method.slice(6), arg);
        if (saved) {
          window.saved = saved;
          const rows = await qa.loadFailedDownloadTasks();
          if (rows.length !== 1 || !rows[0].autoRetryDisabled) throw Error('丢失暂停任务');
          qa.queue.setState({ downloadTasks: rows });
          await qa.state().redownloadTask(rows[0].gid);
        } else {
          const task = qa.make('real', gid, 'active', {
            fileName: file, dir, downloadUrl: url, completeSize: 0, totalSize: Infinity,
          });
          qa.queue.setState({ downloadTasks: [task] });
        }
      }, { saved, gid, file, dir, url });
    };
    await submit();
    await load();
    const track = page.locator('[data-agent-snapshot-id] [role=progressbar]').first();
    await track.waitFor();
    await page.waitForFunction(() => qa.tasks()[0]?.completeSize > 0);
    let previous = 0;
    for (let i = 0; i < 3; i++) {
      await page.waitForFunction((last) => qa.tasks()[0].completeSize > last, previous);
      const sample = await track.evaluate((el) => {
        const t = qa.tasks()[0];
        return [t.completeSize, t.totalSize, Number(el.getAttribute('aria-valuenow')),
          100 * el.firstElementChild.getBoundingClientRect().width / el.getBoundingClientRect().width,
          getComputedStyle(el.firstElementChild).backgroundColor];
      });
      console.log('progress', sample);
      const [bytes, total, pct, width, color] = sample;
      assert.equal(total, data.length);
      assert.equal(pct, Math.floor(1000 * bytes / total) / 10);
      assert(Math.abs(pct - width) < 0.1);
      assert.notEqual(color, 'rgba(0, 0, 0, 0)');
      previous = bytes;
    }
    await page.evaluate(() => qa.state().pauseDownloadTask(qa.tasks()[0].gid));
    await page.waitForFunction(() => qa.tasks()[0].status === 'paused');
    await page.evaluate(() => qa.state().unpauseDownloadTask(qa.tasks()[0].gid));
    await page.waitForFunction(() => qa.tasks()[0].status === 'active');
    await page.evaluate(() => qa.state().pauseDownloadTask(qa.tasks()[0].gid));
    await page.waitForFunction(() => qa.tasks()[0].status === 'paused');
    const saved = await page.evaluate(async () => {
      qa.schedulePersistFailedTasks(qa.tasks(), true);
      await qa.flushFailedDownloadTasks();
      return window.saved;
    });
    await page.goto('about:blank');
    await stop();
    assert(fs.existsSync(path.join(dir, file + '.aria2')));
    starts.length = 0;
    await start();
    await load(saved);
    await page.waitForFunction(() => qa.tasks()[0].status === 'complete' && window.historyWrites, null, { timeout: 30000 });
    assert.equal(await page.evaluate(() => historyWrites), 1);
    assert(starts.some((n) => n > 0));
    assert(fs.readFileSync(path.join(dir, file)).equals(data));
    await page.getByRole('tab', { name: /已完成/ }).click();
    await page.getByText('100%', { exact: true }).waitFor();
    console.log('Passed progress, pause, resume, engine restart, Range, file and history.', starts);
  } finally {
    await stop();
    source.close();
    for (const name of [file, file + '.aria2']) {
      const output = path.join(dir, name);
      if (fs.existsSync(output)) fs.unlinkSync(output);
    }
    fs.rmdirSync(dir);
  }
};
