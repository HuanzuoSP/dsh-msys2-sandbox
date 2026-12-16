import assert from 'node:assert/strict'
import test from 'node:test'

test('client bundle registers the Settings page for the preset row', async () => {
  let moduleEntry
  const previousWindow = globalThis.window
  globalThis.window = {
    __ModuleLoader__: {
      load: (entry) => {
        moduleEntry = entry
      },
    },
  }
  try {
    await import('./client.js?client-test')
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }

  assert.equal(moduleEntry?.id, 'dsh-bash-ucrt64')
  const plugin = moduleEntry.factory((name) => {
    assert.equal(name, 'react')
    return { createElement: () => null, useState: () => [null, () => {}], useEffect: () => {} }
  })
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'configForms'])

  let page
  const ctx = {
    locale: {
      bind: () => (key) => key,
      register: () => () => {},
    },
    configForms: {
      get: (namespace) => {
        assert.equal(namespace, 'bash-ucrt64-presets')
        return {
          getSnapshot: () => ({ status: 'loading' }),
          subscribe: () => () => {},
        }
      },
      whileServed: (namespaces, callback) => {
        assert.deepEqual(namespaces, ['bash-ucrt64-presets'])
        return callback(new Set(namespaces))
      },
    },
    slots: {
      inject: (_name, callback) => callback(),
      register: (options, component) => {
        page = { options, component }
        return () => {}
      },
    },
    effect: (callback) => callback(),
  }

  plugin.apply(ctx)
  assert.equal(page.options.name, 'settings.section')
  assert.equal(page.options.id, 'bash-ucrt64')
  assert.equal(page.options.locale, 'dsh-bash-ucrt64')
  const face = page.options.inject()
  assert.equal(typeof face.controller.getSnapshot, 'function')
  assert.equal(typeof face.controller.subscribe, 'function')
  assert.equal(page.options.label(), 'nav')
  assert.equal(typeof page.component, 'function')
})
