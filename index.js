import {
  createDshAdapter,
  loadWorkspaceSentinelSkill,
  resolveDshDataDir,
} from './src/adapters/dsh.js'

export const name = 'workspace-sentinel'

export function apply(ctx, options = {}) {
  const adapter = createDshAdapter({ ...options, ctx })

  // tools/pre-execute is awaited before a call runs: it snapshots the workspace
  // before shell commands, blocks writes into scratch zones, and asks for user
  // approval before software finalization.
  ctx.on('tools/pre-execute', (exec, next) => adapter.preExecute(exec, next))
  // tools/post-execute is awaited before the tool result settles, so evidence
  // for a successful write/edit/apply_patch/shell call is persisted before the
  // next model step can invoke the CLI. (tools/result does not await listeners.)
  ctx.on('tools/post-execute', (exec, result, next) => adapter.postExecute(exec, result, next))
  ctx.on('session/event', (session, event) => adapter.onSessionEvent(session, event))
  ctx.on('session/disposed', (session) => adapter.onDisposed(session))

  // The shared Skill ships inside the package. Register it as a DSH runtime
  // skill so it appears in the model-facing catalog without a filesystem scan.
  const skills = typeof ctx.get === 'function' ? ctx.get('skills') : undefined
  if (typeof skills?.register === 'function') {
    const registerSkill = () => {
      const skill = loadWorkspaceSentinelSkill()
      return skills.register({
        ...skill,
        content: skill.content.replaceAll('{{DATA_DIR}}', adapter.dataDir),
        source: 'bundled',
        invocation: { modelInvocable: true, userInvocable: true },
      })
    }
    if (typeof ctx.effect === 'function') ctx.effect(registerSkill, 'workspace-sentinel: skill')
    else registerSkill()
  }
}

export { createDshAdapter, loadWorkspaceSentinelSkill, resolveDshDataDir }
