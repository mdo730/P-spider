// Runs in the synthetic upgrade fixture with all HTTP and article data supplied locally.
const assert = require('node:assert/strict');

module.exports = async function checkArticleHpoi(page) {
  await page.evaluate(() => {
    const match = { itemId: 111, nameCN: 'Model', name: 'Model', companyName: 'Maker', tags: [] };
    window.qaArticle = {
      postId: '777', title: 'Maker「Model」', categories: [], date: '2026-05-01',
      folderName: 'fixture', folderPath: 'private-path', exists: false,
      imageCount: 0, link: 'https://example.org/article/777', hpoi: match,
      contentHtml: '<p>商品名：Model</p><p>メーカー：Maker</p>',
    };
    window.queryArticle = (method, args = {}) => qa.liveAction(method, args, {
      active: () => true, selected: () => undefined, progress: async () => {},
      confirm: () => { throw new Error('Read-only lookup requested a save'); },
    });
    const ipc = window.__TAURI_IPC__;
    window.__TAURI_IPC__ = req => {
      if (req.cmd !== 'network_fetch' || !req.url.startsWith('https://www.hpoi.net/')) return ipc(req);
      const done = body => window['_' + req.callback]({ status: 200, body });
      if (req.url.endsWith('/company/16')) return done('<a href="hobby/all?company=82">Maker</a>');
      if (req.url.endsWith('/company/17')) return done('<div>missing filter</div>');
      if (req.url.endsWith('/api/hobby/query-v2')) {
        const form = new URLSearchParams(req.body);
        if (form.get('company') !== '82') return done({ success: false });
        return done({ data: { list: [{ itemId: 111, nameCN: 'Model' }] } });
      }
      if (req.url.endsWith('/hobby/111')) {
        const product = {
          '@type': 'Product', name: 'Model', releaseDate: '2027-09',
          description: '制作: [{link=company/16, value=Maker}], 发行: [{link=company/17, value=Seller}], 角色: Iris',
        };
        return done('<script type="application/ld+json">' + JSON.stringify(product) + '</script>' +
          '<div class="swiper-slide items-process"><div class="item-time"><span>预订时间</span><span>5小时前</span></div>' +
          '<div class="item-detail">已开订，预计2027年9月出货</div></div>');
      }
      return done('');
    };
    for (const store of [qa.figmemo, qa.moeyo, qa.intel]) store.setState({ featureEnabled: true });
  });
  const call = (method, args) => page.evaluate(([name, params]) => window.queryArticle(name, params), [method,args]);
  const waitArticle = source => page.waitForFunction(async page => {
    const state = (await window.queryArticle('get_live_context')).data.page;
    return state?.page.id === page && state.context.article?.selected?.id === '777' && !state.context.article.loading;
  }, source);
  for (const source of ['figmemo','moeyo']) {
    await page.evaluate(page => qa.route.getState().openArticle(page, '777', null), source);
    await waitArticle(source);
    const result = await call('get_hpoi_product');
    if (result.status !== 'done') {
      const snapshot = (await call('get_live_context')).data.page;
      console.log({source, route:snapshot?.page, article:snapshot?.context.article, url:page.url()});
    }
    assert.equal(result.status, 'done', JSON.stringify(result));
    const { article, product } = result.data;
    assert.equal(article.page, source);
    assert.equal(article.product.maker, 'Maker');
    assert.equal(article.currentItemId, 111);
    assert.equal(product.character, 'Iris');
    assert.deepEqual(product.makers, [{id: 16, name:'Maker'}]);
    assert.equal(product.preorder.status, 'open');
    assert.doesNotMatch(JSON.stringify(result), /private-path|contentHtml/);
    const target = { page:source, postId:article.postId, itemId:111, companyId:16 };
    assert.equal((await call('open_hpoi', {...target, postId:'999'})).status, 'conflict');
    assert.equal((await call('open_hpoi', {...target, companyId:17})).status, 'conflict');
    assert.equal((await call('open_hpoi', target)).status, 'done');
    const header = page.locator('[data-hpoi-entity-type="company"][data-hpoi-entity-id="16"]');
    await header.waitFor();
    const recent = await call('list_hpoi_company_products', {companyId:16,limit:2});
    assert.equal(recent.status,'done',JSON.stringify(recent));
    assert.equal(recent.data.products[0].release.status,'planned');
    assert.equal(recent.data.products[0].preorder.status,'open');
    await header.getByRole('button',{ name:/^返\s*回$/ }).click();
    await waitArticle(source);
  }
  assert.equal((await call('list_hpoi_company_products',{companyId:17})).status, 'failed');
  console.log('Passed fig-memo and Moeyo article context, HPOI maker checks, recent products, navigation and return.');
};
