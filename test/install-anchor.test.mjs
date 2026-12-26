import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { argvInstallAnchors, findInstallAnchor, installAnchorCandidates } from '../install-anchor.js'

async function makeInstall(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kimi-anchor-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const packages = join(root, 'node_modules', '@deepseek-ai')
  await mkdir(join(packages, 'schemastery'), { recursive: true })
  await mkdir(join(packages, 'dsh', 'lib'), { recursive: true })
  const entry = join(packages, 'dsh', 'lib', 'bin.js')
  await writeFile(entry, '')
  await writeFile(join(packages, 'dsh', 'package.json'), '{}\n')
  return { root, entry }
}

test('argvInstallAnchors walks up from the CLI entry point to the runtime packages', async t => {
  const { root, entry } = await makeInstall(t)
  assert.deepEqual(argvInstallAnchors(entry), [root])
  assert.deepEqual(argvInstallAnchors(undefined), [])
  assert.deepEqual(argvInstallAnchors(''), [])
  assert.deepEqual(argvInstallAnchors(join(root, 'missing.js')), [])
})

test('argvInstallAnchors resolves a symlinked CLI entry first', async t => {
  const { root, entry } = await makeInstall(t)
  const linkDir = join(root, 'bin')
  await mkdir(linkDir)
  const link = join(linkDir, 'dsh')
  await symlink(entry, link)
  assert.deepEqual(argvInstallAnchors(link), [root])
})

test('installAnchorCandidates tries env, then the CLI entry, then packaged Desktop paths', async t => {
  const { root, entry } = await makeInstall(t)
  const candidates = installAnchorCandidates({
    env: { DSH_INSTALL_DIR: '/env-install' },
    argv1: entry,
    resourcesPath: '/resources',
  })
  assert.deepEqual(candidates, [
    '/env-install',
    root,
    join('/resources', 'app.asar'),
    join('/resources', 'app'),
    join('/resources', 'app.asar/dsh/node_modules/@deepseek-ai/dsh'),
  ])
  assert.deepEqual(installAnchorCandidates({ env: {}, argv1: entry, resourcesPath: null }), [root])
})

test('findInstallAnchor falls back to the CLI entry when DSH_INSTALL_DIR is absent', async t => {
  const { root, entry } = await makeInstall(t)
  assert.equal(findInstallAnchor({ env: {}, argv1: entry, resourcesPath: null }), root)
})

test('findInstallAnchor prefers an existing DSH_INSTALL_DIR package anchor', async t => {
  const { root, entry } = await makeInstall(t)
  const envAnchor = join(root, 'env-anchor')
  await mkdir(envAnchor)
  await writeFile(join(envAnchor, 'package.json'), '{"name":"@deepseek-ai/dsh"}\n')
  assert.equal(findInstallAnchor({ env: { DSH_INSTALL_DIR: envAnchor }, argv1: entry, resourcesPath: null }), envAnchor)
})
