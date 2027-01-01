const assert = require('node:assert/strict');
const { SETTINGS_INDEX, SETTINGS_SECTIONS, searchSettings } = require('../src/content/settings-search.ts');

const targets = (q) => searchSettings(q).results.map((r) => r.target);
assert.deepEqual(new Set(SETTINGS_INDEX.map((r) => r.section)), new Set(Object.keys(SETTINGS_SECTIONS)));
assert.equal(new Set(SETTINGS_INDEX.map((r) => r.section + '/' + r.target)).size, SETTINGS_INDEX.length);

const cases = new Map([
  ['深色模式', 'theme'],
  ['全局暂停自动下载', 'spectator'],
  ['开机自启', 'startup'],
  ['MCP', 'agent'],
  ['HPOI 校正权限', 'hpoi-permission'],
  ['系统代理', 'proxy'],
  ['Clash 订阅链接', 'clash-url'],
  ['节点测速', 'nodes'],
  ['隐藏页面', 'sidebar'],
  ['正文折叠', 'timeline'],
  ['下载目录', 'saveDirBase'],
  ['%USER_NAME%', 'dirTemplate'],
  ['ＰＡＷＣＨＩＶＥ 模板', 'pawchiveFileNameTemplate'],
  ['自动重试下载', 'autoRetryFailed'],
  ['P 站登录', 'pixiv-login'],
  ['refresh token', 'token'],
  ['fig-memo建库', 'articles'],
  ['moeyo 分类订阅', 'categories'],
  ['HPOI索引', 'hpoi-index'],
  ['hpoi', 'hpoi-enable'],
  ['旧文件改名', 'rename'],
  ['Google Lens', 'image-search'],
  ['订阅 JSON', 'subscriptions'],
  ['备份设置', 'backup-zip'],
  ['.pspider', 'full-sync'],
  ['撤销导入', 'undo-import'],
  ['清理旧备份', 'cleanup'],
  ['缩略图', 'thumbnails'],
  ['WD14', 'wd14'],
  ['CUDA', 'python'],
]);
for (const [query, expected] of cases) assert.equal(targets(query)[0], expected, query);
for (const query of ['观察', '只观察这个作者', 'X 登录', '删除文件', '管理启动器库']) {
  assert.deepEqual(targets(query), [], query);
  assert.equal(searchSettings(query).tips.length, 1, query);
}
assert.equal(searchSettings('移除库').tips.length, 2);
assert.equal(searchSettings('只看更新不下载').tips.length, 1);
assert.deepEqual(targets('只看更新不下载'), ['spectator']);
assert.deepEqual(targets('清缓存'), ['cleanup', 'thumbnails']);
assert.deepEqual(targets('模板'), ['dirTemplate', 'fileNameTemplate', 'pawchiveFileNameTemplate', 'rename']);
assert.deepEqual(new Set(targets('备份')), new Set(['subscriptions', 'backup-zip', 'full-sync', 'cleanup']));
assert.equal(searchSettings('换电脑').results[0].group, 'tools');
for (const query of ['', '  ', 'C:/synthetic-only', 'synthetic-account', 'fake-credential-98765']) {
  assert.deepEqual(searchSettings(query), { results: [], tips: [] });
}
console.log('Search coverage, aliases, ranking, disambiguation and empty-result checks passed.');
