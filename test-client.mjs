// Client-side launcher tests: the dashboard panel must stay reachable when
// dsh-better-sidebar is not installed (T-020).
import assert from 'node:assert/strict'

let loaded = null
globalThis.window = {
  __ModuleLoader__: {
    load(definition) { loaded = definition },
  },
}

const hookSlots = []
let cursor = 0
const React = {
  Fragment: Symbol('Fragment'),
  createElement(type, props, ...children) {
    return { type, props: props || {}, children }
  },
  useState(initial) {
    const index = cursor++
    if (!(index in hookSlots)) hookSlots[index] = typeof initial === 'function' ? initial() : initial
    const setState = value => {
      hookSlots[index] = typeof value === 'function' ? value(hookSlots[index]) : value
    }
    return [hookSlots[index], setState]
  },
  useRef(initial) {
    const index = cursor++
    if (!(index in hookSlots)) hookSlots[index] = { current: initial }
    return hookSlots[index]
  },
  useEffect() {},
  useMemo(factory) { return factory() },
}

await import('./client.js')
assert.ok(loaded, 'client.js must register a module definition')
assert.equal(loaded.id, 'dsh-task-suite')
const plugin = loaded.factory(name => {
  if (name !== 'react') throw new Error(`unexpected require: ${name}`)
  return React
})

function render(component, props = {}) {
  cursor = 0
  return component(props)
}

function findAll(node, predicate, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (node.children) findAll(node.children, predicate, out)
  return out
}

function dialogOf(tree) {
  return findAll(tree, node => node.props?.role === 'dialog')[0]
}

function mount({ sidebar = null } = {}) {
  hookSlots.length = 0
  const slots = []
  const cleanups = []
  const ctx = {
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') cleanups.push(disposer)
    },
    inject(deps, callback) {
      if (!deps.includes('betterSidebar') || !sidebar) return () => {}
      const disposer = callback({ get: name => (name === 'betterSidebar' ? sidebar : undefined) })
      return typeof disposer === 'function' ? disposer : () => {}
    },
    slots: {
      inject(name, callback) { return callback() },
      register(spec, component) {
        slots.push({ spec, component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  const launcher = slots.find(entry => entry.spec.id === 'dsh-task-suite:launcher')
  assert.ok(launcher, 'launcher must be registered in shell.overlay')
  assert.equal(launcher.spec.name, 'shell.overlay')
  return {
    Launcher: launcher.component,
    slots,
    dispose() { for (const cleanup of cleanups.reverse()) cleanup() },
  }
}

let passed = 0
const test = (name, fn) => {
  fn()
  passed += 1
}

// 1. Without better-sidebar: floating button toggles the in-page overlay panel.
test('no sidebar -> overlay panel', () => {
  const { Launcher } = mount()
  let tree = render(Launcher)
  let buttons = findAll(tree, node => node.type === 'button')
  assert.equal(buttons.length, 1, 'only the launcher button is visible before opening')
  assert.equal(buttons[0].props.title, '打开任务流水线')
  assert.equal(buttons[0].props['aria-haspopup'], 'dialog')
  buttons[0].props.onClick()
  tree = render(Launcher)
  const dialog = dialogOf(tree)
  assert.ok(dialog, 'clicking the launcher opens the overlay panel')
  assert.equal(dialog.props['aria-label'], '任务流水线')
  assert.equal(dialog.props['aria-modal'], 'true')
  const embedded = findAll(dialog, node => typeof node.type === 'function')[0]
  assert.ok(embedded, 'overlay panel embeds the Dashboard component')
  assert.deepEqual(embedded.props, { scope: {}, visible: true })
  const close = findAll(dialog, node => node.type === 'button' && node.props.title === '关闭')[0]
  assert.ok(close, 'overlay panel has a close button')
  assert.equal(close.props.autoFocus, true)
  close.props.onClick()
  tree = render(Launcher)
  assert.equal(dialogOf(tree), undefined, 'close hides the panel')
  const reopened = render(Launcher)
  findAll(reopened, node => node.type === 'button')[0].props.onClick()
  tree = render(Launcher)
  assert.ok(dialogOf(tree), 'launcher reopens the panel')
  findAll(tree, node => node.type === 'button')[0].props.onClick()
  assert.equal(dialogOf(render(Launcher)), undefined, 'launcher toggles the panel closed')
})

// 2. With better-sidebar: the tab is registered and the launcher opens it.
test('sidebar -> right-sidebar tab', () => {
  const tabs = []
  const opened = []
  let disposed = false
  const sidebar = {
    registerTab(spec) { tabs.push(spec); return () => { disposed = true } },
    openTab(arg) { opened.push(arg) },
  }
  const harness = mount({ sidebar })
  assert.equal(tabs.length, 1, 'right-sidebar tab is registered when better-sidebar exists')
  assert.equal(tabs[0].id, 'dsh-task-suite:dashboard')
  assert.equal(typeof tabs[0].component, 'function')
  let tree = render(harness.Launcher)
  const button = findAll(tree, node => node.type === 'button')[0]
  assert.equal(button.props['aria-haspopup'], undefined, 'sidebar mode is not a dialog trigger')
  button.props.onClick()
  assert.deepEqual(opened, [{ type: 'dsh-task-suite:dashboard' }], 'launcher opens the tab when available')
  tree = render(harness.Launcher)
  assert.equal(dialogOf(tree), undefined, 'no overlay when the tab opened')
  harness.dispose()
  assert.equal(disposed, true, 'tab disposer runs when the plugin unloads')
})

// 3. Service present without registerTab: still falls back to the overlay.
test('sidebar without registerTab -> overlay fallback', () => {
  const sidebar = { openTab() { throw new Error('should not be called') } }
  const { Launcher } = mount({ sidebar })
  const tree0 = render(Launcher)
  findAll(tree0, node => node.type === 'button')[0].props.onClick()
  assert.ok(dialogOf(render(Launcher)), 'overlay opens when registerTab is unavailable')
})

// 4. registerTab throws: do not treat the sidebar as a usable host.
test('registerTab throws -> overlay fallback', () => {
  const sidebar = { registerTab() { throw new Error('duplicate tab id') }, openTab() {} }
  const { Launcher } = mount({ sidebar })
  const tree0 = render(Launcher)
  findAll(tree0, node => node.type === 'button')[0].props.onClick()
  assert.ok(dialogOf(render(Launcher)), 'overlay opens instead of a silent no-op')
})

// 5. openTab throws at click time: open the overlay instead of doing nothing.
test('openTab throws -> overlay fallback', () => {
  const sidebar = {
    registerTab() { return () => {} },
    openTab() { throw new Error('tab host unavailable') },
  }
  const { Launcher } = mount({ sidebar })
  const tree0 = render(Launcher)
  findAll(tree0, node => node.type === 'button')[0].props.onClick()
  assert.ok(dialogOf(render(Launcher)), 'overlay opens when openTab throws')
})

console.log(`test-client: ${passed}/5 PASS`)
