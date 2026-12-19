// Client-side launcher tests: the dashboard panel must stay reachable when
// dsh-better-sidebar is not installed (T-020).
import assert from 'node:assert/strict'

let loaded = null
globalThis.window = {
  __ModuleLoader__: {
    load(definition) { loaded = definition },
  },
}

const stateSlots = []
let cursor = 0
const React = {
  Fragment: Symbol('Fragment'),
  createElement(type, props, ...children) {
    return { type, props: props || {}, children }
  },
  useState(initial) {
    const index = cursor++
    if (!(index in stateSlots)) stateSlots[index] = typeof initial === 'function' ? initial() : initial
    const setState = value => {
      stateSlots[index] = typeof value === 'function' ? value(stateSlots[index]) : value
    }
    return [stateSlots[index], setState]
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

function mount({ sidebar = null } = {}) {
  stateSlots.length = 0
  const slots = []
  const ctx = {
    effect(fn) { fn() },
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
  return launcher.component
}

// 1. Without better-sidebar: floating button toggles the in-page overlay panel.
{
  const Launcher = mount()
  let tree = render(Launcher)
  let buttons = findAll(tree, node => node.type === 'button')
  assert.equal(buttons.length, 1, 'only the launcher button is visible before opening')
  assert.equal(buttons[0].props.title, '打开任务流水线')
  buttons[0].props.onClick()
  tree = render(Launcher)
  const dialog = findAll(tree, node => node.props?.role === 'dialog')[0]
  assert.ok(dialog, 'clicking the launcher opens the overlay panel')
  assert.equal(dialog.props['aria-label'], '任务流水线')
  const embedded = findAll(dialog, node => typeof node.type === 'function')[0]
  assert.ok(embedded, 'overlay panel embeds the Dashboard component')
  assert.deepEqual(embedded.props, { scope: {}, visible: true })
  const close = findAll(dialog, node => node.type === 'button' && node.props.title === '关闭')[0]
  assert.ok(close, 'overlay panel has a close button')
  close.props.onClick()
  tree = render(Launcher)
  assert.equal(findAll(tree, node => node.props?.role === 'dialog').length, 0, 'close hides the panel')
}

// 2. With better-sidebar: the tab is registered and the launcher opens it.
{
  const tabs = []
  const opened = []
  const sidebar = {
    registerTab(spec) { tabs.push(spec); return () => {} },
    openTab(arg) { opened.push(arg) },
  }
  const Launcher = mount({ sidebar })
  assert.equal(tabs.length, 1, 'right-sidebar tab is registered when better-sidebar exists')
  assert.equal(tabs[0].id, 'dsh-task-suite:dashboard')
  assert.equal(typeof tabs[0].component, 'function')
  let tree = render(Launcher)
  const button = findAll(tree, node => node.type === 'button')[0]
  button.props.onClick()
  assert.deepEqual(opened, [{ type: 'dsh-task-suite:dashboard' }], 'launcher opens the tab when available')
  tree = render(Launcher)
  assert.equal(findAll(tree, node => node.props?.role === 'dialog').length, 0, 'no overlay when the tab opened')
}

console.log('test-client: 2/2 PASS')
