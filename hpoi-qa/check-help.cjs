// 在导航测试版源码目录执行。只解析静态引导数据，模拟缺少可选站点的情况，不运行操作回调。
const fs = require('node:fs'),
  path = require('node:path'),
  ts = require('typescript'),
  assert = require('node:assert/strict');
const { USER_GUIDE } = require('../src/content/user-guide.ts');
require('../export-user-guide.cjs').checkGuide();
const src = fs.readFileSync('src/content/real-tours.ts', 'utf8');
const p = ts.transpileModule(src, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
  },
}).outputText;
const lib = {};
new Function('exports', 'require', p)(lib, (name) => {
  assert.equal(name, '../stores/library-roots');
  return {};
});
const { REAL_GUIDE_TOURS: tours, resolveRealGuideSteps: resolve } = lib;
const ui = fs
  .readdirSync('src', { recursive: true })
  .filter((file) => file.endsWith('.tsx'))
  .map((file) => fs.readFileSync(path.join('src', file), 'utf8'))
  .join('\n');
const targets = [
  ...new Set(
    tours.flatMap((t) => t.steps.map((s) => s.target).filter(Boolean)),
  ),
];
const missing = targets.filter(
  (target) =>
    !ui.includes(target) &&
    !(
      target === 'settings-tab-general' && ui.includes('settings-tab-${g.key}')
    ),
);
assert.deepEqual(missing, [], '引导引用了界面不存在的控件');
const routes = new Set(
  Array.from(
    fs
      .readFileSync('src/constants/routes.tsx', 'utf8')
      .matchAll(/^\s+id: '([^']+)'/gm),
    (x) => x[1],
  ),
);
console.log({
  missing,
  anchors: targets.length,
  steps: tours.flatMap((t) => t.steps).length,
  tours: tours.length,
  chapters: USER_GUIDE.length,
});
assert.equal(new Set(tours.map((t) => t.id)).size, tours.length);
for (const s of USER_GUIDE)
  assert(
    tours.some((t) => t.sectionId === s.id),
    s.id,
  );
for (const t of tours) {
  assert.equal(new Set(t.steps.map((s) => s.id)).size, t.steps.length, t.id);
  assert.equal(resolve(t, routes).length, t.steps.length, t.id);
  assert(!t.sectionId || USER_GUIDE.some((s) => s.id === t.sectionId));
  const basic = new Set([
    'timeline',
    'subscription',
    'download-management',
    'settings',
  ]);
  const steps = resolve(t, basic);
  assert(
    steps.length && steps.every((s) => !s.route || basic.has(s.route)),
    t.id,
  );
}
const contextPages = USER_GUIDE.flatMap((s) => s.pages ?? []);
assert.equal(new Set(contextPages).size, contextPages.length);
assert(contextPages.every((page) => routes.has(page)));
for (const excluded of [
  'home',
  'archiver',
  'pixiv',
  'intel',
  'moeyo',
  'figmemo',
  'library',
  'launcher',
]) {
  const partial = new Set(routes);
  partial.delete(excluded);
  for (const tour of tours) {
    const steps = resolve(tour, partial);
    assert(
      steps.length && steps.every((s) => s.route !== excluded),
      tour.id + ' / hidden ' + excluded,
    );
  }
}
console.log('guide links, anchors, chapters and optional route checks passed');
