import { existsSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

const LOCAL_DSH_VALIDATOR =
  '/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh/node_modules/@deepseek-ai/dsh-plugin-market-index/lib/index.js'

describe('package manifests & market index', () => {
  it('ships @kyf-eng/dsh-cacheline as a self-contained single package with complete DSH metadata', () => {
    const readJson = (relPath: string) => JSON.parse(readFileSync(new URL(relPath, import.meta.url), 'utf8'))
    const readText = (relPath: string) => readFileSync(new URL(relPath, import.meta.url), 'utf8')
    const core = readJson('../package.json')
    const plugin = readJson('../../dsh-plugin/package.json')
    const patch = readText('../../dsh-plugin/cordis.patch.yml')

    expect(core.private).toBe(true)
    expect(plugin.name).toBe('@kyf-eng/dsh-cacheline')
    expect(plugin.version).toBe('0.2.0')
    expect(plugin.publishConfig).toEqual({ access: 'public' })
    expect(plugin.scripts.prepack).toBe('pnpm run build')
    expect(plugin.icon).toBe('./icon.svg')
    expect(plugin.exports['./locale/*.json']).toBe('./locale/*.json')
    expect(plugin.files).toEqual([
      'cordis.patch.yml',
      'icon.svg',
      'locale/*.json',
      'lib',
      'README.md',
      'README.zh-CN.md',
      'CHANGELOG.md',
      'LICENSE',
    ])
    expect(plugin.dependencies).toBeUndefined()
    expect(plugin.devDependencies['@dsh-cacheline/core']).toBe('workspace:*')
    expect(plugin.peerDependencies['@deepseek-ai/dsh-llm']).toBeTruthy()
    expect(plugin.peerDependenciesMeta?.['@deepseek-ai/dsh-llm']?.optional).not.toBe(true)
    expect(patch).toContain("name: '@kyf-eng/dsh-cacheline'")

    for (const asset of ['icon.svg', 'locale/en.json', 'locale/zh.json', 'CHANGELOG.md']) {
      expect(existsSync(new URL(`../../dsh-plugin/${asset}`, import.meta.url)), `missing ${asset}`).toBe(true)
    }
  })

  it('generates a Format-1 compliant DSH plugin market index', async () => {
    const modUrl = new URL('../../../scripts/build-market.mjs', import.meta.url).href
    const { buildMarketIndex } = await import(modUrl) as {
      buildMarketIndex: (opts: { offline?: boolean; fallbackTimestamp?: number }) => Promise<Record<string, unknown>>
    }
    const index = await buildMarketIndex({ offline: true, fallbackTimestamp: 1796264000 })

    expect(index.format).toBe(1)
    const plugins = index.plugins as Array<Record<string, unknown>>
    expect(plugins).toHaveLength(1)
    expect(plugins[0]!.name).toBe('@kyf-eng/dsh-cacheline')
    expect(String(plugins[0]!.icon)).toMatch(/^data:image\/svg\+xml;base64,/)

    if (existsSync(LOCAL_DSH_VALIDATOR)) {
      const { parseMarketIndex } = await import(pathToFileURL(LOCAL_DSH_VALIDATOR).href) as {
        parseMarketIndex: (value: unknown, url: string) => { plugins: Array<{ name: string; versions: Array<{ version: string }> }> }
      }
      const parsed = parseMarketIndex(index, 'https://kyf-eng.github.io/dsh-cacheline/index.json')
      expect(parsed.plugins[0]!.name).toBe('@kyf-eng/dsh-cacheline')
      expect(parsed.plugins[0]!.versions[0]!.version).toBe('0.2.0')
    }
  })
})
