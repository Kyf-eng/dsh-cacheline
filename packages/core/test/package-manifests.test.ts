import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('package manifests', () => {
  it('builds each package before packing and declares its deliverable files', () => {
    const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))
    const core = read('../package.json')
    const plugin = read('../../dsh-plugin/package.json')
    expect(core.scripts.prepack).toBe('pnpm run build')
    expect(plugin.scripts.prepack).toBe('pnpm run build')
    expect(core.files).toEqual(['lib', 'README.md', 'LICENSE'])
    expect(plugin.files).toEqual(['cordis.patch.yml', 'lib', 'README.md', 'README.zh-CN.md', 'LICENSE'])
    expect(plugin.peerDependencies['@deepseek-ai/dsh-llm']).toBeTruthy()
    expect(plugin.peerDependenciesMeta?.['@deepseek-ai/dsh-llm']?.optional).not.toBe(true)
    expect(plugin.dependencies['@deepseek-ai/dsh-llm']).toBeUndefined()
  })
})
