import test from 'node:test'
import assert from 'node:assert/strict'
import { createToolboxRoot } from '../src/root.js'

/** 构造一个最小工具定义；marker 用来区分同名实例。 */
function tool(name, marker = name) {
  return { name, marker }
}

/** 构造一个只实现 get/getAll 的来源；tools 可被测试动态修改，调用实时读取。 */
function makeSource(initialTools = []) {
  const calls = { get: [], getAll: [] }
  const source = {
    calls,
    tools: [...initialTools],
    get(name, scope) {
      calls.get.push({ name, scope })
      return source.tools.find((entry) => entry.name === name)
    },
    getAll(scope) {
      calls.getAll.push(scope)
      return source.tools
    },
  }
  return source
}

test('register：own 工具可查可列，disposer 精确且幂等', () => {
  const root = createToolboxRoot({ isHidden: () => false, active: new Set() })
  const a = tool('a')
  const b = tool('b')
  const disposeA = root.register(a)
  const disposeB = root.register(b)

  assert.equal(typeof disposeA, 'function')
  assert.equal(root.get('a'), a)
  assert.equal(root.get('b'), b)
  assert.equal(root.get('missing'), undefined)
  assert.deepEqual(root.getAll(), [a, b])
  assert.deepEqual(root.getAllUnfiltered(), [a, b])

  disposeA()
  assert.equal(root.get('a'), undefined)
  assert.deepEqual(root.getAll(), [b])
  // 重复调用 disposer 无效果，也不影响其他注册。
  disposeA()
  assert.deepEqual(root.getAll(), [b])

  const c = tool('c')
  root.register(c)
  assert.deepEqual(root.getAll(), [b, c])
  disposeB()
  assert.deepEqual(root.getAll(), [c])
  disposeB()
  assert.deepEqual(root.getAll(), [c])
  assert.equal(root.get('b'), undefined)
})

test('同名 own 注册先到先得且不抛错；撤销前序后次位生效', () => {
  const root = createToolboxRoot({ isHidden: () => false, active: new Set() })
  const first = tool('same', 'first')
  const second = tool('same', 'second')
  const firstDispose = root.register(first)
  const secondDispose = root.register(second)

  assert.equal(root.get('same'), first)
  assert.deepEqual(root.getAll(), [first])
  assert.deepEqual(root.getAllUnfiltered(), [first])

  firstDispose()
  assert.equal(root.get('same'), second)
  assert.deepEqual(root.getAll(), [second])
  // 已撤销的第一个 disposer 再调用也影响不到第二个。
  firstDispose()
  assert.equal(root.get('same'), second)

  secondDispose()
  assert.equal(root.get('same'), undefined)
  assert.deepEqual(root.getAll(), [])
  secondDispose()
  assert.deepEqual(root.getAll(), [])
})

test('own 优先于 includes，includes 按加入顺序先到先得，按 name 去重', () => {
  const root = createToolboxRoot({ isHidden: () => false, active: new Set() })
  const ownOther = tool('own_only', 'own')
  const ownShared = tool('shared', 'own')
  const aShared = tool('shared', 'a')
  const aOnly = tool('a_only', 'a')
  const bOnly = tool('b_only', 'b')
  const bShared = tool('shared', 'b')

  root.register(ownOther)
  root.register(ownShared)
  const sourceA = makeSource([aShared, aOnly])
  const sourceB = makeSource([bOnly, bShared])
  root.include(sourceA)
  root.include(sourceB)

  assert.equal(root.get('shared'), ownShared)
  assert.equal(root.get('a_only'), aOnly)
  assert.equal(root.get('b_only'), bOnly)
  assert.equal(root.get('nope'), undefined)
  // own 条目在前，随后按 include 顺序补齐未出现过的名字。
  assert.deepEqual(root.getAllUnfiltered(), [ownOther, ownShared, aOnly, bOnly])

  // scope 原样传给来源。
  const scope = { id: 'agent-1' }
  assert.deepEqual(root.getAllUnfiltered(scope), [ownOther, ownShared, aOnly, bOnly])
  assert.equal(sourceA.calls.getAll.at(-1), scope)
  assert.equal(sourceB.calls.getAll.at(-1), scope)
  assert.equal(root.get('b_only', scope), bOnly)
  assert.ok(sourceA.calls.get.some((call) => call.name === 'b_only' && call.scope === scope))
  assert.ok(sourceB.calls.get.some((call) => call.name === 'b_only' && call.scope === scope))

  // 即使 own 工具在 include 之后才注册，仍然压过来源中的同名工具。
  const lateOwn = tool('a_only', 'own-late')
  root.register(lateOwn)
  assert.equal(root.get('a_only'), lateOwn)
  assert.deepEqual(root.getAllUnfiltered(), [ownOther, ownShared, lateOwn, bOnly])
})

test('get 不过滤隐藏工具；getAll 按 isHidden 与 active 实时过滤', () => {
  const active = new Set()
  const hiddenNames = new Set(['hid_own', 'hid_inc', 'hid_inc2'])
  const seen = []
  const root = createToolboxRoot({
    isHidden: (name) => {
      seen.push(name)
      return hiddenNames.has(name)
    },
    active,
  })

  const visOwn = tool('vis_own')
  const hidOwn = tool('hid_own')
  const hidInc = tool('hid_inc')
  const visInc = tool('vis_inc')
  const hidInc2 = tool('hid_inc2')
  root.register(visOwn)
  root.register(hidOwn)
  const source = makeSource([hidInc, visInc, hidInc2])
  root.include(source)

  // get 可查到隐藏工具，供代理调度；且完全不调用 isHidden。
  assert.equal(root.get('hid_own'), hidOwn)
  assert.equal(root.get('hid_inc'), hidInc)
  assert.equal(seen.length, 0)

  // 未过滤视图不做 isHidden 判断。
  assert.deepEqual(root.getAllUnfiltered(), [visOwn, hidOwn, hidInc, visInc, hidInc2])
  assert.equal(seen.length, 0)

  // 可见工具全部保留，隐藏工具默认过滤。
  assert.deepEqual(root.getAll(), [visOwn, visInc])
  // 每个未过滤条目都会调用一次 isHidden（包括 active 中的隐藏工具与可见工具）。
  assert.deepEqual([...seen].sort(), ['hid_inc', 'hid_inc2', 'hid_own', 'vis_inc', 'vis_own'])
  assert.equal(seen.length, 5)

  // active 是同一个可变 Set：创建后再增删立即生效。
  active.add('hid_own')
  assert.deepEqual(root.getAll(), [visOwn, hidOwn, visInc])
  active.add('hid_inc')
  assert.deepEqual(root.getAll(), [visOwn, hidOwn, hidInc, visInc])
  active.delete('hid_own')
  assert.deepEqual(root.getAll(), [visOwn, hidInc, visInc])
  active.delete('hid_inc')
  active.delete('hid_own')
  assert.deepEqual(root.getAll(), [visOwn, visInc])
  // 激活的是可见工具也无妨。
  active.add('vis_inc')
  assert.deepEqual(root.getAll(), [visOwn, visInc])
  // get 仍然返回隐藏工具。
  assert.equal(root.get('hid_inc2'), hidInc2)
})

test('active 可以是只实现 has 的对象，并且每次都实时读取', () => {
  let activeName = 'none'
  let hasCalls = 0
  const active = {
    has(name) {
      hasCalls += 1
      return name === activeName
    },
  }
  const root = createToolboxRoot({ isHidden: (name) => name.startsWith('hid_'), active })
  const hiddenTool = tool('hid_one')
  const visible = tool('vis')
  root.register(hiddenTool)
  root.register(visible)

  assert.deepEqual(root.getAll(), [visible])
  // 可见工具在 !isHidden(...) 处短路，只有隐藏工具才会查询 active.has。
  assert.ok(hasCalls >= 1)

  activeName = 'hid_one'
  assert.deepEqual(root.getAll(), [hiddenTool, visible])
  activeName = 'none'
  assert.deepEqual(root.getAll(), [visible])
})

test('动态 include：来源新增/删除实时可见，disposer 精确且幂等', () => {
  const root = createToolboxRoot({ isHidden: () => false, active: new Set() })
  const source = makeSource([tool('a')])
  const other = makeSource([tool('b')])
  const removeSource = root.include(source)
  const removeOther = root.include(other)
  assert.equal(typeof removeSource, 'function')
  assert.deepEqual(root.getAll().map((entry) => entry.name), ['a', 'b'])

  // 来源内部新增工具，无需重新 include。
  source.tools.push(tool('c'))
  assert.equal(root.get('c').name, 'c')
  assert.deepEqual(root.getAll().map((entry) => entry.name), ['a', 'c', 'b'])

  // 来源内部删除工具，立即从根里消失。
  source.tools = source.tools.filter((entry) => entry.name !== 'a')
  assert.equal(root.get('a'), undefined)
  assert.deepEqual(root.getAll().map((entry) => entry.name), ['c', 'b'])

  // 撤销第一个 include：只移除该来源，另一个 include 不受影响。
  removeSource()
  assert.equal(root.get('c'), undefined)
  assert.deepEqual(root.getAll().map((entry) => entry.name), ['b'])
  removeSource()
  assert.deepEqual(root.getAll().map((entry) => entry.name), ['b'])

  other.tools.push(tool('d'))
  assert.deepEqual(root.getAll().map((entry) => entry.name), ['b', 'd'])
  removeOther()
  assert.deepEqual(root.getAll(), [])

  // 已撤销的来源再变化不会影响根。
  other.tools.push(tool('late'))
  assert.equal(root.get('late'), undefined)

  // 可以再次 include 同一来源。
  const removeAgain = root.include(source)
  assert.equal(root.get('c').name, 'c')
  removeAgain()
  assert.equal(root.get('c'), undefined)

  // 同一来源重复 include：两个 disposer 各自精确撤销自己那一次。
  const repeatSource = makeSource([tool('r')])
  const removeFirst = root.include(repeatSource)
  const removeSecond = root.include(repeatSource)
  removeFirst()
  assert.equal(root.get('r')?.name, 'r')
  removeSecond()
  assert.equal(root.get('r'), undefined)
  assert.deepEqual(root.getAll(), [])
})

test('多个 include：顺序决定同名优先，撤销前序后由后序接管', () => {
  const root = createToolboxRoot({ isHidden: () => false, active: new Set() })
  const a = tool('dup', 'a')
  const b = tool('dup', 'b')
  const bOnly = tool('b_only', 'b')
  const sourceA = makeSource([a])
  const sourceB = makeSource([b, bOnly])
  const removeA = root.include(sourceA)
  const removeB = root.include(sourceB)

  assert.equal(root.get('dup'), a)
  assert.deepEqual(root.getAllUnfiltered(), [a, bOnly])

  removeA()
  removeA()
  assert.equal(root.get('dup'), b)
  assert.deepEqual(root.getAllUnfiltered(), [b, bOnly])

  removeB()
  assert.equal(root.get('dup'), undefined)
  assert.deepEqual(root.getAllUnfiltered(), [])
  assert.equal(root.getAll().length, 0)
})

test('isHidden 的异常原样抛出，不吞错；get 与未过滤视图不调用 isHidden', () => {
  const boom = new Error('isHidden exploded')
  let hiddenCalls = 0
  const root = createToolboxRoot({
    isHidden: (name) => {
      hiddenCalls += 1
      if (name === 'bad') throw boom
      return false
    },
    active: new Set(),
  })
  const good = tool('good')
  const bad = tool('bad')
  root.register(good)
  root.register(bad)

  assert.equal(root.get('bad'), bad)
  assert.equal(hiddenCalls, 0)
  assert.deepEqual(root.getAllUnfiltered(), [good, bad])
  assert.equal(hiddenCalls, 0)

  // 不能被吞掉，也不能退化成“只返回前面的 good”。
  assert.throws(
    () => root.getAll(),
    (error) => error === boom,
  )
  assert.ok(hiddenCalls > 0)
})

test('来源的异常原样抛出；scope 原样传给来源的 get/getAll', () => {
  const getBoom = new Error('get exploded')
  const listBoom = new Error('getAll exploded')
  const calls = []
  const scope = { agentId: 'a1' }
  const source = {
    get(name, received) {
      calls.push({ method: 'get', name, scope: received })
      if (name === 'explode') throw getBoom
      return undefined
    },
    getAll(received) {
      calls.push({ method: 'getAll', scope: received })
      if (received === scope) throw listBoom
      return []
    },
  }
  const root = createToolboxRoot({ isHidden: () => false, active: new Set() })
  root.include(source)

  assert.equal(root.get('missing', scope), undefined)
  assert.deepEqual(calls[0], { method: 'get', name: 'missing', scope })
  assert.equal(calls[0].scope, scope)

  assert.throws(
    () => root.get('explode', scope),
    (error) => error === getBoom,
  )
  assert.equal(calls.at(-1).scope, scope)

  // 无 scope 时传递 undefined 本身，而不是新建对象。
  assert.deepEqual(root.getAll(), [])
  assert.equal(calls.at(-1).method, 'getAll')
  assert.equal(calls.at(-1).scope, undefined)

  assert.throws(
    () => root.getAllUnfiltered(scope),
    (error) => error === listBoom,
  )
  assert.throws(
    () => root.getAll(scope),
    (error) => error === listBoom,
  )
})

test('getAll 与 getAllUnfiltered 每次返回新数组，修改快照不影响根', () => {
  const root = createToolboxRoot({ isHidden: () => false, active: new Set() })
  root.register(tool('a'))

  const visible = root.getAll()
  visible.length = 0
  visible.push(tool('fake'))

  const unfiltered = root.getAllUnfiltered()
  unfiltered.push(tool('fake2'))

  assert.deepEqual(root.getAll().map((entry) => entry.name), ['a'])
  assert.deepEqual(root.getAllUnfiltered().map((entry) => entry.name), ['a'])
})
