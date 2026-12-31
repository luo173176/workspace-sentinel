import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import { finalizeArtifact } from '../core/artifact.js'
import {
  diffSnapshots,
  fingerprintFile,
  observeCreated,
  sameFingerprint,
  snapshotTree,
} from '../core/evidence.js'
import { containsPath, relativeInside } from '../core/paths.js'
import {
  disposeTaskScratch,
  loadTask,
  updateTask,
  withTaskLock,
} from '../core/task-store.js'

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SKILL_FILE = path.join(PLUGIN_ROOT, 'skills', 'workspace-sentinel', 'SKILL.md')

// Tool names registered by DSH's first-party tool packages:
// @deepseek-ai/dsh-tool-fs (write, edit, apply_patch) and the shell tools
// @deepseek-ai/dsh-tool-pwsh / @deepseek-ai/dsh-tool-bash.
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch'])
const SHELL_TOOLS = new Set(['pwsh', 'bash'])

const SCRATCH_SEGMENTS = new Set(['tmp', 'temp', 'scratch', 'debug'])
const SCRATCH_SUFFIXES = ['.tmp', '.temp', '.log']
const ACTIVE_STATUSES = new Set([
  'active',
  'waiting-for-user-selection',
  'ready-to-finalize',
  'waiting-for-plan-approval',
  'plan-approved',
])

export function resolveDshDataDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.resolve(home, 'workspace-sentinel')
}

function parseFrontmatter(raw, file) {
  const normalized = raw.replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized)
  if (!match) throw new Error(`Workspace Sentinel skill has no valid frontmatter: ${file}`)
  const meta = {}
  for (const line of match[1].split('\n')) {
    const separator = line.indexOf(':')
    if (separator <= 0) continue
    meta[line.slice(0, separator).trim()] = line.slice(separator + 1).trim()
  }
  if (!meta.name || !meta.description) {
    throw new Error(`Workspace Sentinel skill frontmatter requires name and description: ${file}`)
  }
  return {
    name: meta.name,
    description: meta.description,
    ...(meta.whenToUse ? { whenToUse: meta.whenToUse } : {}),
    content: match[2].trimStart(),
  }
}

export function loadWorkspaceSentinelSkill() {
  const skill = parseFrontmatter(readFileSync(SKILL_FILE, 'utf8'), SKILL_FILE)
  return {
    ...skill,
    resourceBase: { kind: 'directory', path: PLUGIN_ROOT },
  }
}

function logWarning(ctx, message) {
  try {
    ctx?.logger?.warn?.(message)
  } catch {
    // Logging must never change a tool outcome.
  }
}

async function listActiveTasks(dataDir) {
  if (!dataDir) return []
  let entries
  try {
    entries = await readdir(path.join(dataDir, 'tasks'), { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const tasks = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    try {
      const state = await loadTask(dataDir, entry.name)
      if (ACTIVE_STATUSES.has(state.status)) tasks.push(state)
    } catch {
      // A corrupt task must not affect another task; it is never acted on.
    }
  }
  return tasks
}

function byCreatedAt(left, right) {
  return String(left.createdAt).localeCompare(String(right.createdAt))
}

export async function findDshTask(dataDir, { sessionId, cwd } = {}) {
  const tasks = await listActiveTasks(dataDir)
  if (tasks.length === 0) return null
  let resolvedCwd = null
  if (typeof cwd === 'string' && cwd) {
    try {
      resolvedCwd = await realpath(cwd)
    } catch {
      resolvedCwd = path.resolve(cwd)
    }
  }
  if (sessionId) {
    const sameSession = tasks
      .filter((task) => task.sessionId === sessionId)
      .sort(byCreatedAt)
    const exact = resolvedCwd
      ? sameSession.filter((task) => containsPath(path, task.root, resolvedCwd))
      : sameSession
    if (exact.length > 0) return exact.at(-1)
  }
  if (!resolvedCwd) return null
  const rooted = tasks
    .filter((task) => containsPath(path, task.root, resolvedCwd))
    .sort(byCreatedAt)
  return rooted.length === 1 ? rooted[0] : null
}

function sessionCwd(session, services) {
  if (!session) return null
  try {
    const workingDirectory = services.workingDirectory
    if (workingDirectory) {
      if (typeof workingDirectory.host === 'function' && workingDirectory.host(session)) return null
      const directory = workingDirectory.get?.(session)
      if (typeof directory === 'string' && directory) return directory
    }
  } catch {
    // Fall back to the session header below.
  }
  return typeof session.header?.cwd === 'string' && session.header.cwd ? session.header.cwd : null
}

function sessionOf(exec, services) {
  const id = exec?.agent?.id
  if (id) {
    try {
      const session = services.sessions?.get?.(id)
      if (session) return session
    } catch {
      // Fall through to the legacy agent.session shape used by fixtures.
    }
  }
  return exec?.agent?.session ?? null
}

function patchTargets(patch) {
  const targets = []
  for (const pattern of [/^\*\*\* (?:Add|Update) File: (.+)$/gm, /^\*\*\* Move to: (.+)$/gm]) {
    for (const match of patch.matchAll(pattern)) targets.push(match[1].trim())
  }
  return [...new Set(targets)]
}

function normalizeTool(exec) {
  const name = String(exec?.name ?? '')
  const args = exec?.arguments
  if (!args || typeof args !== 'object') return null
  if (name === 'write' || name === 'edit') {
    const target = args.file_path
    if (typeof target !== 'string' || !target) return null
    return { kind: 'write', name, paths: [target] }
  }
  if (name === 'apply_patch') {
    if (typeof args.input !== 'string') return null
    return { kind: 'write', name, paths: patchTargets(args.input) }
  }
  if (SHELL_TOOLS.has(name)) return { kind: 'shell', name }
  return null
}

function commandTexts(exec) {
  const args = exec?.arguments
  if (typeof args === 'string') return [args]
  if (!args || typeof args !== 'object') return []
  const values = []
  for (const key of ['command', 'cmd', 'script']) {
    if (typeof args[key] === 'string') values.push(args[key])
  }
  if (Array.isArray(args.argv)) values.push(args.argv.join(' '))
  return values
}

function isSoftwareFinalizeInvocation(exec) {
  if (!SHELL_TOOLS.has(String(exec?.name ?? ''))) return false
  return commandTexts(exec).some((command) =>
    /src[\\/]cli\.js["']?\s+finalize(?:\s|$)/.test(command) ||
    /workspace-sentinel["']?\s+finalize(?:\s|$)/.test(command))
}

function isDeclaredKeep(state, target) {
  const targets = []
  if (state.artifact) {
    if (state.artifact.finalPath) targets.push(state.artifact.finalPath)
    for (const candidate of state.artifact.candidates ?? []) {
      targets.push(candidate.path, ...(candidate.support ?? []))
    }
  }
  for (const kept of state.software?.pendingPlan?.keep ?? []) targets.push(kept)
  return targets.some((declared) =>
    path.resolve(declared) === target || containsPath(path, declared, target))
}

function isScratchPath(state, target) {
  if (isDeclaredKeep(state, target)) return false
  const relative = relativeInside(state.root, target)
  const segments = relative.split('/').filter(Boolean)
  if (segments.length > 1 && SCRATCH_SEGMENTS.has(segments[0].toLowerCase())) return true
  return SCRATCH_SUFFIXES.some((suffix) => relative.toLowerCase().endsWith(suffix))
}

async function realResolve(target) {
  try {
    return await realpath(target)
  } catch {
    // A new file does not exist yet: resolve its parent directory instead.
  }
  try {
    return path.join(await realpath(path.dirname(target)), path.basename(target))
  } catch {
    return target
  }
}

async function absoluteTargets(state, cwd, candidates) {
  const targets = []
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate) continue
    const lexical = path.isAbsolute(candidate)
      ? path.resolve(candidate)
      : path.resolve(cwd ?? state.root, candidate)
    const target = await realResolve(lexical)
    if (containsPath(path, state.root, target)) targets.push(target)
  }
  return targets
}

function pendingPath(state, toolCallId) {
  if (!toolCallId) return null
  const hash = createHash('sha256').update(String(toolCallId)).digest('hex').slice(0, 24)
  return path.join(state.taskDir, 'pending', `${hash}.json`)
}

async function saveShellSnapshot(state, toolCallId) {
  const target = pendingPath(state, toolCallId)
  if (!target) return
  await mkdir(path.dirname(target), { recursive: true })
  const temporary = `${target}.${process.pid}.tmp`
  await writeFile(temporary, JSON.stringify({
    toolCallId,
    snapshot: await snapshotTree(state.root),
  }), { mode: 0o600 })
  await rename(temporary, target)
}

function matchingDeletedFingerprint(prior, after, fingerprint) {
  return Object.entries(prior).find(([key, old]) =>
    !after[key] && sameFingerprint(old, fingerprint))?.[0] ?? null
}

function matchingBaselineFingerprint(baseline, fingerprint) {
  return Object.entries(baseline ?? {}).find(([, old]) => sameFingerprint(old, fingerprint))?.[0] ?? null
}

async function recordPath(state, target, toolCallId) {
  const key = relativeInside(state.root, target)
  if (state.baseline?.[key]) return false
  const known = state.evidence?.[key]
  if (known && known.class !== 'agent-created') return false
  try {
    const fingerprint = await fingerprintFile(target)
    // A move or copy of a preexisting file keeps its original ownership even
    // when the new path was never in the baseline.
    const movedFrom = matchingBaselineFingerprint(state.baseline, fingerprint)
    if (movedFrom) {
      state.evidence[key] = {
        class: 'preexisting',
        path: target,
        toolCallId,
        fingerprint,
        movedFrom,
        observedAt: new Date().toISOString(),
      }
      return true
    }
    await observeCreated(state, target, toolCallId)
    return true
  } catch (error) {
    if ([
      'PREEXISTING_FILE',
      'ENOENT',
      'PATH_LINK_NOT_ALLOWED',
      'MOUNT_NOT_ALLOWED',
      'FILE_NOT_REGULAR',
    ].includes(error?.code)) return false
    throw error
  }
}

async function recordShellPath(state, key, prior, after, toolCallId) {
  if (state.baseline?.[key]) return false
  const known = state.evidence?.[key]
  if (known && known.class !== 'agent-created') return false
  const fingerprint = after[key]
  if (!fingerprint) return false
  const movedFrom = matchingDeletedFingerprint(prior, after, fingerprint) ??
    matchingBaselineFingerprint(state.baseline, fingerprint)
  if (movedFrom) {
    state.evidence[key] = {
      class: 'preexisting',
      path: path.join(state.root, key),
      toolCallId,
      fingerprint,
      movedFrom,
      observedAt: new Date().toISOString(),
    }
    return true
  }
  return recordPath(state, path.join(state.root, key), toolCallId)
}

async function recordShellDiff(state, exec) {
  const pending = pendingPath(state, exec.callId)
  if (!pending) return false
  let prior
  try {
    prior = JSON.parse(await readFile(pending, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
  try {
    const after = await snapshotTree(state.root)
    const difference = diffSnapshots(prior.snapshot ?? {}, after)
    let changed = false
    for (const key of [...difference.created, ...difference.modified]) {
      if (await recordShellPath(state, key, prior.snapshot ?? {}, after, exec.callId)) changed = true
    }
    if (changed) await updateTask(state, () => {})
    return changed
  } finally {
    await unlink(pending).catch((error) => {
      if (error?.code !== 'ENOENT') throw error
    })
  }
}

export function createDshAdapter(options = {}) {
  const ctx = options.ctx ?? null
  const dataDir = path.resolve(options.dataDir ?? resolveDshDataDir())
  // A completed turn must not silently finalize an artifact task. Finalization
  // is destructive and requires an explicit finalize command that re-verifies
  // every fingerprint. Keep turn-end auto-finalize only as an explicit opt-in.
  const autoFinalizeOnTurnEnd = options.autoFinalizeOnTurnEnd === true

  const getService = (name) => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    } catch {
      return undefined
    }
  }
  const services = {
    get sessions() { return getService('sessions') },
    get workingDirectory() { return getService('workingDirectory') },
  }

  async function resolveTask(session) {
    if (!session?.id) return null
    const cwd = sessionCwd(session, services)
    if (!cwd) return null
    return findDshTask(dataDir, { sessionId: session.id, cwd })
  }

  async function preExecute(exec, next) {
    try {
      // This plugin operates on the local filesystem only. Calls bound to a
      // non-local execution host are left untouched and stay unknown.
      if (exec?.host) return next()
      const session = sessionOf(exec, services)
      const task = await resolveTask(session)

      if (task?.mode === 'software' && isSoftwareFinalizeInvocation(exec)) {
        const approved = task.software?.approvedDigest &&
          task.software?.pendingPlan?.digest === task.software.approvedDigest
        if (!approved) {
          return {
            kind: 'deny',
            reason: 'Software finalization requires an explicitly approved plan and cloud gate. No matching approval is recorded.',
            info: { name: 'WorkspaceSentinelError', code: 'SOFTWARE_PLAN_APPROVAL_REQUIRED' },
          }
        }
        return {
          kind: 'ask',
          reason: `The approved software plan ${task.software.approvedDigest.slice(0, 12)} is about to quarantine source and verify only runtime files. Confirm finalization.`,
          displayReason: {
            en: 'Confirm software workspace finalization. Source will move to the recoverable quarantine.',
            zh: '确认精简软件工作区。源码将移入可恢复的隔离区。',
            'zh-CN': '确认精简软件工作区。源码将移入可恢复的隔离区。',
          },
        }
      }

      const normalized = normalizeTool(exec)
      if (!task || !normalized) return next()
      const cwd = sessionCwd(session, services)
      if (!cwd) return next()

      if (normalized.kind === 'shell') {
        await saveShellSnapshot(task, exec.callId)
        return next()
      }

      const targets = await absoluteTargets(task, cwd, normalized.paths)
      const blocked = targets.find((target) => isScratchPath(task, target))
      if (blocked) {
        return {
          kind: 'deny',
          reason: `Direct writes to temporary or scratch paths are disabled. Write inside the task scratch directory (${task.scratchDir}) or register the file as a final/support/keep path.`,
          info: { name: 'WorkspaceSentinelError', code: 'WORKSPACE_WRITE_DENIED' },
        }
      }
      return next()
    } catch (error) {
      logWarning(ctx, `workspace-sentinel pre-execute failed safely: ${error?.message ?? error}`)
      return next()
    }
  }

  async function postExecute(exec, result, next) {
    const decision = await next()
    try {
      if (exec?.host) return decision
      if (result?.isError !== false) return decision
      const session = sessionOf(exec, services)
      const task = await resolveTask(session)
      const normalized = normalizeTool(exec)
      if (!task || !normalized) return decision
      const cwd = sessionCwd(session, services)
      if (!cwd) return decision

      if (normalized.kind === 'shell') {
        await withTaskLock(task, async () => {
          const fresh = await loadTask(dataDir, task.id)
          if (!ACTIVE_STATUSES.has(fresh.status)) return
          await recordShellDiff(fresh, exec)
        })
        return decision
      }

      const targets = await absoluteTargets(task, cwd, normalized.paths)
      if (targets.length === 0) return decision
      await withTaskLock(task, async () => {
        let fresh
        try {
          fresh = await loadTask(dataDir, task.id)
        } catch {
          return
        }
        if (!ACTIVE_STATUSES.has(fresh.status)) return
        let changed = false
        for (const target of targets) {
          if (await recordPath(fresh, target, exec.callId)) changed = true
        }
        if (changed) await updateTask(fresh, () => {})
      })
    } catch (error) {
      logWarning(ctx, `workspace-sentinel post-execute failed safely: ${error?.message ?? error}`)
    }
    return decision
  }

  async function onSessionEvent(session, event) {
    if (!autoFinalizeOnTurnEnd) return
    if (event?.type !== 'turn/end' || event?.data?.reason?.kind !== 'completed') return
    try {
      const task = await resolveTask(session)
      if (!task || task.mode !== 'artifact') return
      if (!task.artifact?.finalPath || task.status !== 'ready-to-finalize') return
      await finalizeArtifact(task)
    } catch (error) {
      logWarning(ctx, `workspace-sentinel turn-end finalization failed safely: ${error?.message ?? error}`)
    }
  }

  async function onDisposed(session) {
    try {
      const task = await resolveTask(session)
      if (!task) return
      await disposeTaskScratch(task)
    } catch (error) {
      logWarning(ctx, `workspace-sentinel scratch disposal failed safely: ${error?.message ?? error}`)
    }
  }

  return { preExecute, postExecute, onSessionEvent, onDisposed, dataDir }
}
