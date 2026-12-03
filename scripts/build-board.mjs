import { build } from 'esbuild';
import { cp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

export async function buildBoard({ sourceDir = path.join(root, 'web'), outDir = path.join(root, 'dist/board') } = {}) {
  sourceDir = await realpath(sourceDir);
  // Keep earlier fingerprinted chunks available to tabs opened before a deploy.
  // Stable source URLs remain available for older clients and local debugging.
  await mkdir(outDir, { recursive: true });
  await cp(sourceDir, outDir, { recursive: true });
  const options = {
    absWorkingDir: root,
    outdir: path.join(outDir, 'assets'),
    entryNames: '[name]-[hash]',
    chunkNames: 'chunks/[name]-[hash]',
    bundle: true,
    splitting: true,
    format: 'esm',
    target: 'es2022',
    minify: true,
    metafile: true,
    legalComments: 'eof',
  };
  const entries = {
    'bootstrap.js': 'bootstrap',
    'app.js': 'app',
    'style.css': 'style',
    // 图墙是独立页面（/s/:slug/wall），自己的脚本与样式单独打包，不影响首页首屏。
    'wall.js': 'wall',
    'wall.css': 'wall-styles',
  };
  const result = await build({
    ...options,
    entryPoints: Object.fromEntries(Object.entries(entries)
      .map(([name, out]) => [out, path.join(sourceDir, name)])),
  });
  // This helper executes as a classic script inside an opaque sandbox, where
  // ES modules would require CORS. Keep it self-contained.
  const helper = await build({
    ...options, splitting: false, format: 'iife',
    entryPoints: { 'bilibili-metadata': path.join(sourceDir, 'bilibili-metadata.js') },
  });
  Object.assign(result.metafile.inputs, helper.metafile.inputs);
  Object.assign(result.metafile.outputs, helper.metafile.outputs);
  const outputs = result.metafile.outputs;
  const entry = name => Object.keys(outputs).find(output => outputs[output].entryPoint
    && path.resolve(root, outputs[output].entryPoint) === path.join(sourceDir, name));
  const assetURL = output => '/' + path.relative(outDir, path.resolve(root, output)).split(path.sep).join('/');
  const preloadsFor = entryName => {
    const seen = new Set();
    const walk = output => {
      if (seen.has(output)) return;
      seen.add(output);
      for (const imported of outputs[output].imports) {
        if (!imported.external && imported.kind === 'import-statement') walk(imported.path);
      }
    };
    walk(entry(entryName));
    return [...seen];
  };
  const preloadTags = entryName => preloadsFor(entryName)
    .map(output => `  <link rel="modulepreload" href="${assetURL(output)}">`).join('\n');
  // Discover the home bundle and its shared imports immediately, without
  // preloading any optional feature or Markdown parser.
  const preloads = preloadsFor('app.js').map(assetURL);
  const html = (await readFile(path.join(sourceDir, 'index.html'), 'utf8'))
    .replace('href="/style.css"', `href="${assetURL(entry('style.css'))}"`)
    .replace('src="/bootstrap.js"', `src="${assetURL(entry('bootstrap.js'))}"`)
    .replace('</head>', `${preloadTags('app.js')}\n</head>`);
  await writeFile(path.join(outDir, 'index.html'), html);
  // 图墙页同样换成带 hash 的静态资源，构建之间可以直接长期缓存。
  const wallHtml = (await readFile(path.join(sourceDir, 'wall.html'), 'utf8'))
    .replace('href="/style.css"', `href="${assetURL(entry('style.css'))}"`)
    .replace('href="/wall.css"', `href="${assetURL(entry('wall.css'))}"`)
    .replace('src="/wall.js"', `src="${assetURL(entry('wall.js'))}"`)
    .replace('</head>', `${preloadTags('wall.js')}\n</head>`);
  await writeFile(path.join(outDir, 'wall.html'), wallHtml);
  const metadata = (await readFile(path.join(sourceDir, 'bilibili-metadata.html'), 'utf8'))
    .replace('src="/bilibili-metadata.js"', `src="${assetURL(entry('bilibili-metadata.js'))}"`);
  await writeFile(path.join(outDir, 'bilibili-metadata.html'), metadata);
  return { metafile: result.metafile, preloads, wallPreloads: preloadsFor('wall.js').map(assetURL) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const result = await buildBoard();
  console.log(`Board assets built; ${result.preloads.length} modules preloaded for the home page.`);
}
