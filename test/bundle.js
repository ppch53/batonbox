import * as esbuild from 'esbuild';

// Miniflare tests run the real workerd runtime, which cannot resolve bare npm imports.
// Bundling mirrors what wrangler deploy does; cloudflare:* stays external as a workerd builtin.
// workerd treats every export as a handler entry, so re-export only the default handler.
export async function bundleWorker(entry = 'src/index.js') {
  const result = await esbuild.build({
    stdin: { contents: `export { default } from './${entry}';`, resolveDir: process.cwd(), loader: 'js' },
    bundle: true, format: 'esm', write: false,
    target: 'es2022', logLevel: 'silent', platform: 'neutral',
    mainFields: ['browser', 'module', 'main'], external: ['cloudflare:*'],
  });
  return result.outputFiles[0].text;
}
