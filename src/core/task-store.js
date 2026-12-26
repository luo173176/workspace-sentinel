import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import {
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { scheduler } from 'node:timers/promises'

import { WorkspaceSentinelError } from './errors.js'
import { fingerprintFile, snapshotTree } from './evidence.js'
import { assertNoLinkComponents, assertTreeNoMounts, containsPath, relativeInside } from './paths.js'

const MODES = new Set(['software', 'artifact', 'audit'])
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function assertMode(mode) {
  if (!MODES.has(mode)) {
    throw new WorkspaceSentinelError('TASK_MODE_INVALID', `Unsupported task mode: ${mode}`, { mode })
  }
}

async function persistState(state) {
  const temporary = `${state.statePath}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, state.statePath)
}

export async function createTask({ dataDir, root, mode, sessionId, ignore }) {
  assertMode(mode)
  const absoluteRoot = await realpath(root)
  await mkdir(dataDir, { recursive: true })
  const absoluteDataDir = await realpath(dataDir)
  if (containsPath(path, absoluteRoot, absoluteDataDir)) {
    throw new WorkspaceSentinelError(
      'DATA_DIR_INSIDE_ROOT',
      'Plugin data must be stored outside the task root',
      { root: absoluteRoot, dataDir: absoluteDataDir },
    )
  }

  const id = randomUUID()
  const taskDir = path.join(absoluteDataDir, 'tasks', id)
  const scratchDir = path.join(absoluteDataDir, 'scratch', id)
  await mkdir(taskDir, { recursive: true })
  await mkdir(scratchDir, { recursive: true })

  const baselineIgnoreRoots = []
  const baseline = await snapshotTree(absoluteRoot, { ignore, ignoredDirs: baselineIgnoreRoots })
  const state = {
    version: 1,
    id,
    sessionId,
    root: absoluteRoot,
    realRoot: absoluteRoot,
    mode,
    status: 'active',
    createdAt: new Date().toISOString(),
    dataDir: absoluteDataDir,
    taskDir,
    statePath: path.join(taskDir, 'state.json'),
    scratchDir,
    baseline,
    baselineIgnoreRoots,
    evidence: {},
    artifact: null,
    software: null,
  }
  await persistState(state)
  return state
}

export async function loadTask(dataDir, taskId) {
  let statePath
  try {
    const absoluteDataDir = await realpath(dataDir)
    const expectedTaskDir = path.join(absoluteDataDir, 'tasks', taskId)
    statePath = path.join(expectedTaskDir, 'state.json')
    if (!TASK_ID.test(taskId)) throw new Error('Invalid task ID')
    const state = JSON.parse(await readFile(statePath, 'utf8'))
    if (state.id !== taskId || !state.root || !state.scratchDir ||
        path.resolve(state.dataDir) !== absoluteDataDir ||
        path.resolve(state.taskDir) !== expectedTaskDir ||
        path.resolve(state.scratchDir) !== path.join(absoluteDataDir, 'scratch', taskId) ||
        path.resolve(state.statePath) !== statePath) {
      throw new Error('State paths do not belong to the requested task')
    }
    return state
  } catch (error) {
    throw new WorkspaceSentinelError(
      'TASK_STATE_CORRUPT',
      `Cannot safely load task state: ${taskId}`,
      { taskId, statePath, cause: error.message },
    )
  }
}

export async function updateTask(state, mutator) {
  await mutator(state)
  await persistState(state)
  return state
}

export async function setTaskMode(state, mode) {
  assertMode(mode)
  return updateTask(state, (current) => {
    if (current.mode !== mode) {
      current.mode = mode
      current.artifact = null
      current.software = null
      current.status = 'active'
    }
  })
}

export function taskScratchPath(state) {
  return state.scratchDir
}

export async function disposeTaskScratch(state) {
  const expected = path.join(state.dataDir, 'scratch', state.id)
  if (path.resolve(state.scratchDir) !== path.resolve(expected)) {
    throw new WorkspaceSentinelError('SCRATCH_PATH_INVALID', 'Scratch path does not belong to this task')
  }
  if (containsPath(path, state.root, expected)) {
    throw new WorkspaceSentinelError('SCRATCH_PATH_INVALID', 'Scratch must remain outside the task root')
  }
  await assertNoLinkComponents(state.dataDir, expected)
  await assertTreeNoMounts(state.dataDir, expected)
  await rm(expected, { recursive: true, force: true })
}

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process exists but we may not signal it — still alive.
    return error?.code === 'EPERM'
  }
}

function lockedError(state, lockPath) {
  return new WorkspaceSentinelError('TASK_ROOT_LOCKED', 'Another task is finalizing this root', {
    root: state.realRoot,
    lockPath,
  })
}

const STALE_LOCK_GRACE_MS = 5_000

async function acquireLock(lockPath, metadata, makeLockedError, waitMs = 0) {
  await mkdir(path.dirname(lockPath), { recursive: true })
  const nonce = randomUUID()
  const payload = JSON.stringify({
    ...metadata,
    pid: process.pid,
    nonce,
    createdAt: new Date().toISOString(),
  })
  const deadline = Date.now() + waitMs
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx', 0o600)
      try {
        await handle.writeFile(payload)
      } finally {
        await handle.close()
      }
      return nonce
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }

    let raw
    try {
      raw = await readFile(lockPath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    let existing = null
    try {
      existing = JSON.parse(raw)
    } catch {
      existing = null
    }
    let stale
    if (existing && typeof existing === 'object') {
      stale = !pidIsAlive(existing.pid)
    } else {
      // The owner may still be writing metadata right after open('wx').
      // Only an old unreadable lock is treated as abandoned.
      try {
        const info = await stat(lockPath)
        stale = Date.now() - info.mtimeMs >= STALE_LOCK_GRACE_MS
      } catch (error) {
        if (error?.code === 'ENOENT') continue
        throw error
      }
    }
    if (!stale) {
      if (Date.now() < deadline) {
        await scheduler.wait(25)
        continue
      }
      throw makeLockedError()
    }

    // Reclaim by renaming the stale file. Rename is atomic, so only one
    // reclaimer wins; re-reading the moved file proves we took the same lock.
    const tomb = `${lockPath}.${randomUUID()}.stale`
    try {
      await rename(lockPath, tomb)
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    let movedRaw = null
    try {
      movedRaw = await readFile(tomb, 'utf8')
    } catch {
      movedRaw = null
    }
    if (movedRaw !== raw) {
      // A fresh lock replaced the stale one in between; put it back.
      try {
        await rename(tomb, lockPath)
      } catch {
        // If restoring is impossible, fail closed below.
      }
      if (Date.now() < deadline) {
        await scheduler.wait(25)
        continue
      }
      throw makeLockedError()
    }
    await rm(tomb, { force: true })
  }
}

async function releaseLock(lockPath, nonce) {
  try {
    const raw = await readFile(lockPath, 'utf8')
    let current = null
    try {
      current = JSON.parse(raw)
    } catch {
      current = null
    }
    if (current?.nonce === nonce) await unlink(lockPath)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}

export async function withRootLock(state, operation) {
  const locksDir = path.join(state.dataDir, 'locks')
  const key = createHash('sha256').update(state.realRoot).digest('hex')
  const lockPath = path.join(locksDir, `${key}.lock`)
  const nonce = await acquireLock(
    lockPath,
    { taskId: state.id, root: state.realRoot },
    () => lockedError(state, lockPath),
  )
  try {
    return await operation()
  } finally {
    await releaseLock(lockPath, nonce)
  }
}

export async function withTaskLock(state, operation, waitMs = 2_000) {
  const lockPath = path.join(state.taskDir, 'state.lock')
  const nonce = await acquireLock(
    lockPath,
    { taskId: state.id, kind: 'state' },
    () => new WorkspaceSentinelError('TASK_STATE_LOCKED', 'Task state is being updated by another process', {
      taskId: state.id,
      lockPath,
    }),
    waitMs,
  )
  try {
    return await operation()
  } finally {
    await releaseLock(lockPath, nonce)
  }
}

export async function assertFingerprintCurrent(state, target) {
  const key = relativeInside(state.root, target)
  const expected = state.evidence[key]?.fingerprint ?? state.baseline[key]
  if (!expected) {
    throw new WorkspaceSentinelError('FILE_EVIDENCE_MISSING', `No fingerprint evidence for ${target}`, { target })
  }
  const current = await fingerprintFile(target)
  const unchanged = current.size === expected.size &&
    current.mtimeMs === expected.mtimeMs &&
    current.mode === expected.mode &&
    current.sha256 === expected.sha256
  if (!unchanged) {
    throw new WorkspaceSentinelError(
      'FILE_CHANGED_AFTER_PLAN',
      `File changed after planning: ${target}`,
      { target },
    )
  }
}
