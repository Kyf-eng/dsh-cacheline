import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import { scopeCssModule, scopeHash } from './css-scope.mjs';
import { SEED } from './seed-modules.mjs';

export const PLUGIN_ID = '@kyf-eng/dsh-cacheline';
export const CSS_VAR = '__dshclCss';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_OUT_FILE = path.join(pkgRoot, 'lib', 'client.js');

/**
 * Deterministic CSS Modules: scopes classes/keyframes to `dshcl_<hash>_*` (hash of the
 * package-relative path) and collects the minified CSS instead of letting esbuild emit
 * global 1–2 letter class names.
 */
function cssModulesPlugin(collected) {
  return {
    name: 'dshcl-css-modules',
    setup(build) {
      build.onLoad({ filter: /\.module\.css$/ }, async (args) => {
        const id = path.relative(pkgRoot, args.path).split(path.sep).join('/');
        const source = await readFile(args.path, 'utf8');
        const scope = scopeHash(id);
        const { css, classes } = scopeCssModule(source, scope);
        const minified = await esbuild.transform(css, {
          loader: 'css',
          minifyWhitespace: true,
          minifySyntax: true,
          charset: 'utf8',
          sourcefile: id,
        });
        collected.set(id, minified.code.trim());
        // `{ local: 'dshcl_<hash>_local' }`, generated from the explicit class list so each local name
        // is emitted once instead of twice.
        const prefix = `dshcl_${scope}_`;
        const locals = Object.keys(classes);
        for (const local of locals) {
          if (classes[local] !== prefix + local) throw new Error(`[build-client] unexpected scoped name for .${local} in ${id}`);
        }
        return {
          contents: `const p=${JSON.stringify(prefix)};export default Object.freeze(Object.fromEntries(${JSON.stringify(locals)}.map((k)=>[k,p+k])));`,
          loader: 'js',
        };
      });
    },
  };
}

const TO_STRING_TAG =
  `;(function(m){if(m&&(typeof m==="object"||typeof m==="function")` +
  `&&!Object.prototype.hasOwnProperty.call(m,Symbol.toStringTag))` +
  `Object.defineProperty(m,Symbol.toStringTag,{value:"Module"});})(module.exports);\n`;

/** Builds the classic-script client bundle. `write: false` returns it without touching disk. */
export async function buildClient({ outFile = DEFAULT_OUT_FILE, write = true } = {}) {
  const collectedCss = new Map();
  const seed = new Set(SEED);
  const result = await esbuild.build({
    absWorkingDir: pkgRoot,
    entryPoints: ['src/client/index.ts'],
    outfile: outFile,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    bundle: true,
    minify: true,
    keepNames: true,
    charset: 'utf8',
    legalComments: 'none',
    external: [...SEED],
    metafile: true,
    plugins: [cssModulesPlugin(collectedCss)],
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'warning',
  });

  // Verify the import graph: externals must be seed modules, and nothing may reach for node:*.
  const problems = [];
  for (const [file, input] of Object.entries(result.metafile.inputs)) {
    for (const imp of input.imports) {
      if (imp.path.startsWith('node:')) problems.push(`${file} imports ${imp.path}`);
    }
  }
  for (const [file, output] of Object.entries(result.metafile.outputs)) {
    for (const imp of output.imports) {
      if (imp.path.startsWith('node:')) problems.push(`${file} imports ${imp.path}`);
      else if (imp.external && !seed.has(imp.path)) problems.push(`${file} has non-seed external ${imp.path}`);
    }
  }
  if (problems.length > 0) throw new Error(`[build-client] invalid imports:\n  ${problems.join('\n  ')}`);

  const jsOut = result.outputFiles.find((file) => file.path.endsWith('.js'));
  if (!jsOut) throw new Error('[build-client] esbuild produced no JS output');

  // Sorted by module path so the stylesheet is byte-identical across builds.
  const css = [...collectedCss.keys()].sort().map((id) => collectedCss.get(id)).join('');
  // The CSS literal is hoisted into ONE factory-local variable; `src/client/styles.ts` reads it.
  const code =
    `window.__ModuleLoader__.load({id:${JSON.stringify(PLUGIN_ID)},factory:function(require){\n` +
    `var ${CSS_VAR}=${JSON.stringify(css)};\n` +
    `var module={exports:{}},exports=module.exports;\n` +
    `${jsOut.text.trimEnd()}\n` +
    TO_STRING_TAG +
    `return module.exports;\n` +
    `}});\n`;

  if (write) {
    await mkdir(path.dirname(outFile), { recursive: true });
    await writeFile(outFile, code);
  }
  return { code, css, outFile, bytes: Buffer.byteLength(code, 'utf8') };
}

function parseOutFile(argv) {
  const index = argv.indexOf('--outfile');
  return index >= 0 && argv[index + 1] ? path.resolve(argv[index + 1]) : DEFAULT_OUT_FILE;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { outFile, bytes, css } = await buildClient({ outFile: parseOutFile(process.argv.slice(2)) });
    console.log(`[build-client] wrote ${path.relative(process.cwd(), outFile)} (${bytes} bytes, ${css.length} bytes css inlined once)`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
