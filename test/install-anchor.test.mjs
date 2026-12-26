import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { argvInstallAnchors, findInstallAnchor, installAnchorCandidates, moduleInstallAnchors, pathInstallAnchors } from '../install-anchor.js'

async function makeInstall(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kimi-anchor-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const packages = join(root, 'node_modules', '@deepseek-ai')
  await mkdir(join(packages, 'schemastery'), { recursive: true })
  await writeFile(join(packages, 'schemastery', 'package.json'), '{"name":"@deepseek-ai/schemastery","main":"index.js"}\n')
  await writeFile(join(packages, 'schemastery', 'index.js'), 'module.exports = {}\n')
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

test('moduleInstallAnchors finds the installation through node_modules resolution', async t => {
  const { root } = await makeInstall(t)
  const entry = join(root, 'entry.mjs')
  await writeFile(entry, '')
  const anchors = moduleInstallAnchors(pathToFileURL(entry).href)
  assert.ok(anchors.includes(root))
})

test('pathInstallAnchors follows a dsh executable on PATH', async t => {
  const { root, entry } = await makeInstall(t)
  const bin = join(root, 'bin')
  await mkdir(bin)
  await symlink(entry, join(bin, 'dsh'))
  const envPath = ['/nonexistent', join(root, 'bin')].join(delimiter)
  assert.deepEqual(pathInstallAnchors(envPath), [root])
  assert.deepEqual(pathInstallAnchors(''), [])
})

test('findInstallAnchor works for a direct import without argv or resourcesPath', async t => {
  const { root } = await makeInstall(t)
  const entry = join(root, 'entry.mjs')
  await writeFile(entry, '')
  assert.equal(findInstallAnchor({
    env: {}, argv1: undefined, resourcesPath: null,
    moduleUrl: pathToFileURL(entry).href,
  }), root)
  const bin = join(root, 'bin')
  await mkdir(bin)
  await symlink(join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), join(bin, 'dsh'))
  assert.equal(findInstallAnchor({
    env: { PATH: bin }, argv1: undefined, resourcesPath: null,
    moduleUrl: 'file:///nonexistent.mjs',
  }), root)
})

test('a bare node -e import resolves the installation through dsh on PATH', { skip: process.platform === 'win32' }, async t => {
  const { root, entry } = await makeInstall(t)
  // Enough of schemastery for the module-scope Config chain to evaluate.
  await writeFile(join(root, 'node_modules', '@deepseek-ai', 'schemastery', 'index.js'), [
    "const chain = new Proxy(function () {}, {",
    "  get(_target, prop) { return prop === 'then' ? undefined : chain },",
    "  apply() { return chain },",
    "})",
    'module.exports = chain',
    '',
  ].join('\n'))
  const bin = join(root, 'bin')
  await mkdir(bin)
  await symlink(entry, join(bin, 'dsh'))
  const env = { ...process.env, PATH: bin }
  delete env.DSH_INSTALL_DIR
  const script = [
    'delete process.resourcesPath',
    `import(${JSON.stringify(new URL('../index.js', import.meta.url).href)})`,
    '  .then(module => console.log(typeof module.apply))',
    '  .catch(error => { console.error(error); process.exit(1) })',
  ].join('\n')
  const result = spawnSync(process.execPath, ['-e', script], { env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), 'function')
})
