import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const coreRoot = path.resolve(pkgRoot, '..', 'core')
const libRoot = path.join(pkgRoot, 'lib')

function resolveTscBin() {
  const candidates = [
    path.join(pkgRoot, 'node_modules', 'typescript', 'bin', 'tsc'),
    path.resolve(pkgRoot, '..', '..', 'node_modules', 'typescript', 'bin', 'tsc'),
  ]
  const found = candidates.find((candidate) => existsSync(candidate))
  if (!found) throw new Error('[build-host] TypeScript compiler (tsc) not found in node_modules')
  return found
}

async function listFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...await listFiles(full))
    else if (entry.isFile()) files.push(full)
  }
  return files
}

export async function buildHost() {
  const tsc = resolveTscBin()

  // Ensure @dsh-cacheline/core is freshly compiled before vendoring into lib/core.
  execFileSync(process.execPath, [tsc, '-p', path.join(coreRoot, 'tsconfig.json')], {
    cwd: coreRoot,
    stdio: 'inherit',
  })

  await Promise.all([
    rm(path.join(libRoot, 'core'), { recursive: true, force: true }),
    rm(path.join(libRoot, 'host'), { recursive: true, force: true }),
    rm(path.join(libRoot, 'shared'), { recursive: true, force: true }),
  ])

  execFileSync(process.execPath, [tsc, '-p', path.join(pkgRoot, 'tsconfig.json')], {
    cwd: pkgRoot,
    stdio: 'inherit',
  })

  const coreLib = path.join(coreRoot, 'lib')
  const targetCore = path.join(libRoot, 'core')
  await mkdir(targetCore, { recursive: true })
  await cp(coreLib, targetCore, {
    recursive: true,
    filter: (src) => !src.endsWith('.map'),
  })

  // Also re-export core public API from host root so TypeScript/Node consumers of `@kyf-eng/dsh-cacheline`
  // never need a separate `@dsh-cacheline/core` package installed.
  const hostFiles = [
    ...await listFiles(path.join(libRoot, 'host')),
    ...await listFiles(path.join(libRoot, 'shared')),
  ]
  const coreEntry = path.join(targetCore, 'index.js')

  for (const file of hostFiles) {
    if (!file.endsWith('.js') && !file.endsWith('.d.ts')) continue
    const original = await readFile(file, 'utf8')
    let rel = path.relative(path.dirname(file), coreEntry).split(path.sep).join('/')
    if (!rel.startsWith('.')) rel = `./${rel}`
    const rewritten = original.replace(/(['"])@dsh-cacheline\/core\1/g, (_match, quote) => `${quote}${rel}${quote}`)
    if (rewritten !== original) await writeFile(file, rewritten)
  }

  for (const ext of ['.js', '.d.ts']) {
    const indexPath = path.join(libRoot, 'host', `index${ext}`)
    const current = await readFile(indexPath, 'utf8')
    const reExport = "export * from '../core/index.js';\n"
    if (!current.includes(reExport.trim())) {
      await writeFile(indexPath, `${reExport}${current}`)
    }
  }

  // Verify zero @dsh-cacheline/core specifiers remain in emitted host/shared/core files.
  const allEmitted = [
    ...await listFiles(path.join(libRoot, 'core')),
    ...await listFiles(path.join(libRoot, 'host')),
    ...await listFiles(path.join(libRoot, 'shared')),
  ]
  const leaks = []
  for (const file of allEmitted) {
    if (!file.endsWith('.js') && !file.endsWith('.d.ts')) continue
    const text = await readFile(file, 'utf8')
    if (/(?:from\s*|import\s*\(\s*)['"]@dsh-cacheline\/core['"]/.test(text)) {
      leaks.push(path.relative(pkgRoot, file))
    }
  }
  if (leaks.length > 0) {
    throw new Error(`[build-host] leaked external @dsh-cacheline/core imports in:\n  ${leaks.join('\n  ')}`)
  }

  return { files: allEmitted.length }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { files } = await buildHost()
    console.log(`[build-host] wrote self-contained lib/{core,shared,host} (${files} files)`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  }
}
