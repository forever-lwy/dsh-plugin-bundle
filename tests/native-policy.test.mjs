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
