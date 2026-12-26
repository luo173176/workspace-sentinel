import { symlink } from 'node:fs/promises'

// Directory links work without elevation on Windows when created as junctions;
// other platforms use a normal directory symlink.
export async function tryLinkDir(target, linkPath) {
  try {
    await symlink(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'EINVAL', 'UNKNOWN'].includes(error?.code)) return false
    throw error
  }
}

export async function tryLinkFile(target, linkPath) {
  try {
    await symlink(target, linkPath)
    return true
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'EINVAL', 'UNKNOWN'].includes(error?.code)) return false
    throw error
  }
}
