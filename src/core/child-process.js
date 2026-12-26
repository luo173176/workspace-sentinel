import { spawn } from 'node:child_process'
import { scheduler } from 'node:timers/promises'

export function minimalEnvironment() {
  const env = {}
  for (const key of [
    'PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR',
    'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  ]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return env
}

function isRunning(child) {
  return child.exitCode === null && child.signalCode === null
}

function waitForClose(child) {
  return new Promise((resolve) => child.once('close', resolve))
}

async function taskkill(child, tree) {
  const args = ['/pid', String(child.pid)]
  if (tree) args.push('/T')
  args.push('/F')
  await new Promise((resolve) => {
    const killer = spawn('taskkill', args, { stdio: 'ignore' })
    killer.once('error', resolve)
    killer.once('close', resolve)
  })
}

async function signalChild(child, signal, group) {
  if (process.platform === 'win32') {
    await taskkill(child, group)
    return
  }
  try {
    process.kill(group ? -child.pid : child.pid, signal)
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error
  }
}

async function terminate(child, group, graceMs) {
  // A child whose spawn failed has no pid and nothing to signal.
  if (!child || child.pid === undefined) return
  if (!isRunning(child) && !group) return
  const closed = isRunning(child) ? waitForClose(child) : Promise.resolve()

  if (process.platform === 'win32') {
    await taskkill(child, group)
    await Promise.race([closed, scheduler.wait(500)])
    return
  }

  await signalChild(child, 'SIGTERM', group)
  await Promise.race([closed, scheduler.wait(graceMs)])

  if (group || isRunning(child)) {
    await signalChild(child, 'SIGKILL', group)
    await Promise.race([closed, scheduler.wait(500)])
  }
}

export function terminateChild(child, graceMs = 400) {
  return terminate(child, false, graceMs)
}

export function terminateTree(child, graceMs = 400) {
  return terminate(child, true, graceMs)
}
