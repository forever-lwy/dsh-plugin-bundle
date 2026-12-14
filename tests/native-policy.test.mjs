import assert from 'node:assert/strict'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import test from 'node:test'
import { canAutoApproveNativeTool } from '../lib/native-policy.js'

function fixture(t) {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), 'agy-policy-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, 'project')
  const outside = join(parent, 'project-other')
  const cwd = join(root, 'src')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(outside)
  const file = join(cwd, 'index.ts')
  const doc = join(outside, 'README.md')
  for (const path of [file, doc]) writeFileSync(path, 'fixture')
  chmodSync(doc, 0o644)
  const policy = { mode: 'workspace-write', workspaceRoot: root }
  function check(name, rawInput, locations) {
    return canAutoApproveNativeTool(policy, name, JSON.stringify({ rawInput, locations }), cwd)
  }
  return { root, cwd, file, doc, outside, check, policy }
}

test('workspace file tools use the ACP cwd and require matching locations', t => {
  const { cwd, file, check, policy } = fixture(t)
  assert.ok(check('read_file', { Path: './index.ts', StartLine: 1, EndLine: 10 }, [{ path: file, line: 1 }]))
  assert.ok(check('read_file', { file_path: file }))
  assert.ok(check('write_file', { TargetFile: '../new/notes.md', CodeContent: 'hello', Overwrite: false }))
  assert.ok(check('write_file', { Path: file, Content: 'hello', Append: true }))
  assert.ok(check('edit_file', { Path: file, Edits: [{ Target: 'a', Replacement: 'b', AllowMultiple: true }] }))
  assert.ok(check('edit_file', { target_file: file, ReplacementChunks: [{ TargetContent: 'a', ReplacementContent: 'b' }] }))
  assert.ok(check('list_dir', { DirectoryPath: cwd }))
  assert.ok(check('find_by_name', { SearchDirectory: '.', Pattern: '*.ts' }))
  assert.ok(check('grep_search', { SearchPath: '.', Query: 'hello', Includes: ['*.ts'] }))
  assert.ok(canAutoApproveNativeTool(policy, 'read_file', JSON.stringify({ rawInput: { Path: file } })))
  assert.equal(canAutoApproveNativeTool(policy, 'write_file', '{"rawInput":{"Path":"index.ts"}}'), false)
})

test('only single ordinary external file reads are eligible', t => {
  const { doc, outside, check } = fixture(t)
  assert.ok(check('read_file', { AbsolutePath: doc }))
  assert.ok(check('read_file', { path: '../../project-other/README.md' }, [{ path: doc }]))
  for (const name of ['write_file', 'edit_file', 'grep_search']) assert.equal(check(name, { Path: doc }), false)
  for (const name of ['list_dir', 'find_by_name', 'grep_search']) assert.equal(check(name, { Path: outside }), false)
  for (const name of ['.env', '.env.local', 'AUTH.json', 'secrets.txt', 'id_rsa', '.ssh/key.txt',
    '.dsh/data.json', 'tokens.csv', 'private.pem', 'app.db', 'settings.yaml', 'backup/data.md']) {
    const file = join(outside, name)
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, 'fixture')
    assert.equal(check('read_file', { Path: file }), false, name)
  }
  assert.equal(check('read_file', { Path: join(outside, 'missing.txt') }), false)
  if (process.platform !== 'win32') {
    chmodSync(doc, 0o600)
    assert.equal(check('read_file', { Path: doc }), false)
  }
})

test('lazy definitions, scratch and offloaded results are scoped to the live account and conversation', t => {
  const { cwd, policy, outside, file } = fixture(t)
  const appDir = join(outside, '.dsh', 'storages', 'account-one', 'agy')
  const acpSessionId = '44444444-1111-2222-3333-444444444444'
  const scope = { appDir, acpSessionId, toolNames: new Set(['skill', 'terminal_open', 'plugin_manager', 'mcp__example__list']) }
  const dir = (...parts) => { const path = join(...parts); mkdirSync(path, { recursive: true }); return path }
  const regular = (base, name) => { const path = join(base, name); writeFileSync(path, 'fixture', { mode: 0o600 }); return path }
  const mcp = dir(appDir, 'mcp', 'dsh')
  const brain = join(appDir, 'brain', acpSessionId)
  const scratch = dir(brain, 'scratch')
  const step = dir(brain, '.system_generated', 'steps', '26')
  const check = (name, Path, live = scope, mode = policy.mode, locations = [{ path: Path }]) =>
    canAutoApproveNativeTool({ ...policy, mode }, name, JSON.stringify({ rawInput: { Path }, locations }), cwd, live)
  const read = (...args) => check('read_file', ...args)
  const script = regular(scratch, 'build_slide21.py')
  const output = regular(step, 'output.txt')
  const image = regular(step, 'media_1.png')
  const skill = regular(mcp, 'skill.json')
  const peer = dir(cwd, 'other-profile', 'agy')
  scope.otherAppDirs = [peer]
  const peerTool = regular(dir(peer, 'mcp', 'dsh'), 'skill.json')
  const peerScript = regular(dir(peer, 'brain', acpSessionId, 'scratch'), 'build_slide21.py')
  assert.equal(read(peerTool), false)
  assert.equal(read(peerScript), false)
  assert.equal(check('write_file', peerScript), false)
  for (const path of [output, image, skill, regular(mcp, 'instructions.md'), regular(mcp, 'terminal_open.json'),
    regular(mcp, 'plugin_manager.json'), regular(mcp, 'mcp__example__list.json')]) {
    assert.ok(read(path), path)
    for (const op of ['write_file', 'edit_file', 'list_dir', 'run_command']) assert.equal(check(op, path), false, path)
  }
  for (const path of [script, output, skill]) {
    for (const mode of ['read-only', 'danger-full-access']) assert.equal(read(path, scope, mode), false)
    assert.equal(read(path, scope, policy.mode, [{ path }, { path: file }]), false)
    assert.equal(read(path, { ...scope, appDir: join(outside, 'account-two', 'agy') }), false)
    assert.equal(read(path, { ...scope, acpSessionId: '../invalid' }), false)
    assert.equal(canAutoApproveNativeTool(policy, 'read_file', JSON.stringify({ rawInput: { Path: path } }), cwd), false)
  }
  assert.ok(read(script))
  assert.ok(check('write_file', script))
  assert.ok(check('edit_file', script))
  assert.ok(check('write_file', join(scratch, 'temp', '中间结果.json')))
  for (const path of [output, script]) assert.equal(read(path, { ...scope, acpSessionId: 'other' }), false)
  for (const path of [scratch, join(scratch, '.env'), join(scratch, '.git', 'config'),
    regular(dir(appDir, 'brain', 'other', 'scratch'), 'x.py'), regular(dir(brain, 'scratch2'), 'x.py'),
    regular(dir(brain, '.system_generated', 'logs'), 'transcript.jsonl'), regular(step, 'notes.txt'),
    regular(step, 'media_0.png.bak'), regular(dir(brain, '.system_generated', 'steps', 'not-a-step'), 'output.txt'),
    regular(mcp, 'removed_tool.json'), regular(dir(appDir, 'mcp', 'other'), 'skill.json'), regular(appDir, 'settings.json'),
    join(scratch, 'script' + sep + '..' + sep + '..' + sep + 'outside'), scratch + sep + '..' + sep + 'scratch' + sep + 'x']) {
    assert.equal(read(path), false, path)
    assert.equal(check('write_file', path), false, path)
  }
  scope.toolNames.delete('skill')
  assert.equal(read(skill), false)
  assert.equal(canAutoApproveNativeTool({ ...policy, workspaceRoot: outside }, 'read_file',
    JSON.stringify({ rawInput: { Path: join(appDir, 'settings.json') } }), cwd, scope), false)
  if (process.platform !== 'win32') {
    const link = join(scratch, 'external.py')
    symlinkSync(file, link)
    symlinkSync(cwd, join(scratch, 'dir'))
    const linkedSchema = join(mcp, 'plugin_link.json')
    scope.toolNames.add('plugin_link')
    symlinkSync(file, linkedSchema)
    const hard = join(step, 'media_4.jpg')
    linkSync(file, hard)
    for (const path of [link, linkedSchema, hard, join(scratch, 'dir', 'new.py')]) {
      assert.equal(read(path), false, path)
      assert.equal(check('write_file', path), false, path)
    }
  }
})

test('commands, other policies, malformed or ambiguous targets go through DSH', t => {
  const { cwd, file, doc, check, policy } = fixture(t)
  const details = JSON.stringify({ rawInput: { Path: file } })
  for (const mode of ['read-only', 'danger-full-access', 'unknown', null]) {
    assert.equal(canAutoApproveNativeTool({ ...policy, mode }, 'read_file', details, cwd), false)
  }
  assert.equal(canAutoApproveNativeTool(undefined, 'read_file', details, cwd), false)
  for (const name of ['run_command', 'manage_task', 'search_web', 'read_url_content', 'generate_image', 'other']) {
    assert.equal(check(name, { Path: file }), false)
  }
  for (const malformed of ['not JSON', '[]', '{}', '{"rawInput":null}', '{"rawInput":"index.ts"}']) {
    assert.equal(canAutoApproveNativeTool(policy, 'read_file', malformed, cwd), false)
  }
  for (const Path of [null, '', ' ', 'file:///tmp/x', '~/x', '$HOME/x', '*.txt', 'f\0o', 'foo\\bar:stream', [file, doc]]) {
    assert.equal(check('write_file', { Path }), false)
  }
  assert.equal(check('edit_file', { Path: file, TargetFile: doc }), false)
  assert.equal(check('edit_file', { Path: file, Edits: [{ Path: doc }] }), false)
  assert.equal(check('read_file', { Path: file, OtherPath: doc }), false)
  assert.equal(check('grep_search', { Path: cwd, FollowSymlinks: true }), false)
  assert.equal(check('find_by_name', { Path: cwd, Includes: ['../*'] }), false)
  assert.equal(check('find_by_name', { Path: cwd, Pattern: '../../*' }), false)
  for (const locations of [[{}], [{ path: file }, { path: doc }], null, { path: file }]) {
    assert.equal(check('write_file', { Path: file }, locations), false)
  }
})

test('links, missing link targets and devices are not auto-approved', { skip: process.platform === 'win32' }, t => {
  const { check, cwd, doc, outside } = fixture(t)
  symlinkSync(doc, join(cwd, 'link.md'))
  symlinkSync(outside, join(cwd, 'dir'))
  symlinkSync(join(outside, 'missing.txt'), join(cwd, 'dangling'))
  linkSync(doc, join(cwd, 'hard.md'))
  for (const Path of ['link.md', 'dir/new/file', 'dir/README.md', 'dangling', 'dangling/new',
    'hard.md', 'dir' + sep + '..' + sep + 'other', '/dev/null', '/proc/self/status']) {
    assert.equal(check('write_file', { Path }), false, Path)
    assert.equal(check('read_file', { Path }), false, Path)
  }
})

test('installed package documentation can be read even when DSH installs it as 0600', t => {
  const { outside, check } = fixture(t)
  const old = process.env.DSH_HOME
  const home = join(outside, '.dsh')
  process.env.DSH_HOME = home
  t.after(() => { if (old === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = old })
  const modules = join(home, 'profiles', 'web', 'node_modules')
  function file(path, content = 'fixture') {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, content, { mode: 0o600 })
    return path
  }
  for (const name of ['@example/dsh-config-example', 'dsh-example']) {
    const pkg = join(modules, name)
    file(join(pkg, 'package.json'), JSON.stringify({ name }))
    for (const doc of ['README.md', 'README.zh-CN.md', 'LICENSE', 'CHANGELOG.md']) {
      const path = file(join(pkg, doc))
      assert.equal(check('read_file', { Path: path, StartLine: 1, EndLine: 20, toolSummary: 'documentation' }, [{ path }]), true)
      assert.equal(check('read_file', { Path: path }, [{ path: join(pkg, '.env') }]), false)
      assert.equal(check('write_file', { Path: path }), false)
      assert.equal(check('edit_file', { Path: path }), false)
    }
    assert.equal(check('list_dir', { Path: pkg }), false)
    for (const doc of ['.env', 'config.json', 'notes.md', 'README.key.md', 'README.md.bak', 'private/README.md']) {
      assert.equal(check('read_file', { Path: file(join(pkg, doc)) }), false, doc)
    }
  }
  for (const path of [
    join(modules, 'not-a-package', 'README.md'), join(home, 'profiles', 'web', 'cordis.patch.yml'),
    join(home, 'sessions', 'README.md'), join(home, 'storages', 'dsh-memory', 'README.md'),
    join(outside, 'another-home', 'profiles', 'web', 'node_modules', 'dsh-example', 'README.md'),
  ]) {
    assert.equal(check('read_file', { Path: file(path), toolSummary: 'Read public README' }), false)
  }
  if (process.platform !== 'win32') {
    const secret = file(join(home, 'private.txt'))
    const linked = join(modules, 'dsh-example', 'README.en.md')
    const hard = join(modules, 'dsh-example', 'README.fr.md')
    symlinkSync(secret, linked)
    linkSync(secret, hard)
    for (const Path of [linked, hard]) assert.equal(check('read_file', { Path }), false)
  }
})
