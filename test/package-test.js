import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'

const require = createRequire(import.meta.url)

describe('package entry', () => {
  it('import() exposes the plugin', async () => {
    const plugin = await import('haraka-plugin-karma')
    assert.equal(typeof plugin.register, 'function')
    assert.equal(typeof plugin.should_we_deny, 'function')
    assert.equal(typeof plugin.check_awards, 'function')
  })

  it('require() returns the same module, as plugin loaders do', async () => {
    const plugin = require('haraka-plugin-karma')
    const esm = await import('haraka-plugin-karma')
    assert.equal(plugin.check_awards, esm.check_awards)
  })

  it('rejects deep imports', async () => {
    await assert.rejects(import('haraka-plugin-karma/config/karma.ini'), {
      code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
    })
  })
})
