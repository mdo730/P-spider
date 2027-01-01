const { checkGuide } = require('./export-user-guide.cjs');

async function buildNavigation({ outDir = 'dist', plugins = [] } = {}) {
  checkGuide();
  const { build } = await import('vite');
  await build({ root: __dirname, plugins, build: { outDir, emptyOutDir: true, reportCompressedSize: false } });
}

module.exports = { buildNavigation };
if (require.main === module) {
  buildNavigation().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
