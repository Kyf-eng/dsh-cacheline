// Classic-runtime JSX factory for the client components. Each component file opts in with the
// `@jsxRuntime classic` / `@jsx h` / `@jsxFrag Fragment` pragmas, so in the bundled CommonJS output an
// element is a direct `h(type, props, ...children)` call instead of `(0, runtime.jsx)(type, { ...props,
// children })`. Same React 18 elements, about 6 KB less bundle; `scripts/build-client.mjs` is unchanged.
import { createElement, Fragment } from 'react'

export const h = createElement
export { Fragment }
