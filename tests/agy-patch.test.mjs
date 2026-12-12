import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const script = fileURLToPath(new URL('../tools/agy-patch.py', import.meta.url))

test('Gate 3B verifies both the original and split x86-64 checkpoint layouts', t => {
  // Synthetic functions only. No agy installation or account is needed.
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-B', '-', script], {
    encoding: 'utf8',
    input: String.raw`
import runpy, struct, sys

p = runpy.run_path(sys.argv[1])
funcs = {
    p['FUNC_EXP_CHECKPOINT']: (0, 32),
    p['FUNC_EXP_OVERRIDE']: (32, 64),
    p['FUNC_SELECT_EXP_KEY']: (96, 16),
}
def call(at, target):
    return b'\xe8' + struct.pack('<i', target - at - 5)

def patch(buf):
    return p['patch_gate3b_exp_checkpoint'](buf, funcs, 0x1000, 0, 'x86-64')[0]

legacy = bytearray(112)
legacy[:9] = call(0, 96) + bytes.fromhex('84 c0 75 06')
assert patch(legacy) and legacy[7:9] == b'\x90\x90'
assert not patch(legacy)

split = bytearray(112)
split[:5] = call(0, 32)
split[32:37] = bytes.fromhex('48 89 44 24 50')
split[40:45] = call(40, 96)
split[48:57] = bytes.fromhex('ff d2 0f 1f 00 84 c0 74 0f')
split[72:79] = bytes.fromhex('48 8b 44 24 50 c9 c3')
patched = split.copy()
assert patch(patched) and patched == split[:55] + b'\xeb' + split[56:]
assert not patch(patched)

# Reject wrong callees, ambiguity, the opposite branch and a corrupted
# return target, including when verifying a previously patched copy.
for source in (split, patched):
    for pos, replacement in [(0, call(0, 96)), (6, call(6, 32)), (32, b'\x00'),
                             (40, call(40, 32)), (48, b'\x00'), (55, b'\x75'),
                             (56, b'\x10'), (72, b'\x00')]:
        bad = source.copy()
        bad[pos:pos + len(replacement)] = replacement
        before = bad.copy()
        try:
            patch(bad)
        except p['PatchError']:
            assert bad == before
        else:
            raise AssertionError(f'unexpected match at {pos}')
`,
  })
  if (result.error?.code === 'ENOENT') return t.skip('Python 3 unavailable')
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
})
