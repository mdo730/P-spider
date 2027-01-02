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
        if (id.endsWith('/src/services/figmemo.ts') || id.endsWith('/src/services/moeyo.ts')) {
          const mocks = {
            loadCachedSitePosts: '[window.qaArticle]',
            refreshSitePosts: '[window.qaArticle]',
            fetchPostDetail: 'window.qaArticle',
            fetchPostImages: '[]',
          };
          if (id.endsWith('/figmemo.ts')) mocks.readFigmemoHpoiState = '({ hpoi: window.qaArticle.hpoi })';
          for (const [name, value] of Object.entries(mocks)) {
            const start = code.indexOf('export async function ' + name + '(');
            const body = code.indexOf('> {', start) + 3;
            if (start < 0 || body < 3) throw Error(name);
            code = code.slice(0, body) + 'if (window.qaArticle) return ' + value + ';\n' + code.slice(body);
          }
          return code;
        }
        if (id.endsWith('/src/twitter/api.ts')) {
          const mocks = {
            getAccountInfo: 'window.qaAccount',
            getUser: 'window.qaUser(screenName)',
            getUserMedias: 'window.qaPage(userId)',
          };
          for (const [name, stub] of Object.entries(mocks)) {
            const start = code.indexOf('export async function ' + name + '(');
            const body = code.indexOf('> {', start) + 3;
            if (start < 0 || body < 3) throw Error(name);
            code = code.slice(0, body) + 'return ' + stub + ';\n' + code.slice(body);
          }
          return code;
        }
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
