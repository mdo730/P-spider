// Node 22.18+ 可直接读取仅包含类型标注的指南数据，不需要启动客户端。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { USER_GUIDE } = require('./src/content/user-guide.ts');
const dest = path.resolve(
  __dirname,
  'docs/navigation-guide.md',
);

const ids = new Set();
const toc = [];
const chapters = [];
for (const { id, title, items } of USER_GUIDE) {
  assert(/^[a-z-]+$/.test(id) && !ids.has(id), '章节标识重复或无效 ' + id);
  assert(
    title && items.length && items.every((text) => text.trim()),
    '空章节 ' + id,
  );
  ids.add(id);
  toc.push(`- [${title}](#${id})`);
  chapters.push(
    `<a id="${id}"></a>`,
    '',
    `## ${title}`,
    '',
    ...items.map(
      (text) =>
        '- ' +
        text.replace(
          /\*\.pre-import|\*\.bak-import-\*|%APPDATA%\\p-spider-navigation-test|pixiv:\/\/account\/login\?code=…/g,
          (value) => '`' + value + '`',
        ),
    ),
    '',
  );
}
const content = [
  '# P-Spider 2.0 导航测试版使用指南',
  '',
  'r8 请先完整解压，保留同目录的 aria2c.exe 和 resources。与 r6、r7 共用测试档案，启动前请从托盘退出旧测试版。',
  '',
  '在设置页按 Ctrl + F 搜索，按 Enter 定位。底部下载队列可按批次筛选，切换状态会保留所选批次。',
  '',
  ...toc,
  '',
  ...chapters,
].join('\n');

function checkGuide() {
  assert(
    fs.readFileSync(dest, 'utf8').replace(/\r\n/g, '\n') === content,
    '随包指南与客户端正文不同步，请运行 node export-user-guide.cjs',
  );
}

module.exports = { checkGuide };
if (require.main === module) {
  if (process.argv.includes('--check')) checkGuide();
  else fs.writeFileSync(dest, content);
  console.log(
    `${ids.size} chapters / ${USER_GUIDE.flatMap((s) => s.items).length} items / ${dest}`,
  );
}
