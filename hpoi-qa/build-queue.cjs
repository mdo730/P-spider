// 单独构建模拟队列。测试入口仅注入本目录下的独立产物。
const { buildNavigation } = require('../build-navigation.cjs');
const fs = require('node:fs');
const fixture = fs.readFileSync('hpoi-qa/queue-fixture.js', 'utf8');
buildNavigation({
  outDir: 'hpoi-qa/frontend-queue',
  plugins: [
    {
      name: 'synthetic-queue',
      enforce: 'pre',
      transform(code, id) {
        if (!id.endsWith('/src/main.tsx')) return;
        const anchor = "const { App } = await import('./App');";
        if (!code.includes(anchor)) throw new Error('找不到主入口');
        return code.replace(anchor, anchor + '\n' + fixture);
      },
    },
  ],
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
