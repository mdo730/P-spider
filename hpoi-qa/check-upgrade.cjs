// node hpoi-qa/check-queue.cjs --upgrade。仅使用内存中的旧档案和合成的站点响应。
const assert = require('node:assert/strict');
module.exports = async function checkUpgrade(page) {
  assert.equal(require('../src-tauri/tauri.conf.json').tauri.bundle.identifier, 'p-spider');
  await page.addInitScript(() => {
    const author = (id, extra = {}) => ({
      id, username: id, source: 'twitter', enabled: true, status: 'idle', intervalMin: 720,
      mediaTypes: ['photo'], downloadedCount: 7, dailyStats: {}, ...extra,
    });
    window.profile = {
      'settings.json': { version: 7, state: {
        sidebar: { iconOnly: true }, timeline: { rangeDays: 13 }, app: { theme: 'dark' },
        download: { saveDirBase: 'C:/old-folder', sameFileSkip: false },
      } },
      'subscriptions.json': { version: 7, state: { subscriptions: [
        author('old', { status: 'error', errorMessage: '账号已停用' }),
        author('slow', { status: 'error', errorMessage: 'X 限流中，约 8 分钟后重试' }),
        author('stale', { status: 'running' }),
        ...Array.from({ length: 10 }, (_, i) => author('service/' + i, { source: 'pawchive' })),
      ] } },
      'app-state.json': { version: 1, state: { cookieString: 'synthetic' } },
    };
    window.qaAccount = { screenName: 'Example', avatar: '' };
    const ipc = window.__TAURI_IPC__;
    window.__TAURI_IPC__ = (req) => {
      const done = window['_' + req.callback];
      if (req.message?.cmd === 'listen' && req.message.event?.startsWith('assistant-delta-')) {
        window.codexListener = req.message;
        return done(202);
      }
      if (req.cmd === 'hist_activity_totals') {
        window.lastInterval = [req.start,req.end];
        return done({subscription:{images:47,videos:5,gifs:2,other:1},manual:{images:3}});
      }
      if (req.cmd === 'codex_models') {
        window.modelReads = (window.modelReads || 0) + 1;
        return done([
          { model: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', efforts: ['low', 'high', 'persistent'] },
          ...window.missingSol ? [] : [{ model: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', efforts: ['low', 'medium'] }],
        ]);
      }
      if (req.cmd === 'assistant_close') {
        window.closedSession = req.sessionId;
        return done();
      }
      if (req.cmd === 'assistant_send') {
        (window.codexTurns ||= []).push({ text: req.text, sessionId: req.sessionId, provider: req.provider, choice: req.choice, dshProfile: req.dshProfile, mcp: req.mcp });
        const listener = window.codexListener;
        if (listener.event !== 'assistant-delta-' + req.requestId || listener.windowLabel !== 'main') {
          return window['_' + req.error]('bad listener');
        }
        if (req.mcp && req.text === '等候操作确认') {
          window['_' + listener.handler]({payload:{tool:'awaiting_confirmation'}});
          return;
        }
        window['_' + listener.handler]({ payload: '模拟答复' });
        if (req.text === '取消一轮') return;
        return done('模拟答复已完成');
      }
      if (req.cmd === 'detect_assistant_clients') {
        window.clientChecks = (window.clientChecks || 0) + 1;
        return done(['codex', 'dsh']);
      }
      if (req.cmd === 'network_fetch' && req.url.includes('UserByScreenName')) {
        if (window.noAvatar) return done({ status: 503 });
        const result = { core: { screen_name: 'Example' }, avatar: { image_url: 'https://pbs.twimg.com/profile_images/test.png' } };
        return done({ status: 200, body: { data: { user: { result } } } });
      }
      if (req.cmd === 'network_fetch' && req.url === 'https://pbs.twimg.com/profile_images/test.png') {
        const pixel = document.createElement('canvas');
        pixel.width = pixel.height = 4;
        pixel.getContext('2d').fillRect(0, 0, 4, 4);
        return done({ status: 200, body: pixel.toDataURL().split(',')[1], headers: { 'content-type': ['image/png'] } });
      }
      return ipc(req);
    };
    window.qaUser = async (id) => ({ id, screenName: id, name: id });
    window.qaPage = () => ({ twitterPosts: [] });
  });
  page.on('pageerror', (err) => console.log(err.message));
  await page.goto('https://queue.test/?upgrade#timeline');
  const bell = page.locator('#timeline-subscriptions-button');
  const click = (name) => page.getByRole('button', { name, exact: true }).click();
  await bell.waitFor();
  if (process.argv.includes('--article-hpoi')) return require('./check-article-hpoi.cjs')(page);
  assert.equal(await bell.getAttribute('title'), '订阅管理 · 1 条异常提醒');
  assert.equal(await page.locator('aside [aria-label^=订阅异常]').count(), 0);
  const avatar = page.locator('[data-guide=sidebar-account] img[alt=头像]');
  await avatar.waitFor();
  assert.equal(await avatar.evaluate((el) => el.naturalWidth), 4);
  await require('./check-assistant.cjs')(page);
  const footer = page.locator('aside nav[aria-label=侧栏底部]');
  const about = footer.locator('[aria-label=关于]');
  await page.evaluate(() => qa.updates.setState({ hasUpdate: true }));
  await about.locator('.bg-red-500').waitFor();
  for (const iconOnly of [true, false]) {
    await page.evaluate((iconOnly) => qa.settings.getState().updateOne('sidebar', 'iconOnly', iconOnly), iconOnly);
    await page.waitForFunction((iconOnly) =>
      document.querySelector('aside[aria-label=侧边栏]').getBoundingClientRect().width === (iconOnly ? 56 : 208), iconOnly);
    await footer.evaluate(async (el) => {
      await Promise.all(el.closest('aside').getAnimations().map((a) => a.finished));
    });
    const before = await footer.boundingBox();
    await click('更多功能');
    assert.equal(await page.locator('#sidebar-more-pages [aria-label=设置], #sidebar-more-pages [aria-label=关于]').count(), 0);
    assert.deepEqual(await footer.boundingBox(), before);
    assert.deepEqual(await footer.locator('button').evaluateAll((nodes) => nodes.map((n) => n.ariaLabel)), ['设置', '关于']);
    await click('更多功能');
    assert((await about.boundingBox()).y > 450);
  }
  await page.evaluate(() => qa.settings.getState().updateOne('sidebar', 'iconOnly', true));
  assert.deepEqual(await page.evaluate(() => {
    const settings = qa.settings.getState();
    return [settings.timeline.rangeDays, settings.download.saveDirBase, settings.download.sameFileSkip,
      settings.sidebar.iconOnly, settings.guide.onboardingDone, qa.subs.getState().subscriptions.length];
  }), [13, 'C:/old-folder', false, true, true, 13]);
  await bell.click();
  await click('订阅异常 1');
  await page.getByText('显示 1 / 13 位作者').waitFor();
  await click('忽略全部');
  await page.getByText('显示 13 / 13 位作者').waitFor();
  await page.waitForFunction(() => profile['subscriptions.json'].state.subscriptions[0].ignoredError === '账号已停用');
  await page.evaluate(() => qa.subs.persist.rehydrate());
  await page.evaluate(() => {
    qa.route.getState().setSubscriptionFilter({ status: 'error' });
    qa.route.getState().returnFromPanel();
  });
  await bell.waitFor();
  assert.equal(await bell.getAttribute('title'), '订阅管理');
  await bell.click();
  await page.getByText('显示 13 / 13 位作者').waitFor();
  await page.locator('[aria-label=筛选平台] .ant-select-selector').click();
  await page.locator('.ant-select-item-option').filter({ hasText: 'Pawchive' }).click();
  await page.getByText('显示 10 / 13 位作者').waitFor();
  await page.evaluate(() => {
    const { updateSubscription } = qa.subs.getState();
    updateSubscription('old', { status: 'running', errorMessage: undefined });
    updateSubscription('old', { status: 'error', errorMessage: '账号已停用' });
    qa.route.getState().returnFromPanel();
  });
  await bell.waitFor();
  assert.equal(await bell.getAttribute('title'), '订阅管理');
  await page.evaluate(() => {
    qa.subs.getState().updateSubscription('old', { status: 'idle' });
    qa.subs.getState().updateSubscription('old', { status: 'error', errorMessage: '账号已停用' });
  });
  await page.waitForFunction(() => document.querySelector('#timeline-subscriptions-button').title.includes('异常'));
  const base = await bell.boundingBox();
  assert.equal(base.width, 44);
  await page.evaluate(() => qa.progress.setState({
    done: 10, total: 17, current: 'sample_author', newCount: 0,
  }, true));
  const circle = bell.locator('[role=progressbar].ant-progress-circle');
  await circle.waitFor();
  await bell.evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((animation) => animation.finished));
  });
  assert.equal(await circle.locator('.ant-progress-text').textContent(), '10');
  assert.equal(await bell.locator('.ant-progress-line').count(), 0);
  const label = await bell.getByText('更新订阅 10/17', { exact: true }).boundingBox();
  const author = await bell.getByText('sample_author', { exact: true }).boundingBox();
  assert(author.y >= label.y + label.height && label.x === author.x);
  assert((await circle.boundingBox()).x < label.x);
  const expanded = await bell.boundingBox();
  assert(expanded.x < base.x);
  assert.equal(base.x + base.width, expanded.x + expanded.width);
  await bell.screenshot({ path: 'hpoi-qa/bell-expanded.png', animations: 'disabled' });
  await page.evaluate(() => qa.progress.setState(null, true));
  await page.waitForFunction(() => document.querySelector('#timeline-subscriptions-button').getBoundingClientRect().width === 44);
  assert.deepEqual(await bell.boundingBox(), base);
  await bell.screenshot({ path: 'hpoi-qa/bell-idle.png', animations: 'disabled' });
  await page.evaluate(() => {
    qa.subs.setState({ subscriptions: [] });
    window.checks = [];
    window.qaPage = async (id) => {
      checks.push(id);
      if (id === 'a') await new Promise((resolve) => { window.release = resolve; });
      return { twitterPosts: [] };
    };
    qa.subs.getState().importSubscriptions(JSON.stringify({ subscriptions: [{ username: 'a' }, { username: 'b' }] }));
    window.completed = false;
    window.done = qa.subs.getState().checkAll().then((r) => { window.completed = true; return r; });
  });
  await page.waitForFunction(() => window.release && document.querySelector('#timeline-subscriptions-button').offsetWidth > 44);
  await bell.click();
  await page.getByText('检查进行中 0/2').waitFor();
  assert.equal(await page.evaluate(() => completed), false);
  await page.evaluate(() => release());
  assert.deepEqual(await page.evaluate(() => done), { success: 2, failed: 0, skipped: 0, cooldown: 0 });
  assert.deepEqual(await page.evaluate(() => checks), ['a', 'b']);
  await page.getByText('刷新全部订阅').waitFor();
  const result = await page.evaluate(async () => {
    const sub = qa.subs.getState().subscriptions[0];
    const old = '1900000000000000010', fresh = '1900000000000000011';
    const user = { id: 'a', screenName: 'a' };
    const post = (id) => ({ id, user, views:id===old?100:id===fresh?0:undefined, favoriteCount:id===fresh?20:3, medias: [{ id, type: 'photo', url: 'https://pbs.twimg.com/media/' + id + '.jpg' }] });
    qa.subs.setState({ subscriptions: [{ ...sub, lastTweetId: old }] });
    window.qaPage = () => ({ twitterPosts: [post(old), post(fresh), post(fresh)] });
    const enqueued = [];
    qa.queue.setState({ batchCreateDownloadTask: async (jobs) => {
      enqueued.push(...jobs.map((j) => j.post.id));
      return jobs.length;
    } });
    const read = () => qa.subs.getState().subscriptions[0].lastTweetId;
    Object.defineProperty(qa.aria2, 'ready', { value: false });
    const failed = await qa.subs.getState().checkAll();
    const held = read();
    Object.defineProperty(qa.aria2, 'ready', { value: true });
    // 服务端旧页不再包含新帖时，仍可由同账号的时间流缓存找回。
    window.qaPage = () => ({ twitterPosts: [post(old)] });
    await qa.subs.getState().checkAll();
    await qa.subs.getState().checkAll();
    const next = '1900000000000000012';
    window.qaPage = () => ({ twitterPosts: [post(fresh), post(old), post(next), post(next)] });
    await qa.subs.getState().checkAll();
    return [failed.failed, held === old, read() === next, enqueued, fresh, next];
  });
  assert.deepEqual(result.slice(0, 4), [1, true, true, [result[4], result[5]]]);
  const activity = await page.evaluate(async () => {
    const route = qa.route.getState().route.id;
    const ctx = {active:()=>true};
    const time = new Date().toISOString();
    await qa.feed.writeFeedItems([
      {id:'1900000000000000011',source:'pixiv',time,medias:[],imageCount:6,bookmarks:56,views:7},
      {id:'legacy',source:'twitter',time,medias:[]},
      {id:'archive',source:'pawchive',time,medias:[{type:'photo',url:'https://example.org/file.zip'}]},
    ]);
    const stats=await qa.liveAction('get_activity_stats',{},ctx);
    const today=new Date().setHours(0,0,0,0);
    const local=window.lastInterval[0]===today;
    const rank=await qa.liveAction('rank_timeline_posts',{period:'today',platform:'twitter',query:'@a'},ctx);
    const all=await qa.liveAction('rank_timeline_posts',{metric:'bookmarks'},ctx);
    const denied=await qa.liveAction('get_activity_stats',{},{active:()=>false});
    return [stats.data,rank.data.rankings,all.data.rankings[0],local,route===qa.route.getState().route.id,denied.status];
  });
  const [stats,[views,likes],bookmarks,local,unchanged,denied]=activity;
  assert.equal(stats.completed.subscription.images,47);
  assert.equal(stats.published.knownImages,9);
  assert.equal(views.measured,2);
  assert.equal(views.missing,1);
  assert.equal(views.top[0].views,100);
  assert.equal(likes.top[0].id,result[4]);
  assert.equal(bookmarks.top[0].platform,'pixiv');
  assert(local && unchanged && denied==='denied');
  console.log('Passed cross-page stats, calendar boundaries, separate rankings, missing metrics, multi-page Pixiv and access denial.');
  await page.evaluate(() => {
    const first = qa.subs.getState().subscriptions[0];
    qa.subs.setState({ subscriptions: [first, { ...first, id: 'b' }, { ...first, id: 'c', source: 'pixiv' }] });
    window.qaUser = () => { throw Object.assign(new Error('429'), { rateLimitReset: Date.now() + 60000 }); };
  });
  await page.getByText('刷新全部订阅', { exact: true }).click();
  await page.getByText('订阅检查成功 0 · 失败 1 · 跳过 1 · 限流冷却 1').waitFor();
  assert.equal(await page.evaluate(() => qa.subs.getState().subscriptions[1].status), 'idle');
  await page.evaluate(() => {
    window.noAvatar = true;
    qa.account.getState().setCookieString('synthetic-2');
  });
  await avatar.waitFor();
  assert.equal(await avatar.evaluate((el) => el.naturalWidth), 4);
  await page.evaluate(() => {
    window.qaAccount = { screenName: 'Different', avatar: '' };
    qa.account.getState().setCookieString('synthetic-3');
  });
  await page.locator('[data-guide=sidebar-account] a[href$=Different]').waitFor();
  assert.equal(await avatar.count(), 0);
  await page.evaluate(() => qa.account.getState().setCookieString(''));
  await page.waitForFunction(() => !localStorage.getItem('p-spider.x-avatar'));
  for (const label of ['设置', '关于']) {
    const button = footer.getByRole('button', { name: label, exact: true });
    await button.click();
    await footer.locator('[aria-current=page][aria-label=' + label + ']').waitFor();
  }
  await require('./check-article-hpoi.cjs')(page);
  console.log('Passed avatar recovery, account isolation, fixed footer and version badge.');
  console.log('Passed startup, filters, alerts, progress, shared checks, cooldown and out-of-order X media.');
};
