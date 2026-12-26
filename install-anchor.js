/**
 * Locate the DSH installation a CLI host is running from.
 *
 * The Host process does not receive DSH_INSTALL_DIR (that is a per-shell-tool
 * overlay), so a plugin imported by a Node CLI launch must derive the install
 * anchor itself. Walk up from the host entry point until the directory that
 * owns DSH's runtime packages is found.
 */
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'

const SCHEMASTERY_MODULE = 'node_modules/@deepseek-ai/schemastery'
const MAX_WALK_DEPTH = 12

/** Directories between a CLI entry point and the root that owns DSH packages. */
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

/** Installation anchor candidates in priority order. */
export function installAnchorCandidates({ env = process.env, argv1 = process.argv[1], resourcesPath = process.resourcesPath } = {}) {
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
  ].filter(Boolean)
}

/** First candidate that is a DSH package anchor or owns its runtime packages. */
export function findInstallAnchor(options = {}) {
  const candidates = installAnchorCandidates(options)
  return candidates.find(path => existsSync(join(path, 'package.json')))
    ?? candidates.find(path => existsSync(join(path, SCHEMASTERY_MODULE)))
}
