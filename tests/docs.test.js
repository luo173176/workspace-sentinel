import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

test('README documents DSH-only installation, workflows, safety and configuration', async () => {
  const readme = await readFile('README.md', 'utf8')
  assert.match(readme, /DeepSeek Harness/)
  assert.match(readme, /0\.4\.1-alpha\.1/)
  assert.match(readme, /永久删除/)
  assert.match(readme, /不可恢复/)
  assert.match(readme, /云端验证/)
  assert.match(readme, /quarantine|隔离区/i)
  assert.match(readme, /tools\/pre-execute/)
  assert.match(readme, /tools\/post-execute/)
  assert.match(readme, /autoFinalizeOnTurnEnd/)
  assert.match(readme, /不是安全沙箱/)
  assert.match(readme, /node --test|npm test/)
  assert.doesNotMatch(readme, /Codex|Claude Code/)
})

test('VALIDATION records DSH version, test run and known limits', async () => {
  const validation = await readFile('VALIDATION.md', 'utf8')
  assert.match(validation, /0\.4\.1-alpha\.1/)
  assert.match(validation, /node --test|npm test/)
  assert.match(validation, /npm pack --dry-run/)
  assert.match(validation, /not run|未验证|边界/)
  assert.doesNotMatch(validation, /Claude Code|Codex/)
})
