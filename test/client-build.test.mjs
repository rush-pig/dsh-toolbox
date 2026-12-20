/**
 * 浏览器半成品的轻量构建检查：只看产物形状，不依赖 DOM，也不执行模块体。
 * 运行 `node scripts/build-client.mjs` 之后才有产物。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

test('lib/client.js is the module-loader artifact for dsh-toolbox', () => {
  const artifact = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
  assert.ok(artifact.startsWith('window.__ModuleLoader__.load({'), 'artifact must start with the loader registration')
  assert.ok(artifact.includes('id: "dsh-toolbox",'), 'artifact must carry the module id')
  assert.ok(artifact.includes('factory: (require) => {'), 'artifact must wrap the module body in a factory')
  assert.ok(artifact.trimEnd().endsWith('});'), 'artifact must end with the loader call')
  assert.ok(artifact.includes('toolbox-client'), 'artifact must export the client plugin name')
})
