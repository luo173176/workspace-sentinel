import test from 'node:test'
import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'

test('package manifest declares a DSH bundle and executable entry', async () => {
  const pkg = JSON.parse(await readFile('package.json', 'utf8'))
  assert.equal(pkg.main, './index.js')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.ok(pkg.files.includes('index.js'))
  assert.ok(pkg.files.includes('cordis.patch.yml'))
  assert.equal(pkg.engines?.node, '^22.19.0 || >=24.0.0')
  assert.equal(pkg.engines?.dsh, '^0.2.2-rc.5 || ^0.3.0-rc.3')
  assert.equal(pkg.peerDependencies?.['@deepseek-ai/dsh'], pkg.engines.dsh)
  })

test('bundle patch references the package plugin row', async () => {
  const patch = await readFile('cordis.patch.yml', 'utf8')
  assert.match(patch, /^-\s*insert:/m)
  assert.match(patch, /id:\s*workspace-sentinel/)
  assert.match(patch, /name:\s*dsh-workspace-sentinel/)
  })

test('index exports the required DSH plugin shape', async () => {
  const module = await import('../index.js')
  assert.equal(module.name, 'workspace-sentinel')
  assert.equal(typeof module.apply, 'function')
  await access('index.js')
  await access('cordis.patch.yml')
  })
