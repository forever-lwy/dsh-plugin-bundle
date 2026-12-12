#!/usr/bin/env node
// Compile against the pinned DSH packages, with no dependency on a host checkout.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const checkOnly = process.argv.includes('--check')
const read = file => readFileSync(join(root, file), 'utf8')
const { name } = JSON.parse(read('package.json'))
if (!checkOnly) rmSync(join(root, 'lib'), { recursive: true, force: true })
const tsc = spawnSync(process.execPath, [
  join(root, 'node_modules/typescript/bin/tsc'), '-p', join(root, 'tsconfig.json'),
  ...(checkOnly ? ['--noEmit'] : []),
], { stdio: 'inherit' })
if (tsc.status !== 0) process.exit(tsc.status ?? 1)

const client = read('src/client.js').replace('__DSH_PACKAGE_NAME__', JSON.stringify(name))
const bundle = `;(() => {\n${read('src/model-selection.js')}\n${client}\n})();\n`
new Function(bundle) // Validate the browser bundle even during typecheck.
if (!checkOnly) {
  mkdirSync(join(root, 'lib'), { recursive: true })
  writeFileSync(join(root, 'lib/client.js'), bundle)
}
