import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pluginDir = path.join(repoRoot, 'packages', 'dsh-plugin')
const MAX_INLINE_ICON_BYTES = 32 * 1024

function readGitCommitEpochSeconds() {
  try {
    const raw = execFileSync('git', ['log', '-1', '--format=%ct'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const parsed = Number.parseInt(raw, 10)
    if (Number.isInteger(parsed) && parsed > 0) return parsed
  } catch {
    // Fall back to current wall clock when outside a git checkout.
  }
  return Math.floor(Date.now() / 1000)
}

async function fetchPublishedNpmVersions(packageName) {
  const encoded = encodeURIComponent(packageName)
  const response = await fetch(`https://registry.npmjs.org/${encoded}`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  })
  if (response.status === 404) return []
  if (!response.ok) throw new Error(`npm registry returned HTTP ${response.status} for ${packageName}`)
  const packument = await response.json()
  const times = packument.time ?? {}
  const entries = Object.entries(packument.versions ?? {})
  const results = []
  for (const [version, manifest] of entries) {
    if (!manifest || typeof manifest !== 'object') continue
    if (manifest.deprecated || manifest.private === true) continue
    if (!manifest.dsh?.bundle) continue
    const iso = times[version]
    const publishTimestamp = typeof iso === 'string' ? Math.floor(Date.parse(iso) / 1000) : Number.NaN
    if (!Number.isInteger(publishTimestamp) || publishTimestamp < 0) continue
    const dshRange = typeof manifest.engines?.dsh === 'string' ? manifest.engines.dsh : undefined
    results.push({
      version,
      publishTimestamp,
      source: { type: 'npm' },
      ...(dshRange ? { engines: { dsh: dshRange } } : {}),
    })
  }
  return results.sort((a, b) => b.publishTimestamp - a.publishTimestamp)
}

export async function buildMarketIndex({ offline = false, fallbackTimestamp } = {}) {
  const manifest = JSON.parse(await readFile(path.join(pluginDir, 'package.json'), 'utf8'))
  const enLocale = JSON.parse(await readFile(path.join(pluginDir, 'locale', 'en.json'), 'utf8'))
  const zhLocale = JSON.parse(await readFile(path.join(pluginDir, 'locale', 'zh.json'), 'utf8'))
  const svgBytes = await readFile(path.join(pluginDir, 'icon.svg'))

  if (svgBytes.byteLength === 0 || svgBytes.byteLength > MAX_INLINE_ICON_BYTES) {
    throw new Error(`[build-market] icon.svg (${svgBytes.byteLength} B) must be between 1 B and ${MAX_INLINE_ICON_BYTES} B`)
  }
  const iconDataUrl = `data:image/svg+xml;base64,${svgBytes.toString('base64')}`

  let versions = []
  if (!offline) {
    try {
      versions = await fetchPublishedNpmVersions(manifest.name)
    } catch (error) {
      console.warn(`[build-market] npm registry lookup failed (${error instanceof Error ? error.message : error}); including current manifest version.`)
    }
  }

  const hasCurrent = versions.some((entry) => entry.version === manifest.version)
  if (!hasCurrent) {
    const publishTimestamp = fallbackTimestamp ?? readGitCommitEpochSeconds()
    const dshRange = typeof manifest.engines?.dsh === 'string' ? manifest.engines.dsh : undefined
    versions.unshift({
      version: manifest.version,
      publishTimestamp,
      source: { type: 'npm' },
      ...(dshRange ? { engines: { dsh: dshRange } } : {}),
    })
  }

  const repoUrl = String(manifest.repository?.url ?? '')
    .replace(/^git\+/u, '')
    .replace(/\.git$/u, '')

  return {
    format: 1,
    title: {
      en: 'Kyf-eng DSH Plugins — Cacheline',
      zh: 'Kyf-eng DSH 插件源（Cacheline）',
    },
    description: {
      en: 'Official DSH plugin market index for @kyf-eng/dsh-cacheline.',
      zh: '@kyf-eng/dsh-cacheline 官方 DSH 插件市场索引源。',
    },
    metadata: {
      categories: {
        performance: {
          title: { en: 'Performance & Cost', zh: '性能与省钱' },
        },
      },
      labels: {
        'prompt-cache': {
          title: { en: 'Prompt Cache', zh: '提示词缓存' },
        },
        keepalive: {
          title: { en: 'Keepalive', zh: '静默保活' },
        },
        diagnostics: {
          title: { en: 'Diagnostics', zh: '透视诊断' },
        },
      },
      sortKeys: {},
    },
    plugins: [
      {
        name: manifest.name,
        title: {
          en: enLocale.meta.title,
          zh: zhLocale.meta.title,
        },
        description: {
          en: enLocale.meta.description,
          zh: zhLocale.meta.description,
        },
        icon: iconDataUrl,
        author: typeof manifest.author === 'string' ? manifest.author : manifest.author?.name ?? 'Kyf-eng',
        homepage: manifest.homepage,
        repository: {
          url: repoUrl,
          ...(manifest.repository?.directory ? { directory: manifest.repository.directory } : {}),
        },
        metadata: {
          category: 'performance',
          keywords: Array.isArray(manifest.keywords) ? manifest.keywords : [],
          labels: ['prompt-cache', 'keepalive', 'diagnostics'],
          sortKeys: {},
        },
        versions,
      },
    ],
  }
}

function renderLandingHtml(indexUrl) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>@kyf-eng/dsh-cacheline · DSH 插件市场索引源</title>
  <style>
    :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    body { max-width: 680px; margin: 48px auto; padding: 0 20px; line-height: 1.65; }
    code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    pre { padding: 12px 14px; border-radius: 8px; background: rgba(127,127,127,0.12); overflow-x: auto; }
  </style>
</head>
<body>
  <h1>@kyf-eng/dsh-cacheline 插件源</h1>
  <p>面向 DeepSeek Harness（<code>&gt;=0.2.2-rc.5 &lt;0.3.0</code>）的提示词保缓存编译器、前缀透视抓内鬼面板与防反亏静默保活引擎。</p>
  <h2>在 DSH「发现」中添加索引源</h2>
  <ol>
    <li>打开 DSH <strong>插件 → 实验性插件</strong>，启用 <strong>自定义插件索引</strong>。</li>
    <li>进入 <strong>发现 → 添加索引源</strong>，粘贴下方地址：</li>
  </ol>
  <pre>${indexUrl}</pre>
  <h2>或使用命令行直接安装</h2>
  <pre>dsh plugin --profile desktop add @kyf-eng/dsh-cacheline</pre>
  <p><a href="./index.json">查看 index.json</a> · <a href="https://github.com/Kyf-eng/dsh-cacheline">GitHub 仓库</a> · <a href="https://www.npmjs.com/package/@kyf-eng/dsh-cacheline">npm 包主页</a></p>
</body>
</html>
`
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  const offline = args.includes('--offline')
  const outIdx = args.indexOf('--output')
  const outDir = path.resolve(repoRoot, outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : 'market-dist')
  const indexUrl = process.env.MARKET_INDEX_URL ?? 'https://kyf-eng.github.io/dsh-cacheline/index.json'

  const index = await buildMarketIndex({ offline })
  await mkdir(outDir, { recursive: true })
  await writeFile(path.join(outDir, 'index.json'), `${JSON.stringify(index, null, 2)}\n`)
  await writeFile(path.join(outDir, 'index.html'), renderLandingHtml(indexUrl))
  await writeFile(path.join(outDir, '.nojekyll'), '')
  console.log(`[build-market] wrote ${path.relative(repoRoot, path.join(outDir, 'index.json'))} (${index.plugins[0].versions.length} version(s))`)
}
