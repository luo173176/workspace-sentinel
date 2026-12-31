import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { access, readFile, stat } from 'node:fs/promises'

import { loadWorkspaceSentinelSkill } from '../src/adapters/dsh.js'

async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

test('package manifest is a DSH-only bundle with display resources', async () => {
  const pkg = await readJson('package.json')
  assert.equal(pkg.name, 'dsh-workspace-sentinel')
  assert.equal(pkg.version, '0.3.0')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, './index.js')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  // No DSH version gate: the plugin loads on any DSH version.
  assert.equal(pkg.engines?.dsh, undefined)
  assert.deepEqual(
    Object.keys(pkg.peerDependencies ?? {}).filter((name) =>
      name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')),
    [])
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.equal(pkg.exports['./package.json'], './package.json')
  for (const item of ['index.js', 'cordis.patch.yml', 'src/', 'skills/', 'locale/*.json', 'icon.svg', 'README.md', 'VALIDATION.md', 'LICENSE']) {
    assert.ok(pkg.files.includes(item), item)
  }
  for (const removed of ['hooks/', '.claude-plugin/', '.codex-plugin/', 'examples/']) {
    assert.equal(pkg.files.includes(removed), false)
  }
})

test('cordis patch inserts the workspace-sentinel row for this package', async () => {
  const patch = await readFile('cordis.patch.yml', 'utf8')
  assert.match(patch, /- insert:/)
  assert.match(patch, /id: workspace-sentinel/)
  assert.match(patch, /name: dsh-workspace-sentinel/)
})

test('locale resources and icon satisfy the DSH display contract', async () => {
  for (const file of ['locale/en.json', 'locale/zh.json']) {
    const json = await readJson(file)
    assert.equal(typeof json.meta?.title, 'string')
    assert.ok(json.meta.title.length > 0)
    assert.equal(typeof json.meta?.description, 'string')
    assert.ok(json.meta.description.length > 20)
    assert.equal(json.meta.detail, undefined)
  }
  const icon = await readFile('icon.svg', 'utf8')
  assert.match(icon, /viewBox="0 0 36 36"/)
  assert.doesNotMatch(icon, /<script|<foreignObject|<text|<style/i)
  const info = await stat('icon.svg')
  assert.ok(info.size <= 256 * 1024)
})

test('the bundled Skill parses and is loadable as a DSH runtime skill', () => {
  const skill = loadWorkspaceSentinelSkill()
  assert.equal(skill.name, 'workspace-sentinel')
  assert.ok(skill.description.length > 0)
  assert.equal(skill.resourceBase.kind, 'directory')
  assert.equal(skill.resourceBase.path, path.resolve('.'))
  assert.match(skill.content, /DSH/)
  assert.doesNotMatch(skill.content, /Claude Code|Codex/)
})

test('Claude and Codex host artifacts are removed from the repository', async () => {
  for (const file of [
    '.claude-plugin',
    '.codex-plugin',
    'hooks',
    'examples',
    'src/adapters/claude.js',
    'src/adapters/codex.js',
    'src/adapters/hook-common.js',
  ]) {
    await assert.rejects(access(file), (error) => error.code === 'ENOENT', `${file} should not exist`)
  }
})
