import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdtemp, mkdir, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { argvInstallAnchors, findInstallAnchor, installAnchorCandidates, moduleInstallAnchors, pathInstallAnchors } from '../install-anchor.js'

async function makeSchemaRoot(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kimi-anchor-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const schema = join(root, 'node_modules', '@deepseek-ai', 'schemastery')
  await mkdir(schema, { recursive: true })
  await writeFile(join(schema, 'package.json'), '{"name":"@deepseek-ai/schemastery","main":"index.js"}\n')
  // Enough of schemastery for the module-scope Config chain to evaluate.
  await writeFile(join(schema, 'index.js'), [
    "const chain = new Proxy(function () {}, {",
    "  get(_target, prop) { return prop === 'then' ? undefined : chain },",
    "  apply() { return chain },",
    "})",
    'module.exports = chain',
    '',
  ].join('\n'))
  return root
}

async function makeInstall(t) {
  const root = await makeSchemaRoot(t)
  const packages = join(root, 'node_modules', '@deepseek-ai')
  const protocol = join(packages, 'dsh-typert-protocol')
  await mkdir(protocol)
  await writeFile(join(protocol, 'package.json'), '{"type":"module","exports":"./index.js"}\n')
  await writeFile(join(protocol, 'index.js'), 'export class TypertRemoteService {}\nexport class RemoteError extends Error {}\n')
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
  const options = { env: {}, argv1: entry, resourcesPath: null, moduleUrl: 'file:///nonexistent.mjs' }
  const candidates = installAnchorCandidates({
    ...options,
    env: { DSH_INSTALL_DIR: '/env-install' },
    resourcesPath: '/resources',
  })
  assert.deepEqual(candidates, [
    '/env-install',
    root,
    join('/resources', 'app.asar'),
    join('/resources', 'app'),
    join('/resources', 'app.asar/dsh/node_modules/@deepseek-ai/dsh'),
  ])
  assert.deepEqual(installAnchorCandidates(options), [root])
})

test('findInstallAnchor falls back to the CLI entry when DSH_INSTALL_DIR is absent', async t => {
  const { root, entry } = await makeInstall(t)
  assert.equal(findInstallAnchor({ env: {}, argv1: entry, resourcesPath: null }), root)
})

test('a CLI with hoisted dependencies takes precedence over a second installation with a manifest', async t => {
  const cli = await makeInstall(t)
  const other = await makeInstall(t)
  await writeFile(join(other.root, 'package.json'), '{}\n')
  assert.equal(findInstallAnchor({
    env: {}, argv1: cli.entry, resourcesPath: null, moduleUrl: pathToFileURL(other.entry).href,
  }), cli.root)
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
    env: {}, argv1: null, resourcesPath: null,
    moduleUrl: pathToFileURL(entry).href,
  }), root)
  const bin = join(root, 'bin')
  await mkdir(bin)
  await symlink(join(root, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), join(bin, 'dsh'))
  assert.equal(findInstallAnchor({
    env: { PATH: bin }, argv1: null, resourcesPath: null,
    moduleUrl: 'file:///nonexistent.mjs',
  }), root)
})

test('a bare import skips a profile with only schemastery and activates through dsh on PATH', { skip: process.platform === 'win32' }, async t => {
  const { root, entry } = await makeInstall(t)
  const profile = await makeSchemaRoot(t)
  await writeFile(join(profile, 'package.json'), '{}\n')
  const plugin = join(profile, 'node_modules', 'dsh-kimi-coding-models')
  await mkdir(plugin)
  const source = new URL('../', import.meta.url)
  for (const file of await readdir(source)) {
    if (file === 'package.json' || file.endsWith('.js')) await copyFile(new URL(file, source), join(plugin, file))
  }
  const bin = join(root, 'bin')
  await mkdir(bin)
  await symlink(entry, join(bin, 'dsh'))
  const env = { ...process.env, PATH: bin }
  delete env.DSH_INSTALL_DIR
  const script = [
    'delete process.resourcesPath',
    "const { apply } = await import('dsh-kimi-coding-models')",
    'const names = []',
    'await apply({ get() {}, inject() {}, plugin() {}, tools: { register: tool => names.push(tool.name) } }, {})',
    'console.log(JSON.stringify(names.sort()))',
  ].join('\n')
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: profile, env, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), ['kimi_coding_model_settings', 'kimi_coding_models', 'kimi_coding_usage'])
})
