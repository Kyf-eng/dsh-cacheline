// Zero-dependency CSS Modules scoping for the DSH client bundle. Every local class `.foo` becomes
// `.dshcl_<6hex>_foo` and every local `@keyframes name` (and its `animation` references) becomes
// `dshcl_<6hex>_name`, where the hash is derived from the module's package-relative path. The same
// walker powers the bundle checker, so build and verification agree on what a selector is.
import { createHash } from 'node:crypto';

export const SCOPE_PREFIX = 'dshcl_';
export const SCOPED_CLASS_RE = /^dshcl_[0-9a-f]{6}_/;

const IDENT_START = /[_a-zA-Z]/;
const IDENT_CHAR = /[\w-]/;

/** First 6 hex chars of sha256(id): stable across machines for the same package-relative path. */
export function scopeHash(id) {
  return createHash('sha256').update(id).digest('hex').slice(0, 6);
}

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function skipString(text, index) {
  const quote = text[index];
  let i = index + 1;
  while (i < text.length && text[i] !== quote) i += text[i] === '\\' ? 2 : 1;
  return i + 1;
}

function readIdent(text, index) {
  let end = index;
  if (text[end] === '-') end++;
  if (!IDENT_START.test(text[end] ?? '')) return null;
  while (end < text.length && IDENT_CHAR.test(text[end])) end++;
  return text.slice(index, end);
}

/**
 * Rewrites (or just visits) every `.class` token of a selector, skipping strings and attribute
 * brackets so `[data-x='a.b']` and `0.5` are never mistaken for classes.
 */
export function mapSelectorClasses(selector, map) {
  let out = '';
  let bracket = 0;
  let i = 0;
  while (i < selector.length) {
    const ch = selector[i];
    if (ch === '"' || ch === "'") {
      const end = skipString(selector, i);
      out += selector.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '[') bracket++;
    else if (ch === ']') bracket = Math.max(0, bracket - 1);
    else if (ch === '.' && bracket === 0) {
      const ident = readIdent(selector, i + 1);
      if (ident !== null) {
        out += `.${map(ident)}`;
        i += 1 + ident.length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

/** Splits a selector list on top-level commas (not inside parentheses, brackets or strings). */
export function splitSelectorList(selector) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === '"' || ch === "'") {
      i = skipString(selector, i) - 1;
    } else if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(selector.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(selector.slice(start).trim());
  return parts.filter(Boolean);
}

const KEYFRAMES_RE = /^@(?:-webkit-)?keyframes\s+/i;

/**
 * Walks a flat (non-nested) stylesheet. `selector(prelude)` sees style-rule preludes, `atRule(prelude)`
 * sees block at-rule preludes (`@media`, `@keyframes name`), `declaration(text)` sees each declaration
 * inside style rules and keyframe steps. Each visitor returns the replacement text.
 */
export function walkCss(source, visitors = {}) {
  const { selector = (s) => s, atRule = (s) => s, declaration = (s) => s } = visitors;
  const css = stripComments(source);
  const stack = [];
  let out = '';
  let start = 0;
  let paren = 0;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      i = skipString(css, i) - 1;
      continue;
    }
    if (ch === '(') paren++;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    if (paren > 0 || (ch !== '{' && ch !== '}' && ch !== ';')) continue;

    const chunk = css.slice(start, i);
    const context = stack.at(-1) ?? 'top';
    if (ch === '{') {
      const trimmed = chunk.trim();
      if (trimmed.startsWith('@')) {
        out += atRule(chunk);
        stack.push(KEYFRAMES_RE.test(trimmed) ? 'keyframes' : 'group');
      } else if (context === 'keyframes') {
        out += chunk;
        stack.push('declarations');
      } else {
        out += selector(chunk);
        stack.push('declarations');
      }
      out += '{';
    } else {
      out += context === 'declarations' && chunk.trim() ? declaration(chunk) : chunk;
      out += ch;
      if (ch === '}') stack.pop();
    }
    start = i + 1;
  }
  return out + css.slice(start);
}

const ANIMATION_PROPS = new Set(['animation', 'animation-name']);

/** Property name and value of a declaration, or null for anything else. */
export function splitDeclaration(text) {
  const colon = text.indexOf(':');
  if (colon < 0) return null;
  return { property: text.slice(0, colon).trim().toLowerCase(), value: text.slice(colon + 1) };
}

/**
 * Scopes one CSS module. Returns the rewritten CSS and the `{ local: scoped }` class map the JS side
 * imports; keyframe names are scoped but not exported.
 */
export function scopeCssModule(source, scope) {
  const prefix = `${SCOPE_PREFIX}${scope}_`;
  const classes = new Map();
  const keyframes = new Map();
  for (const match of stripComments(source).matchAll(/@(?:-webkit-)?keyframes\s+(-?[_a-zA-Z][\w-]*)/gi)) {
    keyframes.set(match[1], `${prefix}${match[1]}`);
  }
  const scopeClass = (local) => {
    let scoped = classes.get(local);
    if (scoped === undefined) {
      scoped = `${prefix}${local}`;
      classes.set(local, scoped);
    }
    return scoped;
  };
  const css = walkCss(source, {
    selector: (prelude) => mapSelectorClasses(prelude, scopeClass),
    atRule: (prelude) => prelude.replace(/(@(?:-webkit-)?keyframes\s+)(-?[_a-zA-Z][\w-]*)/i,
      (whole, head, name) => `${head}${keyframes.get(name) ?? name}`),
    declaration: (text) => {
      const decl = splitDeclaration(text);
      if (decl === null || !ANIMATION_PROPS.has(decl.property)) return text;
      const colon = text.indexOf(':');
      return text.slice(0, colon + 1) + decl.value.replace(/(^|[\s,])(-?[_a-zA-Z][\w-]*)(?=$|[\s,])/g,
        (whole, lead, word) => `${lead}${keyframes.get(word) ?? word}`);
    },
  });
  return { css, classes: Object.fromEntries(classes) };
}
