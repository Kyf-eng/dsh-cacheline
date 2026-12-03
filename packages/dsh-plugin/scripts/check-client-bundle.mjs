import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  SCOPED_CLASS_RE,
  mapSelectorClasses,
  splitDeclaration,
  splitSelectorList,
  walkCss,
} from './css-scope.mjs';
import { SEED } from './seed-modules.mjs';

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_BUNDLE = path.join(pkgRoot, 'lib', 'client.js');

// UTF-8 bytes on disk (Chinese copy is 3 bytes per character). Covers keepNames, the
// `dshcl_<hash>_` class prefixes and the core approval helpers with ~4% headroom.
export const BUNDLE_BUDGET_BYTES = 160_000;
const WRAPPER_START = 'window.__ModuleLoader__.load({id:"@kyf-eng/dsh-cacheline",factory:function(require){\n';
const CSS_DECL_RE = /var __dshclCss=("(?:[^"\\\n]|\\.)*");\n/;
const ANIMATION_KEYWORDS = new Set([
  'none', 'infinite', 'linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end',
  'normal', 'reverse', 'alternate', 'alternate-reverse', 'forwards', 'backwards', 'both', 'running',
  'paused', 'initial', 'inherit', 'unset', 'revert', 'steps', 'cubic-bezier', 'jump-start', 'jump-end',
  'jump-none', 'jump-both', 'start', 'end',
]);

/** Strips strings and attribute brackets so element-name checks only see real selector syntax. */
function selectorSkeleton(selector) {
  return selector.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""').replace(/\[[^\]]*\]/g, '[]');
}

/** Every rule the stylesheet contributes must be scoped to our own `dshcl_` classes. */
export function checkCss(css) {
  const failures = [];
  const classes = new Set();
  const keyframes = [];
  walkCss(css, {
    selector(prelude) {
      for (const selector of splitSelectorList(prelude)) {
        const own = [];
        mapSelectorClasses(selector, (name) => {
          own.push(name);
          classes.add(name);
          return name;
        });
        const unscoped = own.filter((name) => !SCOPED_CLASS_RE.test(name));
        if (unscoped.length > 0) failures.push(`unscoped class selector(s) ${unscoped.map((n) => `.${n}`).join(', ')} in "${selector}"`);
        if (own.length === 0) failures.push(`selector "${selector}" does not target a dshcl_ class`);
        const skeleton = selectorSkeleton(selector);
        if (/:root\b/.test(skeleton)) failures.push(`global :root selector "${selector}"`);
        if (/(^|[\s>+~(])(html|body)(?![\w-]|\[)/i.test(skeleton)) failures.push(`bare global html/body selector "${selector}"`);
      }
      return prelude;
    },
    atRule(prelude) {
      const match = /@(?:-webkit-)?keyframes\s+([^\s{]+)/i.exec(prelude);
      if (match) {
        keyframes.push(match[1]);
        if (!match[1].startsWith('dshcl_')) failures.push(`unscoped @keyframes ${match[1]}`);
      }
      return prelude;
    },
    declaration(text) {
      const decl = splitDeclaration(text);
      if (decl && (decl.property === 'animation' || decl.property === 'animation-name')) {
        // Tokens are whitespace/comma separated; numbers and durations (`1.2s`, `.3ms`) are not names.
        const names = decl.value.replace(/\([^)]*\)/g, ' ').split(/[\s,]+/)
          .filter((word) => /^-?[_a-zA-Z][\w-]*$/.test(word) && !ANIMATION_KEYWORDS.has(word.toLowerCase()));
        for (const name of names) {
          if (!name.startsWith('dshcl_')) failures.push(`animation references unscoped keyframes "${name}"`);
        }
      }
      return text;
    },
  });
  const hex = css.match(/#[0-9a-fA-F]{3,8}\b/g);
  if (hex) failures.push(`raw hex colors found: ${[...new Set(hex)].join(', ')}`);
  return { failures, classes: [...classes], keyframes };
}

/** Pure check of a built bundle's source; the CLI below runs it against `lib/client.js`. */
export function checkClientBundle(code) {
  const failures = [];
  const bytes = Buffer.byteLength(code, 'utf8');
  const seed = new Set(SEED);

  if (!code.startsWith(WRAPPER_START)) failures.push('missing classic __ModuleLoader__ wrapper start');
  if (!code.trimEnd().endsWith('}});')) failures.push('missing classic __ModuleLoader__ wrapper end');
  try {
    // Parse only: the wrapper body is never executed here.
    new Function(code);
  } catch (error) {
    failures.push(`bundle does not parse as a classic script: ${error instanceof Error ? error.message : error}`);
  }

  if (/(^|[;\n])\s*import\s*(?:[\w$*{][^;\n]*\bfrom\s*)?["']/m.test(code)) failures.push('top-level ESM import found');
  if (/(^|[;\n])\s*export\s*(?:\{|\*|default\b|const\b|let\b|var\b|function\b|class\b|async\b)/m.test(code)) {
    failures.push('top-level ESM export found');
  }

  const nodeSpecs = [...code.matchAll(/["'](node:[\w/.-]+)["']/g)].map((m) => m[1]);
  if (nodeSpecs.length > 0) failures.push(`node: specifiers found: ${[...new Set(nodeSpecs)].join(', ')}`);
  if (/\bprocess\.env\b/.test(code)) failures.push('process.env leaked into bundle');

  const requireIds = new Set();
  for (const match of code.matchAll(/(?<![\w$.])require\s*\(/g)) {
    const rest = code.slice(match.index + match[0].length);
    const literal = /^\s*(["'])([^"'\\\n]+)\1\s*\)/.exec(rest);
    if (!literal) {
      failures.push(`non-literal require( call near: ${code.slice(match.index, match.index + 40)}`);
      continue;
    }
    requireIds.add(literal[2]);
    if (literal[2].startsWith('node:')) failures.push(`require("${literal[2]}") reaches for node:*`);
    else if (!seed.has(literal[2])) failures.push(`require("${literal[2]}") is not a DSH 0.2.2-rc.5 seed module`);
  }

  // The stylesheet is hoisted into one factory-local variable and never duplicated.
  let css = '';
  const declarations = code.match(/var __dshclCss=/g) ?? [];
  const cssMatch = CSS_DECL_RE.exec(code);
  if (declarations.length !== 1 || !cssMatch) {
    failures.push(`expected exactly one "var __dshclCss=" literal, found ${declarations.length}`);
  } else {
    css = JSON.parse(cssMatch[1]);
    if (!css) failures.push('inlined CSS is empty');
    const occurrences = code.split(cssMatch[1]).length - 1;
    if (occurrences !== 1) failures.push(`CSS literal appears ${occurrences} times (expected once)`);
    const probe = css.slice(0, 48);
    if (probe && code.split(probe).length - 1 !== 1) failures.push('CSS text is duplicated elsewhere in the bundle');
  }
  const cssReport = css ? checkCss(css) : { failures: [], classes: [], keyframes: [] };
  failures.push(...cssReport.failures);

  for (const marker of ['@kyf-eng/dsh-cacheline/client.css', 'pluginCss', 'dataset']) {
    if (!code.includes(marker)) failures.push(`style ownership marker "${marker}" missing (data-plugin/data-plugin-css)`);
  }
  if (!code.includes('缓存')) failures.push('zh locale is not emitted as raw UTF-8 (charset: utf8)');
  if (bytes > BUNDLE_BUDGET_BYTES) failures.push(`bundle is ${bytes} bytes, over the ${BUNDLE_BUDGET_BYTES} byte budget`);

  return {
    failures,
    bytes,
    cssBytes: Buffer.byteLength(css, 'utf8'),
    requires: [...requireIds].sort(),
    classes: cssReport.classes,
    keyframes: cssReport.keyframes,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const bundlePath = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_BUNDLE;
  const report = checkClientBundle(await readFile(bundlePath, 'utf8'));
  const name = path.relative(process.cwd(), bundlePath);
  if (report.failures.length > 0) {
    console.error(`[check-client-bundle] ${name} failed:\n  ${report.failures.join('\n  ')}`);
    process.exit(1);
  }
  console.log(
    `[check-client-bundle] ok ${name}: ${report.bytes}/${BUNDLE_BUDGET_BYTES} bytes, css ${report.cssBytes} bytes once, ` +
    `${report.classes.length} scoped classes, keyframes [${report.keyframes.join(', ')}], requires: ${report.requires.join(', ')}`,
  );
}
