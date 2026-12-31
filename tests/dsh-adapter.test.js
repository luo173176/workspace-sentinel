import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'

import { apply } from '../index.js'
import {
  createTask,
  loadTask,
  updateTask,
} from '../src/core/task-store.js'
import { observeCreated } from '../src/core/evidence.js'
import { setArtifactPlan } from '../src/core/artifact.js'
import { createSoftwarePlan, approveSoftwarePlan } from '../src/core/software-plan.js'
import { tryLinkDir } from './helpers.js'

function fakeContext(dataDir, options = {}) {
  const handlers = new Map()
  const services = new Map()
  const registeredSkills = []
  const sessions = options.sessions ?? new Map()
  const directories = options.directories ?? new Map()
  const ctx = {
    on(event, handler) {
      handlers.set(event, handler)
      return () => handlers.delete(event)
    },
    get(service) {
      return services.get(service)
    },
    effect(fn) {
      const dispose = fn()
      return dispose ?? (() => {})
    },
    logger: { warn() {} },
  }
  Object.defineProperty(ctx, 'sessions', {
    get() {
      throw new Error('direct service access is not supported')
    },
  })
  services.set('sessions', { get: (id) => sessions.get(id) })
  services.set('workingDirectory', {
    get: (session) => directories.get(session.id) ?? session.header?.cwd,
    host: () => undefined,
  })
  services.set('skills', {
    register: (skill) => {
      registeredSkills.push(skill)
      return () => {}
    },
  })
  apply(ctx, { ...(dataDir ? { dataDir } : {}), ...(options.adapter ?? {}) })
  return { ctx, handlers, registeredSkills, sessions, directories }
}

async function workspace(t, mode = 'artifact', prepare = null) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'sentinel-dsh-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = path.join(base, 'project')
  const dataDir = path.join(base, 'data')
  await mkdir(root)
  if (prepare) await prepare(root)
  const state = await createTask({ dataDir, root, mode, sessionId: 'dsh-session' })
  const session = { id: 'dsh-session', header: { cwd: root } }
  const sessions = new Map([['dsh-session', session]])
  const directories = new Map([['dsh-session', root]])
  return { base, root, dataDir, state, session, sessions, directories }
}

function contextFor(made, adapter = {}) {
  return fakeContext(made.dataDir, {
    sessions: made.sessions,
    directories: made.directories,
    adapter,
  })
}

function toolExec(name, args, callId = 'call-1', extra = {}) {
  return {
    name,
    arguments: args,
    callId,
    signal: new AbortController().signal,
    agent: { id: 'dsh-session' },
    ...extra,
  }
}

const allowNext = async () => ({ kind: 'allow' })
const acceptNext = async () => ({ kind: 'accept' })

test('apply registers the DSH tool/session events and the bundled skill', () => {
  const { handlers, registeredSkills } = fakeContext()
  assert.deepEqual([...handlers.keys()].sort(), [
    'session/disposed',
    'session/event',
    'tools/post-execute',
    'tools/pre-execute',
  ])
  assert.equal(registeredSkills.length, 1)
  const skill = registeredSkills[0]
  assert.equal(skill.name, 'workspace-sentinel')
  assert.equal(skill.source, 'bundled')
  assert.deepEqual(skill.invocation, { modelInvocable: true, userInvocable: true })
  assert.equal(skill.resourceBase.kind, 'directory')
  assert.equal(skill.resourceBase.path, path.resolve('.'))
  assert.match(skill.content, /Workspace Sentinel/)
  assert.doesNotMatch(skill.content, /\{\{DATA_DIR\}\}/)
  assert.doesNotMatch(skill.content, /Claude Code|Codex/)
})

test('the registered skill embeds the configured plugin data directory', () => {
  const dataDir = path.join(os.tmpdir(), 'ws-skill-data')
  const { registeredSkills } = fakeContext(dataDir)
  assert.ok(registeredSkills[0].content.includes(path.resolve(dataDir)))
  assert.doesNotMatch(registeredSkills[0].content, /\{\{DATA_DIR\}\}/)
})

test('pre-execute denies direct writes into scratch zones for write, edit and apply_patch', async (t) => {
  const made = await workspace(t)
  await mkdir(path.join(made.root, 'tmp'))
  const { handlers } = contextFor(made)
  const preExecute = handlers.get('tools/pre-execute')

  for (const exec of [
    toolExec('write', { file_path: path.join(made.root, 'tmp', 'draft.txt') }),
    toolExec('edit', { file_path: path.join(made.root, 'tmp', 'draft.txt') }),
    toolExec('apply_patch', { input: '*** Begin Patch\n*** Add File: tmp/draft.txt\n+x\n*** End Patch' }),
  ]) {
    const denied = await preExecute(exec, allowNext)
    assert.equal(denied.kind, 'deny')
    assert.match(denied.reason, /scratch/i)
    assert.equal(denied.info.code, 'WORKSPACE_WRITE_DENIED')
  }

  const allowed = await preExecute(toolExec('write', { file_path: path.join(made.root, 'final.txt') }), allowNext)
  assert.deepEqual(allowed, { kind: 'allow' })
})

test('post-execute records evidence for successful write/edit/apply_patch and ignores failures', async (t) => {
  const made = await workspace(t, 'artifact', async (root) => {
    await writeFile(path.join(root, 'note.txt'), 'user content')
  })
  const { handlers } = contextFor(made)
  const postExecute = handlers.get('tools/post-execute')

  const output = path.join(made.root, 'output.txt')
  await writeFile(output, 'created')
  const accepted = await postExecute(
    toolExec('write', { file_path: output }, 'call-write'),
    { isError: false },
    acceptNext,
  )
  assert.deepEqual(accepted, { kind: 'accept' })

  const failed = path.join(made.root, 'failed.txt')
  await writeFile(failed, 'failed')
  await postExecute(
    toolExec('write', { file_path: failed }, 'call-failed'),
    { isError: true },
    acceptNext,
  )

  const added = path.join(made.root, 'added.txt')
  await writeFile(added, 'added')
  await postExecute(
    toolExec('apply_patch', { input: '*** Begin Patch\n*** Add File: added.txt\n+added\n*** End Patch' }, 'call-patch'),
    { isError: false },
    acceptNext,
  )

  // Moving a preexisting file through apply_patch keeps preexisting ownership.
  await rename(path.join(made.root, 'note.txt'), path.join(made.root, 'moved.tmp'))
  await postExecute(
    toolExec('apply_patch', {
      input: '*** Begin Patch\n*** Update File: note.txt\n*** Move to: moved.tmp\n@@\n-user content\n+moved\n*** End Patch',
    }, 'call-move'),
    { isError: false },
    acceptNext,
  )

  const evidence = (await loadTask(made.dataDir, made.state.id)).evidence
  assert.equal(evidence['output.txt'].class, 'agent-created')
  assert.equal(evidence['added.txt'].class, 'agent-created')
  assert.equal(evidence['failed.txt'], undefined)
  assert.equal(evidence['moved.tmp'].class, 'preexisting')
  assert.equal(evidence['moved.tmp'].movedFrom, 'note.txt')
})

test('shell calls record created files through the before/after snapshot diff', async (t) => {
  const made = await workspace(t)
  const { handlers } = contextFor(made)
  const preExecute = handlers.get('tools/pre-execute')
  const postExecute = handlers.get('tools/post-execute')

  const before = await preExecute(toolExec('pwsh', { command: 'New-Item generated.txt' }, 'call-shell'), allowNext)
  assert.deepEqual(before, { kind: 'allow' })
  await writeFile(path.join(made.root, 'generated.txt'), 'generated')
  await postExecute(
    toolExec('pwsh', { command: 'New-Item generated.txt' }, 'call-shell'),
    { isError: false },
    acceptNext,
  )

  const loaded = await loadTask(made.dataDir, made.state.id)
  assert.equal(loaded.evidence['generated.txt'].class, 'agent-created')
})

test('shell rename of a preexisting file does not become agent-created evidence', async (t) => {
  const made = await workspace(t, 'artifact', async (root) => {
    await writeFile(path.join(root, 'note.txt'), 'user content')
  })
  const { handlers } = contextFor(made)
  const preExecute = handlers.get('tools/pre-execute')
  const postExecute = handlers.get('tools/post-execute')

  await preExecute(toolExec('bash', { command: 'mv note.txt draft.tmp' }, 'call-rename'), allowNext)
  await rename(path.join(made.root, 'note.txt'), path.join(made.root, 'draft.tmp'))
  await postExecute(
    toolExec('bash', { command: 'mv note.txt draft.tmp' }, 'call-rename'),
    { isError: false },
    acceptNext,
  )

  const loaded = await loadTask(made.dataDir, made.state.id)
  assert.equal(loaded.evidence['draft.tmp'].class, 'preexisting')
  assert.equal(loaded.evidence['draft.tmp'].movedFrom, 'note.txt')
})

test('software finalize asks for approval only when a plan digest is recorded', async (t) => {
  const made = await workspace(t, 'software', async (root) => {
    await mkdir(path.join(root, 'src'))
    await mkdir(path.join(root, 'dist'))
    await writeFile(path.join(root, 'src', 'index.js'), 'source')
    await writeFile(path.join(root, 'dist', 'app.js'), 'process.exit(0)')
  })
  const reloaded = await loadTask(made.dataDir, made.state.id)
  const plan = await createSoftwarePlan(reloaded, {
    description: 'dsh ask',
    keep: [path.join(made.root, 'dist')],
    quarantine: [path.join(made.root, 'src')],
    verification: {
      kind: 'exit',
      command: { argv: [process.execPath, path.join(made.root, 'dist/app.js')], cwd: made.root, timeoutMs: 1_000 },
    },
    cloud: { intent: 'none' },
  })
  await approveSoftwarePlan(reloaded, { planId: plan.id, digest: plan.digest })

  const command = `node "${path.resolve('src/cli.js')}" finalize --root "${made.root}"`
  const { handlers } = contextFor(made)
  const questioned = await handlers.get('tools/pre-execute')(
    toolExec('pwsh', { command }),
    allowNext,
  )
  assert.equal(questioned.kind, 'ask')
  assert.match(questioned.reason, /approved|confirm/i)

  const other = await workspace(t, 'software')
  const { handlers: otherHandlers } = contextFor(other)
  const denied = await otherHandlers.get('tools/pre-execute')(
    toolExec('pwsh', { command }),
    allowNext,
  )
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /approved plan/i)
})

test('completed turn does NOT auto-finalize by default (explicit finalize intent required)', async (t) => {
  const made = await workspace(t)
  const final = path.join(made.root, 'final.pptx')
  const draft = path.join(made.root, 'draft.tmp')
  await writeFile(final, 'final')
  await writeFile(draft, 'draft')
  await observeCreated(made.state, final, 'tool-final')
  await observeCreated(made.state, draft, 'tool-draft')
  await updateTask(made.state, () => {})
  await setArtifactPlan(made.state, { candidates: [{ path: final, support: [] }], intermediates: [draft] })

  const { handlers } = contextFor(made)
  await handlers.get('session/event')(
    made.session,
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  )

  const reloaded = await loadTask(made.dataDir, made.state.id)
  assert.equal(reloaded.status, 'ready-to-finalize')
  assert.equal(await readFile(final, 'utf8'), 'final')
  assert.equal(await readFile(draft, 'utf8'), 'draft')
})

test('autoFinalizeOnTurnEnd opt-in restores the legacy turn-end finalize', async (t) => {
  const made = await workspace(t)
  const final = path.join(made.root, 'final.pptx')
  const draft = path.join(made.root, 'draft.tmp')
  await writeFile(final, 'final')
  await writeFile(draft, 'draft')
  await observeCreated(made.state, final, 'tool-final')
  await observeCreated(made.state, draft, 'tool-draft')
  await updateTask(made.state, () => {})
  await setArtifactPlan(made.state, { candidates: [{ path: final, support: [] }], intermediates: [draft] })

  const { handlers } = contextFor(made, { autoFinalizeOnTurnEnd: true })
  await handlers.get('session/event')(
    made.session,
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  )

  const reloaded = await loadTask(made.dataDir, made.state.id)
  assert.equal(reloaded.status, 'finalized')
  assert.equal(await readFile(final, 'utf8'), 'final')
  await assert.rejects(readFile(draft))
})

test('session/disposed removes only the task-owned scratch directory', async (t) => {
  const made = await workspace(t)
  const scratchFile = path.join(made.state.scratchDir, 'preview.tmp')
  await writeFile(scratchFile, 'scratch')
  const unrelated = path.join(made.state.dataDir, 'keep.txt')
  await writeFile(unrelated, 'keep')

  const { handlers } = contextFor(made)
  await handlers.get('session/disposed')(made.session)

  await assert.rejects(readFile(scratchFile))
  assert.equal(await readFile(unrelated, 'utf8'), 'keep')
})

test('artifact finalize is not blocked by the software approval gate', async (t) => {
  const made = await workspace(t)
  const final = path.join(made.root, 'final.pptx')
  await writeFile(final, 'final')
  await observeCreated(made.state, final, 'tool-final')
  await updateTask(made.state, () => {})
  await setArtifactPlan(made.state, { candidates: [{ path: final, support: [] }], intermediates: [] })

  const { handlers } = contextFor(made)
  const decision = await handlers.get('tools/pre-execute')(
    toolExec('pwsh', { command: `node "${path.resolve('src/cli.js')}" finalize --root "${made.root}"` }),
    allowNext,
  )
  assert.deepEqual(decision, { kind: 'allow' })
})

test('a host cwd reported through a junction or symlink still associates the task', async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'sentinel-dsh-link-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const realRoot = path.join(base, 'real')
  const aliasRoot = path.join(base, 'alias')
  const dataDir = path.join(base, 'data')
  await mkdir(realRoot)
  if (!(await tryLinkDir(realRoot, aliasRoot))) return t.skip('directory links unavailable')
  const state = await createTask({ dataDir, root: realRoot, mode: 'artifact', sessionId: 'dsh-session' })
  const session = { id: 'dsh-session', header: { cwd: aliasRoot } }
  const sessions = new Map([['dsh-session', session]])
  const directories = new Map([['dsh-session', aliasRoot]])
  const { handlers } = fakeContext(dataDir, { sessions, directories })
  const target = path.join(aliasRoot, 'linked-create.txt')
  await writeFile(target, 'created')

  await handlers.get('tools/post-execute')(
    toolExec('write', { file_path: target }, 'call-alias'),
    { isError: false },
    acceptNext,
  )

  const evidence = (await loadTask(dataDir, state.id)).evidence
  assert.equal(evidence['linked-create.txt'].class, 'agent-created')
})

test('calls bound to a non-local execution host are left unknown', async (t) => {
  const made = await workspace(t)
  const { handlers } = contextFor(made)
  const target = path.join(made.root, 'remote.txt')
  await writeFile(target, 'remote')

  await handlers.get('tools/post-execute')(
    toolExec('write', { file_path: target }, 'call-remote', { host: { id: 'remote-host', cwd: made.root } }),
    { isError: false },
    acceptNext,
  )

  const evidence = (await loadTask(made.dataDir, made.state.id)).evidence
  assert.deepEqual(evidence, {})
})

test('a single active task without a session id still associates by root', async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'sentinel-dsh-nosession-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const root = path.join(base, 'project')
  const dataDir = path.join(base, 'data')
  await mkdir(root)
  const state = await createTask({ dataDir, root, mode: 'artifact' })
  const session = { id: 'host-session', header: { cwd: root } }
  const sessions = new Map([['host-session', session]])
  const directories = new Map([['host-session', root]])
  const { handlers } = fakeContext(dataDir, { sessions, directories })
  const target = path.join(root, 'auto.txt')
  await writeFile(target, 'created')

  await handlers.get('tools/post-execute')(
    toolExec('write', { file_path: target }, 'call-auto', { agent: { id: 'host-session' } }),
    { isError: false },
    acceptNext,
  )

  const evidence = (await loadTask(dataDir, state.id)).evidence
  assert.equal(evidence['auto.txt'].class, 'agent-created')
})
