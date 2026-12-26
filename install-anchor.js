/**
 * Locate the DSH installation a CLI host is running from.
 *
 * The Host process does not receive DSH_INSTALL_DIR (that is a per-shell-tool
 * overlay), so a plugin imported by a Node CLI launch must derive the install
 * anchor itself. Walk up from the host entry point until the directory that
 * owns DSH's runtime packages is found. A bare `node -e` import has no entry
 * point at all, so the module's own resolution and a `dsh` on PATH are tried
 * as later fallbacks.
 */
import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { delimiter, dirname, join } from 'node:path'

const SCHEMASTERY_MODULE = 'node_modules/@deepseek-ai/schemastery'
const MAX_WALK_DEPTH = 12

/** Directories between an entry file and the root that owns DSH packages. */
export function argvInstallAnchors(argv1, fs = { realpathSync, existsSync }) {
  if (typeof argv1 !== 'string' || argv1.length === 0) return []
  let dir
  try {
    dir = dirname(fs.realpathSync(argv1))
  } catch {
    return []
  }
  const anchors = []
  for (let depth = 0; depth < MAX_WALK_DEPTH; depth += 1) {
    if (fs.existsSync(join(dir, SCHEMASTERY_MODULE))) anchors.push(dir)
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return anchors
}

/** Anchor candidates reachable through the module's own `node_modules` chain. */
export function moduleInstallAnchors(from = import.meta.url) {
  try {
    return argvInstallAnchors(createRequire(from).resolve('@deepseek-ai/schemastery'))
  } catch {
    return []
  }
}

/** Anchor candidates reachable through a `dsh` executable on PATH. */

export function pathInstallAnchors(envPath = process.env.PATH) {
  if (typeof envPath !== 'string' || envPath.length === 0) return []
  const names = process.platform === 'win32' ? ['dsh.cmd', 'dsh'] : ['dsh']
  const anchors = []
  const seen = new Set()
  for (const dir of envPath.split(delimiter)) {
    if (dir.length === 0) continue
    for (const name of names) {
      for (const anchor of argvInstallAnchors(join(dir, name))) {
        if (seen.has(anchor)) continue
        seen.add(anchor)
        anchors.push(anchor)
      }
    }
  }
  return anchors
}

/** Installation anchor candidates in priority order. */
export function installAnchorCandidates({
  env = process.env,
  argv1 = process.argv[1],
  resourcesPath = process.resourcesPath,
  moduleUrl = import.meta.url,
} = {}) {
  return [
    env.DSH_INSTALL_DIR,
    ...argvInstallAnchors(argv1),
    ...(typeof resourcesPath === 'string' && resourcesPath.length > 0
      ? [
          join(resourcesPath, 'app.asar'),
          join(resourcesPath, 'app'),
          join(resourcesPath, 'app.asar/dsh/node_modules/@deepseek-ai/dsh'),
        ]
      : []),
    ...moduleInstallAnchors(moduleUrl),
    ...pathInstallAnchors(env.PATH ?? env.Path ?? ''),
  ].filter(Boolean)
}

/** A profile can provide schemastery without the protocol needed by apply(). */
export function findInstallAnchor(options = {}) {
  const candidates = options.candidates ?? installAnchorCandidates(options)
  return candidates.find(path => {
    try {
      const hostRequire = createRequire(join(path, 'package.json'))
      hostRequire.resolve('@deepseek-ai/schemastery')
      hostRequire.resolve('@deepseek-ai/dsh-typert-protocol')
      return true
    } catch {
      return false
    }
  })
}
