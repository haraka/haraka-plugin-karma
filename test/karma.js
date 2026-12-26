import assert from 'node:assert'
import { after, afterEach, before, beforeEach, describe, it } from 'node:test'

import { Address } from '@haraka/email-address'
import * as constants from '@haraka/constants'
import { makeConnection, makePlugin, stub } from '@haraka/test-fixtures'
import redis from 'redis'

function _set_up() {
  const plugin = makePlugin('karma', { register: false })
  plugin.cfg = { main: {}, asn: {}, redis: {} }
  plugin.deny_hooks = ['connect']
  plugin.tarpit_hooks = ['connect']

  const connection = makeConnection({ withTxn: true, server: { notes: {} } })
  // makeConnection's `server` option lands in 1.7.1; pre-1.7.1 it's a no-op
  // and connection.server is {}. Seed notes explicitly so tests that inject
  // shared state (e.g. notes.redis) work on both versions.
  connection.server.notes ??= {}

  return { plugin, connection }
}

// Reduce repetition in check_result_* tests
function makeAward(overrides = {}) {
  return {
    id: 1,
    award: 2,
    operator: 'equals',
    value: 'test',
    reason: 'testing',
    plugin: 'test',
    ...overrides,
  }
}

describe('karma_init', () => {
  it('load_karma_ini', () => {
    const plugin = makePlugin('karma', { register: false })
    plugin.inherits('haraka-plugin-redis')
    plugin.load_karma_ini()
    assert.ok(plugin.cfg.asn)
    assert.ok(plugin.deny_hooks)
  })

  it('shipped ASN awards match the results check_asn adds', () => {
    const plugin = makePlugin('karma', { register: false })
    plugin.inherits('haraka-plugin-redis')
    plugin.load_karma_ini()
    const emitted = {
      pass: ['asn:history', 'asn:all_good'],
      fail: ['asn:history', 'asn:all_bad'],
    }
    const ids = []
    for (const prop of ['pass', 'fail']) {
      for (const award of plugin.result_awards.karma[prop]) {
        if (!award.value.startsWith('asn')) continue
        assert.ok(
          emitted[prop].includes(award.value),
          `${award.id}: ${award.value}`,
        )
        ids.push(award.id)
      }
    }
    assert.deepEqual(ids.sort(), ['008', '009', '010', '011'])
  })

  it('register installs hook bindings and deny_exclude_plugins defaults', () => {
    const plugin = makePlugin('karma', { register: false })
    plugin.register()
    assert.ok(plugin.deny_exclude_plugins.includes('access'))
    assert.ok(plugin.deny_exclude_plugins.includes('tls'))
    assert.ok(plugin.hooks.init_master.includes('init_redis_plugin'))
    assert.ok(plugin.hooks.connect_init.includes('results_init'))
    assert.ok(plugin.hooks.connect_init.includes('ip_history_from_redis'))
  })

  it('load_karma_ini maps redis.server_ip -> redis.host (back-compat)', () => {
    const plugin = makePlugin('karma', { register: false })
    plugin.inherits('haraka-plugin-redis')
    const orig = plugin.config.get.bind(plugin.config)
    plugin.config.get = (name, ...rest) => {
      const cfg = orig(name, ...rest)
      if (name === 'karma.ini')
        cfg.redis = { server_ip: '10.0.0.1', server_port: '6380' }
      return cfg
    }
    plugin.load_karma_ini()
    assert.equal(plugin.cfg.redis.host, '10.0.0.1')
    assert.equal(plugin.cfg.redis.port, '6380')
  })
})

describe('results_init', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('pre-init has no karma results', () => {
    assert.strictEqual(undefined, connection.results.get('karma'))
  })

  it('empty cfg initializes score', () => {
    plugin.results_init(stub, connection)
    assert.ok(connection.results.get('karma'))
  })

  it('cfg with awards initializes todo', () => {
    plugin.cfg.awards = { test: 1 }
    plugin.results_init(stub, connection)
    const r = connection.results.get('karma')
    assert.ok(r)
    assert.ok(r.todo)
  })

  it('private IP is skipped', () => {
    connection.remote.is_private = true
    plugin.results_init(stub, connection)
    assert.strictEqual(undefined, connection.results.get('karma'))
  })

  it('logs error and skips when already initialized', () => {
    connection.results.add({ name: 'karma' }, { score: 0 })
    let errCalled = false
    connection.logerror = () => {
      errCalled = true
    }
    plugin.results_init(stub, connection)
    assert.ok(errCalled)
  })

  it('disable_karma flag is skipped', () => {
    connection.notes.disable_karma = true
    plugin.results_init(stub, connection)
    assert.strictEqual(undefined, connection.results.get('karma'))
  })

  it('calls next when another plugin already created notes.redis', async () => {
    plugin.result_awards = { dnsbl: {} }
    plugin.cfg.redis = {}
    connection.server.notes.redis = { publish: () => Promise.resolve() }
    connection.notes.redis = { existing: true }
    await new Promise((resolve) => plugin.results_init(resolve, connection))
  })
})

describe('should_we_skip', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('returns false for normal connections', () => {
    assert.strictEqual(false, plugin.should_we_skip(connection))
  })

  it('returns true for private IPs', () => {
    connection.remote.is_private = true
    assert.strictEqual(true, plugin.should_we_skip(connection))
  })

  it('returns true when disable_karma is set', () => {
    connection.notes.disable_karma = true
    assert.strictEqual(true, plugin.should_we_skip(connection))
  })
})

describe('assemble_note_obj', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('returns undefined for missing note', () => {
    assert.strictEqual(
      undefined,
      plugin.assemble_note_obj(connection, 'notes.auth_fails'),
    )
  })

  it('returns value for existing note', () => {
    connection.notes.auth_fails = [1, 2]
    assert.deepStrictEqual(
      [1, 2],
      plugin.assemble_note_obj(connection, 'notes.auth_fails'),
    )
  })

  it('handles phase-prefixed keys (rcpt_to.qmd)', () => {
    connection.notes['rcpt_to.qmd'] = { test: 1 }
    assert.strictEqual(
      1,
      plugin.assemble_note_obj(connection, 'notes.rcpt_to.qmd.test'),
    )
  })
})

describe('hook_deny', () => {
  let plugin, connection
  beforeEach(() => {
    ;({ plugin, connection } = _set_up())
    plugin.rspamdDenyAsns = []
  })

  it('no pi_name resumes connection with OK', () => {
    let rc
    plugin.hook_deny(
      (r) => {
        rc = r
      },
      connection,
      ['', '', '', ''],
    )
    assert.strictEqual(constants.OK, rc)
  })

  it('pi_name=karma passes through', () => {
    let rc
    plugin.hook_deny(
      (r) => {
        rc = r
      },
      connection,
      ['', '', 'karma', ''],
    )
    assert.strictEqual(undefined, rc)
  })

  it('excluded plugin passes through', () => {
    let rc
    plugin.deny_exclude_plugins = ['access']
    plugin.hook_deny(
      (r) => {
        rc = r
      },
      connection,
      ['', '', 'access', ''],
    )
    assert.strictEqual(undefined, rc)
  })

  it("the shipped config passes smtp_forward's split deferral through", () => {
    plugin.inherits('haraka-plugin-redis')
    plugin.load_karma_ini()
    connection.results.add(plugin, { score: 0 })
    const calls = []
    plugin.hook_deny((...args) => calls.push(args), connection, [
      constants.DENYSOFT,
      'Split transaction, retry soon',
      'queue/smtp_forward',
      'defer_split_route',
      null,
      'rcpt_ok',
    ])
    assert.deepEqual(calls, [[]])
    assert.equal(connection.results.get('karma').score, 0)
  })

  it('excluded hook rcpt_to passes through', () => {
    let rc
    plugin.deny_exclude_hooks = ['rcpt_to']
    plugin.hook_deny(
      (r) => {
        rc = r
      },
      connection,
      ['', '', '', '', '', 'rcpt_to'],
    )
    assert.strictEqual(undefined, rc)
  })

  it('excluded hook queue passes through', () => {
    let rc
    plugin.deny_exclude_hooks = ['queue']
    plugin.hook_deny(
      (r) => {
        rc = r
      },
      connection,
      ['', '', '', '', '', 'queue'],
    )
    assert.strictEqual(undefined, rc)
  })

  it('DENYSOFT resumes connection with OK', () => {
    let rc
    plugin.hook_deny(
      (r) => {
        rc = r
      },
      connection,
      [constants.DENYSOFT, '', '', '', '', ''],
    )
    assert.strictEqual(constants.OK, rc)
  })

  it('no connection results resumes with OK', () => {
    let rc
    connection.results = null
    plugin.hook_deny(
      (r) => {
        rc = r
      },
      connection,
      ['', '', '', '', '', ''],
    )
    assert.strictEqual(constants.OK, rc)
  })

  it('intercepted DENYSOFT records deny_rc=DENYSOFT', () => {
    plugin.deny_exclude_plugins = []
    plugin.deny_exclude_hooks = []
    plugin.hook_deny(() => {}, connection, [
      constants.DENYSOFT,
      '',
      'rspamd',
      '',
      '',
      '',
    ])
    assert.strictEqual(
      constants.DENYSOFT,
      connection.results.get('karma').deny_rc,
    )
  })

  it('intercepted DENY records deny_rc=DENY', () => {
    plugin.deny_exclude_plugins = []
    plugin.deny_exclude_hooks = []
    plugin.hook_deny(() => {}, connection, [
      constants.DENY,
      '',
      'someplugin',
      '',
      '',
      '',
    ])
    assert.strictEqual(constants.DENY, connection.results.get('karma').deny_rc)
  })

  it('intercepted DENYSOFTDISCONNECT records deny_rc=DENYSOFT', () => {
    plugin.deny_exclude_plugins = []
    plugin.deny_exclude_hooks = []
    plugin.hook_deny(() => {}, connection, [
      constants.DENYSOFTDISCONNECT,
      '',
      'someplugin',
      '',
      '',
      '',
    ])
    assert.strictEqual(
      constants.DENYSOFT,
      connection.results.get('karma').deny_rc,
    )
  })

  it('intercepted DENYDISCONNECT records deny_rc=DENY', () => {
    plugin.deny_exclude_plugins = []
    plugin.deny_exclude_hooks = []
    plugin.hook_deny(() => {}, connection, [
      constants.DENYDISCONNECT,
      '',
      'someplugin',
      '',
      '',
      '',
    ])
    assert.strictEqual(constants.DENY, connection.results.get('karma').deny_rc)
  })

  it('hard deny is not downgraded by a later soft deny', () => {
    plugin.deny_exclude_plugins = []
    plugin.deny_exclude_hooks = []
    plugin.hook_deny(() => {}, connection, [
      constants.DENY,
      '',
      'someplugin',
      '',
      '',
      '',
    ])
    plugin.hook_deny(() => {}, connection, [
      constants.DENYSOFT,
      '',
      'rspamd',
      '',
      '',
      '',
    ])
    assert.strictEqual(constants.DENY, connection.results.get('karma').deny_rc)
  })

  it('soft deny is upgraded by a later hard deny', () => {
    plugin.deny_exclude_plugins = []
    plugin.deny_exclude_hooks = []
    plugin.hook_deny(() => {}, connection, [
      constants.DENYSOFT,
      '',
      'rspamd',
      '',
      '',
      '',
    ])
    plugin.hook_deny(() => {}, connection, [
      constants.DENY,
      '',
      'someplugin',
      '',
      '',
      '',
    ])
    assert.strictEqual(constants.DENY, connection.results.get('karma').deny_rc)
  })
})

describe('should_rspamd_deny', () => {
  let plugin, connection

  function setupGreylist() {
    ;({ plugin, connection } = _set_up())
    plugin.cfg.rspamd_deny = { spamassassin_score: 5 }
    plugin.rspamdDenyAsns = ['64496']
    connection.results.add({ name: 'asn' }, { asn: 64496 })
    connection.transaction.results.add({ name: 'spamassassin' }, { hits: 7 })
    connection.transaction.results.add({ name: 'rspamd' }, { score: 8 })
  }

  it('returns false when rspamdDenyAsns is not configured', () => {
    ;({ plugin, connection } = _set_up())
    plugin.rspamdDenyAsns = []
    assert.strictEqual(false, plugin.should_rspamd_deny(connection))
  })

  it('returns false when connection ASN is not in the list', () => {
    setupGreylist()
    plugin.rspamdDenyAsns = ['99999'] // different ASN
    assert.strictEqual(false, plugin.should_rspamd_deny(connection))
  })

  it('returns false when connection has no ASN result', () => {
    const { plugin: p, connection: c } = _set_up()
    p.cfg.rspamd_deny = { spamassassin_score: 5 }
    p.rspamdDenyAsns = ['64496']
    // no ASN result added
    assert.strictEqual(false, p.should_rspamd_deny(c))
  })

  it('falls back to geoip result for ASN', () => {
    ;({ plugin, connection } = _set_up())
    plugin.cfg.rspamd_deny = { spamassassin_score: 5 }
    plugin.rspamdDenyAsns = ['64496']
    connection.results.add({ name: 'geoip' }, { asn: 64496 })
    connection.transaction.results.add({ name: 'spamassassin' }, { hits: 7 })
    connection.transaction.results.add({ name: 'rspamd' }, { score: 8 })
    assert.strictEqual(true, plugin.should_rspamd_deny(connection))
  })

  it('returns false when SpamAssassin score is below threshold', () => {
    setupGreylist()
    connection.transaction.results.add({ name: 'spamassassin' }, { hits: 4 })
    assert.strictEqual(false, plugin.should_rspamd_deny(connection))
  })

  it('returns true when SpamAssassin score meets threshold', () => {
    setupGreylist()
    connection.transaction.results.add({ name: 'spamassassin' }, { hits: 5 }) // == threshold
    assert.strictEqual(true, plugin.should_rspamd_deny(connection))
  })

  it('returns false when SpamAssassin result is absent', () => {
    const { plugin: p, connection: c } = _set_up()
    p.cfg.rspamd_deny = { spamassassin_score: 5 }
    p.rspamdDenyAsns = ['64496']
    c.results.add({ name: 'asn' }, { asn: 64496 })
    assert.strictEqual(false, p.should_rspamd_deny(c))
  })

  it('returns true when ASN matches and SA score exceeds threshold', () => {
    setupGreylist()
    assert.strictEqual(true, plugin.should_rspamd_deny(connection))
  })

  it('returns true for image-only spam from Google Groups header is present', () => {
    ;({ plugin, connection } = _set_up())
    plugin.cfg.rspamd_deny = { spamassassin_score: 5 }
    plugin.rspamdDenyAsns = ['15169']
    connection.results.add({ name: 'asn' }, { asn: 15169 })
    connection.transaction.header.add('X-Google-Group-Id', '47959600965')
    connection.transaction.header.add(
      'Content-Type',
      'multipart/related; boundary="0000000000004627ae065116fa7a"',
    )
    assert.strictEqual(true, plugin.should_rspamd_deny(connection))
  })

  it('returns false for multipart/related when ASN is not listed', () => {
    ;({ plugin, connection } = _set_up())
    plugin.cfg.rspamd_deny = { spamassassin_score: 5 }
    plugin.rspamdDenyAsns = ['99999']
    connection.results.add({ name: 'asn' }, { asn: 15169 })
    connection.transaction.header.add(
      'Content-Type',
      'multipart/related; boundary="abc"',
    )
    assert.strictEqual(false, plugin.should_rspamd_deny(connection))
  })
})

describe('hook_deny rspamd greylist', () => {
  let plugin, connection

  function setupGreylistDeny() {
    ;({ plugin, connection } = _set_up())
    plugin.deny_exclude_plugins = []
    plugin.deny_exclude_hooks = []
    plugin.cfg.rspamd_deny = { spamassassin_score: 5 }
    plugin.rspamdDenyAsns = ['64496']
    connection.results.add({ name: 'asn' }, { asn: 64496 })
    connection.transaction.results.add({ name: 'spamassassin' }, { hits: 7 })
  }

  it('rspamd DENYSOFT passes through when all conditions are met', () => {
    setupGreylistDeny()
    let rc
    plugin.hook_deny(
      (r) => {
        rc = r
      },
      connection,
      [constants.DENYSOFT, 'greylist', 'rspamd', '', '', ''],
    )
    assert.strictEqual(undefined, rc)
  })

  it('rspamd DENYSOFT is intercepted when ASN is not in list', () => {
    setupGreylistDeny()
    plugin.rspamdDenyAsns = ['99999']
    let rc
    plugin.hook_deny(
      (r) => {
        rc = r
      },
      connection,
      [constants.DENYSOFT, 'greylist', 'rspamd', '', '', ''],
    )
    assert.strictEqual(constants.OK, rc)
  })
})

describe('get_award_location', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('relaying=false', () => {
    connection.relaying = false
    assert.strictEqual(false, plugin.get_award_location(connection, 'relaying'))
  })

  it('relaying=true', () => {
    connection.relaying = true
    assert.strictEqual(true, plugin.get_award_location(connection, 'relaying'))
  })

  it('undefined note returns undefined', () => {
    assert.strictEqual(
      undefined,
      plugin.get_award_location(connection, 'notes.undef'),
    )
  })

  it('notes.tarpit=2', () => {
    connection.notes = { tarpit: 2 }
    assert.strictEqual(2, plugin.get_award_location(connection, 'notes.tarpit'))
  })

  it('results.geoip', () => {
    connection.results.add('geoip', { country: 'US' })
    assert.strictEqual(
      'US',
      plugin.get_award_location(connection, 'results.geoip').country,
    )
  })

  it('results.karma on connection', () => {
    connection.results.add('karma', { score: -1 })
    assert.strictEqual(
      -1,
      plugin.get_award_location(connection, 'results.karma').score,
    )
  })

  it('results.karma falls back to transaction', () => {
    connection.transaction.results.add('karma', { score: -1 })
    assert.strictEqual(
      -1,
      plugin.get_award_location(connection, 'results.karma').score,
    )
  })

  it('transaction.results with no transaction result returns undefined', () => {
    connection.results.add('karma', { score: -1 })
    assert.strictEqual(
      undefined,
      plugin.get_award_location(connection, 'transaction.results.karma'),
    )
  })

  it('results.auth/auth_base', () => {
    connection.results.add('auth/auth_base', { fail: 'PLAIN' })
    assert.strictEqual(
      'PLAIN',
      plugin.get_award_location(connection, 'results.auth/auth_base').fail[0],
    )
  })

  it('unknown location logs debug', () => {
    let called = false
    connection.logdebug = () => {
      called = true
    }
    plugin.get_award_location(connection, 'foo.bar.baz')
    assert.ok(called)
  })
})

describe('get_award_condition', () => {
  let plugin
  beforeEach(() => ({ plugin } = _set_up()))

  it('extracts condition from key @value syntax', () => {
    assert.strictEqual(
      '4000',
      plugin.get_award_condition('results.geoip.distance@4000', '-1 if gt'),
    )
    assert.strictEqual(
      '4000',
      plugin.get_award_condition(
        'results.geoip.distance@uniq',
        '-1 if gt 4000',
      ),
    )
  })

  it('extracts condition for in operator', () => {
    assert.strictEqual(
      'plain',
      plugin.get_award_condition(
        'results.auth/auth_base.fail@plain',
        '-1 if in',
      ),
    )
  })
})

describe('check_awards', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('returns early with no karma results', () => {
    assert.strictEqual(undefined, plugin.check_awards(connection))
  })

  it('returns early with empty todo', () => {
    connection.results.add('karma', { todo: {} })
    assert.strictEqual(undefined, plugin.check_awards(connection))
  })

  it('gt operator: no award at boundary', () => {
    connection.results.add('karma', {
      todo: { 'results.geoip.distance@4000': '-1 if gt 4000' },
    })
    connection.results.add('geoip', { distance: 4000 })
    plugin.check_awards(connection)
    assert.strictEqual(undefined, connection.results.get('karma').fail?.[0])
  })

  it('gt operator: scores above threshold', () => {
    connection.results.add('karma', {
      todo: { 'results.geoip.distance@4000': '-1 if gt 4000' },
    })
    connection.results.add('geoip', { distance: 4001 })
    plugin.check_awards(connection)
    assert.strictEqual(
      'geoip.distance',
      connection.results.get('karma').fail[0],
    )
  })

  it('in operator: auth failure', () => {
    connection.results.add('karma', {
      todo: { 'results.auth/auth_base.fail@PLAIN': '-1 if in' },
    })
    connection.results.add('auth/auth_base', { fail: 'PLAIN' })
    plugin.check_awards(connection)
    assert.strictEqual(
      'auth/auth_base.fail',
      connection.results.get('karma').fail[0],
    )
  })

  it('in operator: phase-prefixed result', () => {
    connection.results.add('karma', {
      todo: { 'results.rcpt_to.qmd.pass@exist': '1 if in' },
    })
    connection.results.add('rcpt_to.qmd', { pass: 'exist' })
    plugin.check_awards(connection)
    assert.strictEqual('qmd.pass', connection.results.get('karma').pass[0])
  })

  it('equals operator', () => {
    connection.results.add('karma', {
      todo: { 'notes.test@val': '1 if equals val' },
    })
    connection.notes.test = 'val'
    plugin.check_awards(connection)
    assert.strictEqual('test', connection.results.get('karma').pass[0])
  })

  it('gt operator', () => {
    connection.results.add('karma', { todo: { 'notes.test@5': '1 if gt 5' } })
    connection.notes.test = 6
    plugin.check_awards(connection)
    assert.strictEqual('test', connection.results.get('karma').pass[0])
  })

  it('lt operator', () => {
    connection.results.add('karma', { todo: { 'notes.test@5': '1 if lt 5' } })
    connection.notes.test = 4
    plugin.check_awards(connection)
    assert.strictEqual('test', connection.results.get('karma').pass[0])
  })

  it('match operator on string', () => {
    connection.results.add('karma', {
      todo: { 'notes.test@val': '1 if match val' },
    })
    connection.notes.test = 'avalb'
    plugin.check_awards(connection)
    assert.strictEqual('test', connection.results.get('karma').pass[0])
  })

  it('match operator on array match', () => {
    connection.results.add('karma', {
      todo: { 'notes.test@val': '1 if match val' },
    })
    connection.notes.test = ['avalb', 'other']
    plugin.check_awards(connection)
    assert.strictEqual('test', connection.results.get('karma').pass[0])
  })

  it('match operator on array mismatch', () => {
    connection.results.add('karma', {
      todo: { 'notes.test@val': '1 if match val' },
    })
    connection.notes.test = ['other', 'another']
    plugin.check_awards(connection)
    const k = connection.results.get('karma')
    assert.ok(!k.pass || k.pass.length === 0)
  })

  it('length operator gt', () => {
    connection.results.add('karma', {
      todo: { 'notes.test': '1 if length gt 3' },
    })
    connection.notes.test = 'abcd'
    plugin.check_awards(connection)
    assert.strictEqual('test', connection.results.get('karma').pass[0])
  })

  it('length operator lt', () => {
    connection.results.add('karma', {
      todo: { 'notes.test': '1 if length lt 5' },
    })
    connection.notes.test = 'abcd'
    plugin.check_awards(connection)
    assert.strictEqual('test', connection.results.get('karma').pass[0])
  })

  it('length operator equals', () => {
    connection.results.add('karma', {
      todo: { 'notes.test': '1 if length equals 4' },
    })
    connection.notes.test = 'abcd'
    plugin.check_awards(connection)
    assert.strictEqual('test', connection.results.get('karma').pass[0])
  })

  it('length operator unknown logs error', () => {
    let called = false
    connection.logerror = () => {
      called = true
    }
    connection.results.add('karma', {
      todo: { 'notes.test': '1 if length foo 3' },
    })
    connection.notes.test = 'abcd'
    plugin.check_awards(connection)
    assert.ok(called)
  })

  it('in operator with array match', () => {
    connection.results.add('karma', { todo: { 'notes.test@val': '1 if in' } })
    connection.notes.test = ['val', 'other']
    plugin.check_awards(connection)
    assert.strictEqual('test', connection.results.get('karma').pass[0])
  })

  it('in operator mismatch (non-array)', () => {
    connection.results.add('karma', { todo: { 'notes.test@val': '1 if in' } })
    connection.notes.test = 'notval'
    plugin.check_awards(connection)
    const k = connection.results.get('karma')
    assert.ok(!k.pass || k.pass.length === 0)
  })

  it('in operator array mismatch', () => {
    connection.results.add('karma', { todo: { 'notes.test@val': '1 if in' } })
    connection.notes.test = ['other']
    plugin.check_awards(connection)
    const k = connection.results.get('karma')
    assert.ok(!k.pass || k.pass.length === 0)
  })

  it('unknown operator is ignored', () => {
    connection.results.add('karma', { todo: { 'notes.test': '1 if foo bar' } })
    connection.notes.test = 'abcd'
    plugin.check_awards(connection)
    const k = connection.results.get('karma')
    assert.ok(!k.pass || k.pass.length === 0)
  })

  it('truthy note without if/wants condition is awarded', () => {
    connection.results.add('karma', { todo: { 'notes.test': '1' } })
    connection.notes.test = 'something'
    plugin.check_awards(connection)
    assert.strictEqual('test', connection.results.get('karma').pass[0])
  })

  it('in operator reads wants from bits[4] when no @wants in key', () => {
    connection.results.add('karma', {
      todo: { 'notes.test': '1 if in list val' },
    })
    connection.notes.test = ['other', 'val']
    plugin.check_awards(connection)
    assert.strictEqual('test', connection.results.get('karma').pass[0])
  })

  it('falsy note fails truth test', () => {
    connection.results.add('karma', { todo: { 'notes.test': '1' } })
    connection.notes.test = 0
    plugin.check_awards(connection)
    const k = connection.results.get('karma')
    assert.ok(!k.pass || k.pass.length === 0)
  })

  it('wants mismatch is not awarded', () => {
    connection.results.add('karma', { todo: { 'notes.test@val': '1' } })
    connection.notes.test = 'notval'
    plugin.check_awards(connection)
    const k = connection.results.get('karma')
    assert.ok(!k.pass || k.pass.length === 0)
  })
})

describe('apply_award', () => {
  let plugin, connection
  beforeEach(() => {
    ;({ plugin, connection } = _set_up())
    connection.results.add(plugin, { score: 0 })
  })

  it('handles non-numeric award with error log', () => {
    let called = false
    connection.logerror = () => {
      called = true
    }
    plugin.apply_award(connection, 'test', 'NaN')
    assert.ok(called)
  })

  it('trims notes. prefix', () => {
    plugin.apply_award(connection, 'notes.test', 1)
    assert.strictEqual('test', connection.results.get('karma').pass[0])
  })

  it('trims results. prefix', () => {
    plugin.apply_award(connection, 'results.test', 1)
    assert.strictEqual('test', connection.results.get('karma').pass[0])
  })

  it('trims transaction.results. prefix', () => {
    plugin.apply_award(connection, 'transaction.results.test', 1)
    assert.strictEqual('test', connection.results.get('karma').pass[0])
  })

  it('trims rcpt_to. phase prefix', () => {
    plugin.apply_award(connection, 'results.rcpt_to.qmd', 1)
    assert.strictEqual('qmd', connection.results.get('karma').pass[0])
  })

  it('trims mail_from. phase prefix', () => {
    plugin.apply_award(connection, 'results.mail_from.something', 1)
    assert.strictEqual('something', connection.results.get('karma').pass[0])
  })

  it('trims connect. phase prefix', () => {
    plugin.apply_award(connection, 'results.connect.rdns', 1)
    assert.strictEqual('rdns', connection.results.get('karma').pass[0])
  })

  it('trims data. phase prefix', () => {
    plugin.apply_award(connection, 'results.data.headers', -1)
    assert.strictEqual('headers', connection.results.get('karma').fail[0])
  })

  it('negative award goes to fail', () => {
    plugin.apply_award(connection, 'notes.test', -1)
    assert.strictEqual('test', connection.results.get('karma').fail[0])
  })

  it('keeps bare names with no recognized prefix', () => {
    plugin.apply_award(connection, 'bare_key', 1)
    assert.strictEqual('bare_key', connection.results.get('karma').pass[0])
  })
})

describe('check_syntax_RcptTo', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('valid RCPT TO syntax is accepted', () => {
    connection.current_line = 'RCPT TO:<user@example.com>'
    plugin.check_syntax_RcptTo(connection)
    assert.strictEqual(undefined, connection.results.get('karma'))
  })

  it('illegal space in RCPT TO is flagged', () => {
    connection.current_line = 'RCPT TO: <user@example.com>'
    plugin.check_syntax_RcptTo(connection)
    assert.strictEqual(
      'rfc5321.RcptTo',
      connection.results.get('karma').fail[0],
    )
  })
})

describe('apply_tarpit', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('disabled tarpit calls next immediately', async () => {
    await new Promise((resolve) =>
      plugin.apply_tarpit(connection, 'connect', 0, resolve),
    )
  })

  it('tarpit enabled, score=0 skips delay', async () => {
    plugin.cfg.tarpit = { max: 1, delay: 0 }
    await new Promise((resolve) =>
      plugin.apply_tarpit(connection, 'connect', 0, resolve),
    )
  })

  it('tarpit enabled, positive score skips delay', async () => {
    plugin.cfg.tarpit = { max: 1, delay: 0 }
    await new Promise((resolve) =>
      plugin.apply_tarpit(connection, 'connect', 1, resolve),
    )
  })

  it('tarpit enabled, score=-1 delays then calls next', async () => {
    plugin.cfg.tarpit = { max: 1, delay: 0 }
    const before = Date.now()
    await new Promise((resolve) =>
      plugin.apply_tarpit(connection, 'connect', -1, resolve),
    )
    assert.ok(Date.now() >= before)
  })

  it('delay is capped at max', async () => {
    plugin.cfg.tarpit = { max: 1, delay: 0 }
    await new Promise((resolve) =>
      plugin.apply_tarpit(connection, 'connect', -2, resolve),
    )
  })

  it('connection-level score used when score arg is undefined', async () => {
    plugin.cfg.tarpit = { max: 1, delay: 0 }
    connection.results.add(plugin, { score: -2 })
    await new Promise((resolve) =>
      plugin.apply_tarpit(connection, 'connect', -2, resolve),
    )
  })

  it('static delay is used when tarpit.delay is set', async () => {
    plugin.cfg.tarpit = { max: 5, delay: 0.001 } // 1ms static
    const start = Date.now()
    await new Promise((resolve) =>
      plugin.apply_tarpit(connection, 'connect', -1, resolve),
    )
    assert.ok(Date.now() - start < 500) // completed without excessive wait
  })

  it('MSA port routes through tarpit_delay_msa', async () => {
    plugin.cfg.tarpit = { max: 5, max_msa: 2 }
    connection.results.add('karma', { good: 0, bad: 0 })
    connection.local.port = 587
    await new Promise((resolve) =>
      plugin.apply_tarpit(connection, 'ehlo', -3, resolve),
    )
  })

  it('reset_transaction hook is not delayed', async () => {
    plugin.cfg.tarpit = { max: 5, delay: 1 }
    const start = Date.now()
    await new Promise((resolve) =>
      plugin.apply_tarpit(connection, 'reset_transaction', -10, resolve),
    )
    assert.ok(Date.now() - start < 500)
  })

  it('queue hook is not delayed', async () => {
    plugin.cfg.tarpit = { max: 5, delay: 1 }
    const start = Date.now()
    await new Promise((resolve) =>
      plugin.apply_tarpit(connection, 'queue', -10, resolve),
    )
    assert.ok(Date.now() - start < 500)
  })
})

describe('tarpit_delay_msa', () => {
  let plugin, connection
  beforeEach(() => {
    ;({ plugin, connection } = _set_up())
    plugin.cfg.tarpit = { max: 5, max_msa: 2 }
  })

  it('delay is capped at max_msa with no history', () => {
    connection.results.add('karma', { good: 0, bad: 0 })
    const k = connection.results.get('karma')
    assert.strictEqual(2, plugin.tarpit_delay_msa(connection, 3, k))
  })

  it('good history reduces delay', () => {
    connection.results.add('karma', { good: 5, bad: 0 })
    const k = connection.results.get('karma')
    assert.strictEqual(1, plugin.tarpit_delay_msa(connection, 3, k))
  })

  it('positive ASN score reduces delay', () => {
    connection.results.add('karma', { good: 0, bad: 0 })
    connection.results.add('asn', { asn: 1234, asn_score: 10 })
    const k = connection.results.get('karma')
    assert.strictEqual(1, plugin.tarpit_delay_msa(connection, 3, k))
  })
})

describe('should_we_deny', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('no karma results calls next cleanly', async () => {
    const [rc] = await new Promise((resolve) =>
      plugin.should_we_deny((...args) => resolve(args), connection, 'connect'),
    )
    assert.strictEqual(undefined, rc)
  })

  it('undefined score (NaN) resets and calls next', async () => {
    connection.results.add(plugin, { test: 'blah' })
    const [rc] = await new Promise((resolve) =>
      plugin.should_we_deny((...args) => resolve(args), connection, 'connect'),
    )
    assert.strictEqual(undefined, rc)
  })

  it('invalid score string (NaN) resets and calls next', async () => {
    connection.results.add(plugin, { score: 'blah' })
    const [rc] = await new Promise((resolve) =>
      plugin.should_we_deny((...args) => resolve(args), connection, 'connect'),
    )
    assert.strictEqual(undefined, rc)
  })

  it('score above threshold passes through', async () => {
    plugin.cfg.tarpit = { max: 1, delay: 0 }
    connection.results.add(plugin, { score: -1 })
    const [rc] = await new Promise((resolve) =>
      plugin.should_we_deny((...args) => resolve(args), connection, 'connect'),
    )
    assert.strictEqual(undefined, rc)
  })

  it('score below threshold on deny hook issues DENY', async () => {
    plugin.cfg.tarpit = { max: 1, delay: 0 }
    plugin.deny_hooks = ['connect']
    connection.results.add(plugin, { score: -6 })
    const [rc, msg] = await new Promise((resolve) =>
      plugin.should_we_deny((...args) => resolve(args), connection, 'connect'),
    )
    assert.strictEqual(constants.DENY, rc)
    assert.ok(msg)
  })

  it('score below threshold on non-deny hook passes through', async () => {
    plugin.cfg.tarpit = { max: 1, delay: 0 }
    plugin.deny_hooks = ['helo']
    connection.results.add(plugin, { score: -6 })
    const [rc] = await new Promise((resolve) =>
      plugin.should_we_deny((...args) => resolve(args), connection, 'connect'),
    )
    assert.strictEqual(undefined, rc)
  })

  it('custom negative threshold is used when configured', async () => {
    plugin.cfg.tarpit = { max: 1, delay: 0 }
    plugin.cfg.thresholds = { negative: -3 }
    plugin.deny_hooks = ['connect']
    connection.results.add(plugin, { score: -4 })
    const [rc] = await new Promise((resolve) =>
      plugin.should_we_deny((...args) => resolve(args), connection, 'connect'),
    )
    assert.strictEqual(constants.DENY, rc)
  })

  it('custom deny message has score interpolated', async () => {
    plugin.cfg.tarpit = { max: 1, delay: 0 }
    plugin.cfg.deny = { message: 'bad score {score} for {uuid}' }
    plugin.deny_hooks = ['connect']
    connection.results.add(plugin, { score: -6 })
    const [rc, msg] = await new Promise((resolve) =>
      plugin.should_we_deny((...args) => resolve(args), connection, 'connect'),
    )
    assert.strictEqual(constants.DENY, rc)
    assert.ok(msg.includes('-6'))
  })

  it('cached DENYSOFT yields DENYSOFT, not DENY', async () => {
    plugin.cfg.tarpit = { max: 1, delay: 0 }
    plugin.deny_hooks = ['data']
    connection.results.add(plugin, {
      score: -6,
      deny_rc: constants.DENYSOFT,
    })
    const [rc, msg] = await new Promise((resolve) =>
      plugin.should_we_deny((...args) => resolve(args), connection, 'data'),
    )
    assert.strictEqual(constants.DENYSOFT, rc)
    assert.ok(msg)
  })

  it('cached DENY still yields DENY', async () => {
    plugin.cfg.tarpit = { max: 1, delay: 0 }
    plugin.deny_hooks = ['data']
    connection.results.add(plugin, {
      score: -6,
      deny_rc: constants.DENY,
    })
    const [rc] = await new Promise((resolve) =>
      plugin.should_we_deny((...args) => resolve(args), connection, 'data'),
    )
    assert.strictEqual(constants.DENY, rc)
  })

  it('rspamd DENYSOFT intercept then deny hook yields DENYSOFT end-to-end', async () => {
    plugin.cfg.tarpit = { max: 1, delay: 0 }
    plugin.deny_hooks = ['queue']
    plugin.deny_exclude_plugins = []
    plugin.deny_exclude_hooks = []
    plugin.rspamdDenyAsns = []

    // simulate rspamd's intercepted DENYSOFT
    plugin.hook_deny(() => {}, connection, [
      constants.DENYSOFT,
      'Try again later',
      'rspamd',
      '',
      '',
      'data_post',
    ])
    // additional negative score from elsewhere to push below threshold
    connection.results.incr(plugin, { score: -5 })

    const [rc] = await new Promise((resolve) =>
      plugin.should_we_deny((...args) => resolve(args), connection, 'queue'),
    )
    assert.strictEqual(constants.DENYSOFT, rc)
  })
})

describe('result_as_array', () => {
  let plugin
  beforeEach(() => ({ plugin } = _set_up()))

  it('wraps string in array', () => {
    assert.deepStrictEqual(['hello'], plugin.result_as_array('hello'))
  })

  it('wraps number in array', () => {
    assert.deepStrictEqual([42], plugin.result_as_array(42))
  })

  it('wraps boolean in array', () => {
    assert.deepStrictEqual([true], plugin.result_as_array(true))
  })

  it('returns array as-is', () => {
    assert.deepStrictEqual([1, 2, 3], plugin.result_as_array([1, 2, 3]))
  })

  it('converts object values to array', () => {
    assert.deepStrictEqual([1, 2], plugin.result_as_array({ a: 1, b: 2 }))
  })

  it('unknown type calls loginfo and returns value', () => {
    let called = false
    plugin.loginfo = () => {
      called = true
    }
    const result = plugin.result_as_array(undefined)
    assert.ok(called)
    assert.strictEqual(undefined, result)
  })
})

describe('check_result_equal', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('matching value is scored', () => {
    plugin.check_result_equal(
      ['clean'],
      makeAward({ value: 'clean', award: 2 }),
      connection,
    )
    assert.strictEqual(2, connection.results.store.karma.score)
    assert.strictEqual(1, connection.results.store.karma.awards[0])
  })

  it('non-matching value is not scored', () => {
    plugin.check_result_equal(
      ['clean'],
      makeAward({ value: 'dirty' }),
      connection,
    )
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('value "true" matches any truthy element', () => {
    plugin.check_result_equal(
      ['anything'],
      makeAward({ value: 'true', award: 1 }),
      connection,
    )
    assert.strictEqual(1, connection.results.store.karma.score)
  })

  it('value "true" does not match falsy element', () => {
    plugin.check_result_equal(
      [null],
      makeAward({ value: 'true', award: 1 }),
      connection,
    )
    assert.strictEqual(undefined, connection.results.store.karma)
  })
})

describe('check_result_gt', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('value above threshold is scored', () => {
    plugin.check_result_gt(
      [4],
      makeAward({ id: 5, operator: 'gt', value: 3, award: 3 }),
      connection,
    )
    assert.strictEqual(3, connection.results.store.karma.score)
    assert.strictEqual(5, connection.results.store.karma.awards[0])
  })

  it('value at threshold is not scored', () => {
    plugin.check_result_gt(
      [3],
      makeAward({ operator: 'gt', value: 3 }),
      connection,
    )
    assert.strictEqual(undefined, connection.results.store.karma)
  })
})

describe('check_result_lt', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('value below threshold is scored', () => {
    plugin.check_result_lt(
      [4],
      makeAward({ id: 2, operator: 'lt', value: 5, award: 3 }),
      connection,
    )
    assert.strictEqual(3, connection.results.store.karma.score)
    assert.strictEqual(2, connection.results.store.karma.awards[0])
  })

  it('value at threshold is not scored', () => {
    plugin.check_result_lt(
      [4],
      makeAward({ operator: 'lt', value: 3 }),
      connection,
    )
    assert.strictEqual(undefined, connection.results.store.karma)
  })
})

describe('check_result_match', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('matching pattern is scored', () => {
    plugin.check_result_match(
      ['isphishing'],
      makeAward({ value: 'phish', award: 2 }),
      connection,
    )
    assert.strictEqual(2, connection.results.store.karma.score)
  })

  it('non-matching pattern is not scored', () => {
    plugin.check_result_match(
      ['clean'],
      makeAward({ value: 'dirty' }),
      connection,
    )
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('partial FCrDNS match is scored', () => {
    plugin.check_result_match(
      ['mail-yk0-f182.google.com'],
      makeAward({ id: 89, value: 'google.com', award: 2 }),
      connection,
    )
    assert.strictEqual(2, connection.results.store.karma.score)
    assert.strictEqual(89, connection.results.store.karma.awards[0])
  })
})

describe('check_result_length', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  const base = { operator: 'length', reason: 'testing' }

  it('eq match on array length is scored', () => {
    plugin.check_result_length(
      ['a', 'b', 'c'],
      makeAward({ ...base, value: 'eq 3' }),
      connection,
    )
    assert.strictEqual(2, connection.results.store.karma.score)
  })

  it('eq mismatch is not scored', () => {
    plugin.check_result_length(
      ['a', 'b'],
      makeAward({ ...base, value: 'eq 3' }),
      connection,
    )
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('gt match is scored', () => {
    plugin.check_result_length(
      ['a', 'b', 'c', 'd'],
      makeAward({ ...base, value: 'gt 3' }),
      connection,
    )
    assert.strictEqual(2, connection.results.store.karma.score)
  })

  it('gt mismatch (at threshold) is not scored', () => {
    plugin.check_result_length(
      ['a', 'b', 'c'],
      makeAward({ ...base, value: 'gt 3' }),
      connection,
    )
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('lt match is scored', () => {
    plugin.check_result_length(
      ['a', 'b'],
      makeAward({ ...base, value: 'lt 3' }),
      connection,
    )
    assert.strictEqual(2, connection.results.store.karma.score)
  })

  it('lt mismatch (at threshold) is not scored', () => {
    plugin.check_result_length(
      ['a', 'b', 'c'],
      makeAward({ ...base, value: 'lt 3' }),
      connection,
    )
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('gt 0 fires when a single value is present', () => {
    plugin.check_result_length(
      ['dnsbl.sorbs.net'],
      makeAward({ ...base, value: 'gt 0' }),
      connection,
    )
    assert.strictEqual(2, connection.results.store.karma.score)
  })

  it('invalid operator is recorded as error', () => {
    plugin.check_result_length(
      ['a'],
      makeAward({ ...base, value: 'invalid 3' }),
      connection,
    )
    assert.ok(connection.results.store.karma?.err?.length > 0)
  })
})

describe('check_result_exists', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('non-empty result is scored', () => {
    plugin.check_result_exists(
      ['3'],
      makeAward({ operator: 'exists', value: 'any' }),
      connection,
    )
    assert.strictEqual(2, connection.results.store.karma.score)
  })

  it('empty result is not scored', () => {
    plugin.check_result_exists(
      [],
      makeAward({ operator: 'exists', value: '' }),
      connection,
    )
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('invalid operator is recorded as error', () => {
    plugin.check_result_exists(
      ['item'],
      makeAward({ operator: 'exists', value: 'invalid' }),
      connection,
    )
    assert.ok(connection.results.store.karma?.err?.length > 0)
  })
})

describe('check_result_asn', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('returns early when no asn_awards configured', () => {
    plugin.check_result_asn('1234', connection)
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('returns early when ASN not in asn_awards', () => {
    plugin.cfg.asn_awards = { 5678: -2 }
    plugin.check_result_asn('1234', connection)
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('scores matching ASN', () => {
    plugin.cfg.asn_awards = { 1234: -3 }
    connection.results.add(plugin, { score: 0 })
    plugin.check_result_asn('1234', connection)
    assert.strictEqual(-3, connection.results.store.karma.score)
    assert.ok(connection.results.store.karma.fail.includes('asn_awards'))
  })
})

describe('preparse_result_awards', () => {
  let plugin
  beforeEach(() => ({ plugin } = _set_up()))

  it('organizes awards by plugin and property', () => {
    plugin.cfg.result_awards = {
      1: 'geoip | country | equals | CN | -2 | spam country | 0',
      2: 'geoip | distance | gt | 4000 | -1 | too far | 0',
    }
    plugin.preparse_result_awards()
    assert.ok(plugin.result_awards.geoip)
    assert.ok(plugin.result_awards.geoip.country)
    assert.strictEqual(1, plugin.result_awards.geoip.country.length)
    assert.strictEqual('equals', plugin.result_awards.geoip.country[0].operator)
    assert.ok(plugin.result_awards.geoip.distance)
    assert.strictEqual('gt', plugin.result_awards.geoip.distance[0].operator)
  })

  it('stores originating plugin name on each award', () => {
    plugin.cfg.result_awards = {
      1: 'auth | fail | equals | true | -1 | bad auth | 0',
    }
    plugin.preparse_result_awards()
    assert.strictEqual('auth', plugin.result_awards.auth.fail[0].plugin)
  })
})

describe('check_result', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('geoip country is scored', () => {
    plugin.cfg.result_awards = { 1: 'geoip | country | equals | CN | 2' }
    plugin.preparse_result_awards()
    connection.results.add({ name: 'geoip' }, { country: 'CN' })
    plugin.check_result(
      connection,
      '{"plugin":"geoip","result":{"country":"CN"}}',
    )
    assert.strictEqual(2, connection.results.store.karma.score)
    assert.strictEqual('1', connection.results.store.karma.awards[0])
  })

  it('dnsbl listing is scored', () => {
    plugin.cfg.result_awards = {
      2: 'dnsbl | fail | equals | dnsbl.sorbs.net | -5',
    }
    plugin.preparse_result_awards()
    connection.results.add({ name: 'dnsbl' }, { fail: 'dnsbl.sorbs.net' })
    plugin.check_result(
      connection,
      '{"plugin":"dnsbl","result":{"fail":"dnsbl.sorbs.net"}}',
    )
    assert.strictEqual(-5, connection.results.store.karma.score)
  })

  it("core's invalid HELO result is scored by the shipped config", () => {
    plugin.cfg = plugin.config.get('karma.ini')
    plugin.preparse_result_awards()
    plugin.check_result(
      connection,
      '{"plugin":"helo","result":{"fail":"invalid_host"}}',
    )
    assert.strictEqual(-2, connection.results.store.karma.score)
    assert.strictEqual('136', connection.results.store.karma.awards[0])
  })

  it('emit key is skipped', () => {
    plugin.result_awards = {}
    plugin.check_result(
      connection,
      '{"plugin":"testplugin","result":{"emit":true}}',
    )
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('unknown plugin is skipped', () => {
    plugin.result_awards = {}
    plugin.check_result(
      connection,
      '{"plugin":"unknown","result":{"pass":"test"}}',
    )
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('match operator is dispatched', () => {
    plugin.cfg.result_awards = { 3: 'dnsbl | fail | match | sorbs | -3' }
    plugin.preparse_result_awards()
    plugin.check_result(
      connection,
      '{"plugin":"dnsbl","result":{"fail":"dnsbl.sorbs.net"}}',
    )
    assert.strictEqual(-3, connection.results.store.karma.score)
  })

  it('lt operator is dispatched', () => {
    plugin.cfg.result_awards = { 4: 'geoip | distance | lt | 1000 | 1' }
    plugin.preparse_result_awards()
    plugin.check_result(
      connection,
      '{"plugin":"geoip","result":{"distance":500}}',
    )
    assert.strictEqual(1, connection.results.store.karma.score)
  })

  it('gt operator is dispatched', () => {
    plugin.cfg.result_awards = { 5: 'geoip | distance | gt | 3000 | -1' }
    plugin.preparse_result_awards()
    plugin.check_result(
      connection,
      '{"plugin":"geoip","result":{"distance":5000}}',
    )
    assert.strictEqual(-1, connection.results.store.karma.score)
  })

  it('length operator is dispatched', () => {
    plugin.cfg.result_awards = { 6: 'dnsbl | fail | length | gt 0 | -2' }
    plugin.preparse_result_awards()
    plugin.check_result(
      connection,
      '{"plugin":"dnsbl","result":{"fail":"dnsbl.sorbs.net"}}',
    )
    assert.strictEqual(-2, connection.results.store.karma.score)
  })

  it('empty object result is skipped', () => {
    plugin.cfg.result_awards = { 1: 'geoip | country | equals | CN | 2' }
    plugin.preparse_result_awards()
    plugin.check_result(
      connection,
      '{"plugin":"geoip","result":{"country":{}}}',
    )
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('empty string result is skipped', () => {
    plugin.cfg.result_awards = { 1: 'geoip | country | equals | CN | 2' }
    plugin.preparse_result_awards()
    plugin.check_result(
      connection,
      '{"plugin":"geoip","result":{"country":""}}',
    )
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('empty array result is skipped', () => {
    plugin.cfg.result_awards = { 1: 'geoip | fail | equals | CN | 2' }
    plugin.preparse_result_awards()
    plugin.check_result(connection, '{"plugin":"geoip","result":{"fail":[]}}')
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('asn result is routed to check_result_asn', () => {
    let called = false
    plugin.check_result_asn = () => {
      called = true
    }
    plugin.result_awards = {}
    plugin.check_result(
      connection,
      '{"plugin":"geoip","result":{"asn":"1234"}}',
    )
    assert.ok(called)
  })

  it('malformed JSON does not throw', () => {
    plugin.result_awards = {}
    let errLogged = false
    connection.logerror = () => {
      errLogged = true
    }
    assert.doesNotThrow(() => plugin.check_result(connection, 'not json {{{'))
    assert.ok(errLogged)
  })

  it('non-object payload is ignored', () => {
    plugin.result_awards = {}
    assert.doesNotThrow(() => plugin.check_result(connection, '"a string"'))
    assert.doesNotThrow(() => plugin.check_result(connection, 'null'))
    assert.doesNotThrow(() => plugin.check_result(connection, '42'))
  })

  it('payload missing plugin field is ignored', () => {
    plugin.result_awards = {}
    assert.doesNotThrow(() =>
      plugin.check_result(connection, '{"result":{"fail":"x"}}'),
    )
  })

  it('invalid regex in award does not throw', () => {
    plugin.cfg.result_awards = { 1: 'dnsbl | fail | match | [unclosed | -1' }
    plugin.preparse_result_awards()
    assert.doesNotThrow(() =>
      plugin.check_result(
        connection,
        '{"plugin":"dnsbl","result":{"fail":"x"}}',
      ),
    )
    assert.ok(connection.results.store.karma?.err?.length > 0)
  })

  it('repeated auth-plugin events are scored more than once', () => {
    plugin.cfg.result_awards = { 1: 'auth | fail | equals | true | -1' }
    plugin.preparse_result_awards()
    const payload = '{"plugin":"auth","result":{"fail":true}}'
    plugin.check_result(connection, payload)
    plugin.check_result(connection, payload)
    assert.strictEqual(-2, connection.results.store.karma.score)
  })
})

describe('check_spammy_tld', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('.top TLD is scored', () => {
    plugin.cfg.spammy_tlds = { top: -3 }
    plugin.check_spammy_tld(
      new Address('spamy@er7diogt.rrnsale.top'),
      connection,
    )
    assert.strictEqual(-3, connection.results.store.karma.score)
    assert.strictEqual('spammy.TLD', connection.results.store.karma.fail[0])
  })

  it('.rocks TLD is scored', () => {
    plugin.cfg.spammy_tlds = { rocks: '-2' }
    plugin.check_spammy_tld(new Address('spamy@foo.rocks'), connection)
    assert.strictEqual(-2, connection.results.store.karma.score)
  })

  it('null sender (bounce) is skipped', () => {
    plugin.cfg.spammy_tlds = { top: -3 }
    plugin.check_spammy_tld(new Address('<>'), connection)
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('non-spammy TLD is not scored', () => {
    plugin.cfg.spammy_tlds = { top: -3 }
    plugin.check_spammy_tld(new Address('user@example.com'), connection)
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('sa.com suffix matches *.sa.com sender', () => {
    plugin.cfg.spammy_tlds = { 'sa.com': -3 }
    plugin.check_spammy_tld(new Address('spam@phish.sa.com'), connection)
    assert.strictEqual(-3, connection.results.store.karma.score)
    assert.strictEqual('spammy.TLD', connection.results.store.karma.fail[0])
  })

  it('deep subdomain matches sa.com suffix', () => {
    plugin.cfg.spammy_tlds = { 'sa.com': -3 }
    plugin.check_spammy_tld(new Address('spam@a.b.sa.com'), connection)
    assert.strictEqual(-3, connection.results.store.karma.score)
  })

  it('most-specific suffix wins over broader TLD', () => {
    plugin.cfg.spammy_tlds = { 'sa.com': -3, com: -1 }
    plugin.check_spammy_tld(new Address('spam@phish.sa.com'), connection)
    assert.strictEqual(-3, connection.results.store.karma.score)
  })

  it('sa.com suffix does not match unrelated .com sender', () => {
    plugin.cfg.spammy_tlds = { 'sa.com': -3 }
    plugin.check_spammy_tld(new Address('user@example.com'), connection)
    assert.strictEqual(undefined, connection.results.store.karma)
  })
})

describe('tls', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('unconfigured TLS does nothing', async () => {
    connection.tls.enabled = true
    connection.current_line = 'MAIL FROM:<foo@test.com>'
    await new Promise((resolve) =>
      plugin.hook_mail(resolve, connection, [new Address('foo@test.com')]),
    )
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('enabled TLS is scored positively', async () => {
    plugin.cfg.tls = { set: 2, unset: -4 }
    connection.tls.enabled = true
    connection.current_line = 'MAIL FROM:<foo@test.com>'
    await new Promise((resolve) =>
      plugin.hook_mail(resolve, connection, [new Address('foo@test.com')]),
    )
    assert.strictEqual(2, connection.results.store.karma.score)
  })

  it('disabled TLS is scored negatively', async () => {
    plugin.cfg.tls = { set: 2, unset: -4 }
    connection.tls.enabled = false
    connection.current_line = 'MAIL FROM:<foo@test.com>'
    await new Promise((resolve) =>
      plugin.hook_mail(resolve, connection, [new Address('foo@test.com')]),
    )
    assert.strictEqual(-4, connection.results.store.karma.score)
  })
})

describe('skipping hooks', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('notes.disable_karma skips all hooks', (t, done) => {
    connection.notes.disable_karma = true
    function next(rc) {
      assert.strictEqual(undefined, rc)
    }
    function last(rc) {
      assert.strictEqual(undefined, rc)
      done()
    }

    plugin.hook_deny(next, connection)
    plugin.hook_connect(next, connection)
    plugin.hook_ehlo(next, connection)
    plugin.hook_vrfy(next, connection)
    plugin.hook_noop(next, connection)
    plugin.hook_data(next, connection)
    plugin.hook_queue(next, connection)
    plugin.hook_queue_outbound(next, connection)
    plugin.hook_reset_transaction(next, connection)
    plugin.hook_unrecognized_command(last, connection, ['foo'])
  })

  it('private IP skips all hooks', (t, done) => {
    connection.remote.is_private = true
    function next(rc) {
      assert.strictEqual(undefined, rc)
    }
    function last(rc) {
      assert.strictEqual(undefined, rc)
      done()
    }

    plugin.hook_deny(next, connection)
    plugin.hook_connect(next, connection)
    plugin.hook_ehlo(next, connection)
    plugin.hook_vrfy(next, connection)
    plugin.hook_noop(next, connection)
    plugin.hook_data(next, connection)
    plugin.hook_queue(next, connection)
    plugin.hook_queue_outbound(next, connection)
    plugin.hook_reset_transaction(next, connection)
    plugin.hook_unrecognized_command(last, connection, ['foo'])
  })
})

describe('hook_connect', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('calls should_we_deny', async () => {
    const [rc] = await new Promise((resolve) =>
      plugin.hook_connect((...args) => resolve(args), connection),
    )
    assert.strictEqual(undefined, rc)
  })

  it('calls check_asn when ASN key is present', () => {
    let called = false
    plugin.check_asn = () => {
      called = true
    }
    plugin.cfg.asn = { enable: true }
    connection.results.add('asn', { asn: 1234 })
    plugin.hook_connect(stub, connection)
    assert.ok(called)
  })
})

describe('hook_mail', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('invalid MAIL FROM syntax is flagged', async () => {
    connection.current_line = 'MAIL FROM: <user@example.com>'
    await new Promise((resolve) =>
      plugin.hook_mail(resolve, connection, [
        new Address('<user@example.com>'),
      ]),
    )
    assert.strictEqual(
      'rfc5321.MailFrom',
      connection.results.get('karma').fail[0],
    )
  })

  it('valid MAIL FROM syntax is accepted', async () => {
    connection.current_line = 'MAIL FROM:<user@example.com>'
    await new Promise((resolve) =>
      plugin.hook_mail(resolve, connection, [
        new Address('<user@example.com>'),
      ]),
    )
    assert.strictEqual(undefined, connection.results.get('karma'))
  })
})

describe('rcpt_unclaimed', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('matching from/rcpt user is flagged', async () => {
    connection.transaction.mail_from = new Address('<user@example.com>')
    connection.current_line = 'RCPT TO:<user@other.com>'
    await new Promise((resolve) =>
      plugin.rcpt_unclaimed(resolve, connection, [
        new Address('<user@other.com>'),
      ]),
    )
    assert.ok(connection.results.get('karma').fail.includes('env_user_match'))
  })

  it('flags the recipient as unclaimed', async () => {
    connection.current_line = 'RCPT TO:<user@other.com>'
    await new Promise((resolve) =>
      plugin.rcpt_unclaimed(resolve, connection, [
        new Address('<user@other.com>'),
      ]),
    )
    assert.ok(connection.results.get('karma').fail.includes('rcpt_to'))
  })

  it('is not auto-registered as a hook_ method', () => {
    assert.strictEqual(plugin.hook_rcpt, undefined)
  })
})

describe('hook_rcpt_ok', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('matching from/rcpt user is flagged', async () => {
    connection.transaction.mail_from = new Address('<user@example.com>')
    connection.current_line = 'RCPT TO:<user@other.com>'
    await new Promise((resolve) =>
      plugin.hook_rcpt_ok(resolve, connection, new Address('<user@other.com>')),
    )
    assert.ok(connection.results.get('karma').fail.includes('env_user_match'))
  })
})

describe('hook_queue_outbound', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('calls should_we_deny', async () => {
    const [rc] = await new Promise((resolve) =>
      plugin.hook_queue_outbound((...args) => resolve(args), connection),
    )
    assert.strictEqual(undefined, rc)
  })
})

describe('hook_unrecognized_command', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('STARTTLS is passed through without penalty', () => {
    let rc
    plugin.hook_unrecognized_command(
      (r) => {
        rc = r
      },
      connection,
      ['STARTTLS'],
    )
    assert.strictEqual(undefined, rc)
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('authenticating connection is passed through', () => {
    connection.notes.authenticating = true
    let rc
    plugin.hook_unrecognized_command(
      (r) => {
        rc = r
      },
      connection,
      ['AUTH'],
    )
    assert.strictEqual(undefined, rc)
  })

  it('AUTH with an offered method is passed through', () => {
    connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
    let rc
    plugin.hook_unrecognized_command(
      (r) => {
        rc = r
      },
      connection,
      ['auth', 'plain AHVzZXIAcGFzcw=='],
    )
    assert.strictEqual(undefined, rc)
    assert.strictEqual(undefined, connection.results.store.karma)
  })

  it('AUTH with a method not offered is penalized without credentials', () => {
    connection.results.add(plugin, { score: 0 })
    connection.notes.allowed_auth_methods = ['LOGIN']
    plugin.hook_unrecognized_command(stub, connection, [
      'AUTH',
      'PLAIN AHVzZXIAcGFzcw==',
    ])
    assert.strictEqual(-1, connection.results.get('karma').score)
    assert.deepStrictEqual(connection.results.get('karma').fail, [
      'cmd:(AUTH,PLAIN)',
    ])
  })

  it('AUTH without a method is penalized', () => {
    connection.results.add(plugin, { score: 0 })
    plugin.hook_unrecognized_command(stub, connection, ['AUTH'])
    assert.strictEqual(-1, connection.results.get('karma').score)
    assert.deepStrictEqual(connection.results.get('karma').fail, [
      'cmd:(AUTH,)',
    ])
  })

  it('unknown command is penalized', () => {
    connection.results.add(plugin, { score: 0 })
    plugin.hook_unrecognized_command(stub, connection, ['FROBBLE'])
    assert.strictEqual(-1, connection.results.get('karma').score)
    assert.ok(
      connection.results.get('karma').fail.some((f) => f.includes('FROBBLE')),
    )
  })
})

describe('hook_data_post', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  it('skips private IP', async () => {
    connection.remote.is_private = true
    const [rc] = await new Promise((resolve) =>
      plugin.hook_data_post((...args) => resolve(args), connection),
    )
    assert.strictEqual(undefined, rc)
  })

  it('adds X-Haraka-Karma header and calls should_we_deny', async () => {
    connection.results.add(plugin, { score: 1 })
    const [rc] = await new Promise((resolve) =>
      plugin.hook_data_post((...args) => resolve(args), connection),
    )
    assert.strictEqual(undefined, rc)
    assert.ok(connection.transaction.header.get('X-Haraka-Karma'))
  })
})

describe('increment', () => {
  let plugin, connection
  beforeEach(() => {
    ;({ plugin, connection } = _set_up())
    plugin.db = { hIncrBy: () => {} }
  })

  it('calls hIncrBy for IP key', async () => {
    let called = 0
    plugin.db.hIncrBy = () => {
      called++
    }
    await plugin.increment(connection, 'good', 1)
    assert.strictEqual(1, called)
  })

  it('also increments ASN key when configured', async () => {
    let called = 0
    plugin.db.hIncrBy = () => {
      called++
    }
    plugin.cfg.asn = { enable: true }
    connection.results.add('asn', { asn: 1234 })
    await plugin.increment(connection, 'good', 1)
    assert.strictEqual(2, called)
  })

  it('does nothing when db is unavailable', async () => {
    plugin.db = null
    await plugin.increment(connection, 'good', 1) // must not throw
  })
})

describe('hook_disconnect', () => {
  let plugin, connection
  beforeEach(() => {
    ;({ plugin, connection } = _set_up())
    plugin.db = { hIncrBy: () => {} }
    plugin.redis_unsubscribe = () => {}
  })

  it('skips private IP', async () => {
    connection.remote.is_private = true
    const [rc] = await new Promise((resolve) =>
      plugin.hook_disconnect((...args) => resolve(args), connection),
    )
    assert.strictEqual(undefined, rc)
  })

  it('increments good for positive score', async () => {
    connection.results.add(plugin, { score: 5 })
    plugin.cfg.thresholds = { positive: 3 }
    let called = 0
    plugin.db.hIncrBy = () => {
      called++
    }
    await new Promise((resolve) => plugin.hook_disconnect(resolve, connection))
    assert.strictEqual(1, called)
  })

  it('increments bad for negative score', async () => {
    connection.results.add(plugin, { score: -1 })
    plugin.cfg.thresholds = { positive: 3 }
    let called = 0
    plugin.db.hIncrBy = () => {
      called++
    }
    await new Promise((resolve) => plugin.hook_disconnect(resolve, connection))
    assert.strictEqual(1, called)
  })

  it('logs error for missing karma results', async () => {
    await new Promise((resolve) => plugin.hook_disconnect(resolve, connection))
    assert.strictEqual(
      'karma results missing',
      connection.results.get('karma').err[0],
    )
  })

  it('no thresholds logs no action', async () => {
    connection.results.add(plugin, { score: 1 })
    plugin.cfg.thresholds = undefined
    await new Promise((resolve) => plugin.hook_disconnect(resolve, connection))
    assert.strictEqual('no action', connection.results.get('karma').msg[0])
  })
})

describe('check_asn', () => {
  let plugin, connection
  beforeEach(() => {
    ;({ plugin, connection } = _set_up())
    plugin.db = {
      hGetAll: () => Promise.resolve({}),
      hIncrBy: () => {},
    }
    plugin.init_asn = () => {}
  })

  it('inits ASN when no history', async () => {
    let called = false
    plugin.init_asn = () => {
      called = true
    }
    plugin.check_asn(connection, 'as1234')
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.ok(called)
  })

  it('applies positive ASN score from history', async () => {
    plugin.db.hGetAll = () => Promise.resolve({ good: 10, bad: 0 })
    plugin.check_asn(connection, 'as1234')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const r = connection.results.get('karma')
    assert.strictEqual(10, r.asn_score)
    assert.ok(r.pass.includes('asn:history'))
  })

  it('applies all_good pass for good history', async () => {
    plugin.db.hGetAll = () => Promise.resolve({ good: 10, bad: 0 })
    plugin.check_asn(connection, 'as1234')
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.ok(connection.results.get('karma').pass.includes('asn:all_good'))
  })

  it('applies negative ASN score and all_bad for bad history', async () => {
    plugin.db.hGetAll = () => Promise.resolve({ good: 0, bad: 10 })
    plugin.check_asn(connection, 'as1234')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const r = connection.results.get('karma')
    assert.strictEqual(-10, r.asn_score)
    assert.ok(r.fail.includes('asn:history'))
    assert.ok(r.fail.includes('asn:all_bad'))
  })

  it('handles Redis error gracefully', async () => {
    plugin.db.hGetAll = () => Promise.reject(new Error('redis error'))
    plugin.check_asn(connection, 'as1234')
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.ok(connection.results.get('karma').err)
  })
})

describe('redis helpers', () => {
  let plugin, connection, db

  before(async () => {
    db = redis.createClient()
    await db.connect()
  })

  after(async () => {
    await db.quit()
  })

  beforeEach(() => {
    ;({ plugin, connection } = _set_up())
    plugin.db = db
  })

  afterEach(async () => {
    await db.del('karma|test_init_ip', 'as9999')
  })

  it('init_ip writes hash and sets expiry', async () => {
    await plugin.init_ip('karma|test_init_ip', '1.2.3.4', 3600)
    const result = await db.hGetAll('karma|test_init_ip')
    assert.strictEqual(result.bad, '0')
    assert.strictEqual(result.good, '0')
    assert.strictEqual(result.connections, '1')
    assert.ok((await db.ttl('karma|test_init_ip')) > 0)
  })

  it('get_asn_key returns key for configured ASN', () => {
    plugin.cfg.asn = { enable: true }
    connection.results.add('asn', { asn: 1234 })
    assert.strictEqual('as1234', plugin.get_asn_key(connection))
  })

  it('get_asn_key returns undefined when asn disabled', () => {
    plugin.cfg.asn = { enable: false }
    connection.results.add('asn', { asn: 1234 })
    assert.strictEqual(undefined, plugin.get_asn_key(connection))
  })

  it('get_asn_key falls back to geoip results', () => {
    plugin.cfg.asn = { enable: true }
    connection.results.add('geoip', { asn: 5678 })
    assert.strictEqual('as5678', plugin.get_asn_key(connection))
  })

  it('get_asn_key returns undefined for NaN asn', () => {
    plugin.cfg.asn = { enable: true }
    connection.results.add('asn', { asn: 'notanumber' })
    assert.strictEqual(undefined, plugin.get_asn_key(connection))
  })

  it('init_asn executes without error', () => {
    plugin.init_asn('as9999', 3600)
  })
})

describe('ip_history_from_redis', () => {
  let plugin, connection, db
  const dbkey = 'karma|127.0.0.1'

  before(async () => {
    db = redis.createClient()
    await db.connect()
  })

  after(async () => {
    await db.quit()
  })

  beforeEach(async () => {
    ;({ plugin, connection } = _set_up())
    plugin.db = db
    plugin.cfg.redis = { expire_days: 60 }
    await db.del(dbkey)
  })

  it('inits IP when no history found', async () => {
    await new Promise((resolve) =>
      plugin.ip_history_from_redis(resolve, connection),
    )
    const result = await db.hGetAll(dbkey)
    assert.strictEqual(result.connections, '1')
  })

  it('loads good history and sets all_good', async () => {
    await db.hSet(dbkey, { good: 10, bad: 0, connections: 5 })
    await new Promise((resolve) =>
      plugin.ip_history_from_redis(resolve, connection),
    )
    const r = connection.results.get('karma')
    assert.strictEqual(r.good, '10')
    assert.strictEqual(r.history, 10)
    assert.ok(r.pass.includes('all_good'))
  })

  it('loads bad history and sets all_bad', async () => {
    await db.hSet(dbkey, { good: 0, bad: 10, connections: 5 })
    await new Promise((resolve) =>
      plugin.ip_history_from_redis(resolve, connection),
    )
    assert.ok(connection.results.get('karma').fail.includes('all_bad'))
  })

  it('handles Redis error gracefully', async () => {
    const badDb = redis.createClient()
    badDb.on('error', () => {})
    plugin.db = badDb
    await new Promise((resolve) =>
      plugin.ip_history_from_redis(resolve, connection),
    )
    assert.ok(connection.results.get('karma').err)
  })

  it('skips when db is unavailable', async () => {
    plugin.db = null
    await new Promise((resolve) =>
      plugin.ip_history_from_redis(resolve, connection),
    )
  })
})

describe('other hooks', () => {
  let plugin, connection
  beforeEach(() => ({ plugin, connection } = _set_up()))

  for (const hookName of [
    'hook_helo',
    'hook_ehlo',
    'hook_vrfy',
    'hook_noop',
    'hook_data',
    'hook_queue',
    'hook_reset_transaction',
  ]) {
    it(`${hookName} calls next`, async () => {
      await new Promise((resolve) => plugin[hookName](resolve, connection))
    })
  }
})

describe('redis failures stay inside the hook', () => {
  let plugin, connection, rejections
  const onRejection = (err) => rejections.push(err)
  const readonly = () => Promise.reject(new Error('READONLY replica'))
  const failingMulti = () => ({
    hSet() {
      return this
    },
    hIncrBy() {
      return this
    },
    expire() {
      return this
    },
    exec: readonly,
  })
  const settled = () => new Promise((resolve) => setTimeout(resolve, 20))
  const run = (hook, ...args) =>
    new Promise((resolve) =>
      plugin[hook]((...rc) => resolve(rc), connection, ...args),
    )
  const errors = () => (connection.results.get('karma')?.err ?? []).join(' ')

  beforeEach(() => {
    ;({ plugin, connection } = _set_up())
    rejections = []
    process.on('unhandledRejection', onRejection)
    plugin.redis_unsubscribe = async () => {}
    plugin.cfg.asn = { enable: true }
    connection.results.add({ name: 'asn' }, { asn: 64496 })
  })
  afterEach(() => process.off('unhandledRejection', onRejection))

  it('hook_disconnect: a failed counter update', async () => {
    plugin.db = { hIncrBy: readonly }
    plugin.cfg.thresholds = { positive: 3 }
    connection.results.add(plugin, { score: 5 })
    assert.deepEqual(await run('hook_disconnect'), [])
    await settled()
    assert.deepEqual(rejections, [])
    assert.match(errors(), /READONLY/)
  })

  it('ip_history_from_redis: a failed first-seen write', async () => {
    plugin.db = { hGetAll: async () => ({}), multi: failingMulti }
    assert.deepEqual(await run('ip_history_from_redis'), [])
    await settled()
    assert.deepEqual(rejections, [])
    assert.match(errors(), /READONLY/)
  })

  it('hook_connect: a failed ASN connection count', async () => {
    plugin.db = { hGetAll: async () => ({ good: '1' }), hIncrBy: readonly }
    assert.deepEqual(await run('hook_connect'), [])
    await settled()
    assert.deepEqual(rejections, [])
    assert.match(errors(), /READONLY/)
  })

  it('hook_connect: a failed first-seen ASN write', async () => {
    plugin.db = { hGetAll: async () => ({}), multi: failingMulti }
    assert.deepEqual(await run('hook_connect'), [])
    await settled()
    assert.deepEqual(rejections, [])
    assert.match(errors(), /READONLY/)
  })

  it('results_init: pubsub redis refuses the connection', async () => {
    plugin.result_awards = { dnsbl: {} }
    plugin.redisCfg = {
      pubsub: {
        socket: { host: '127.0.0.1', port: 1, reconnectStrategy: false },
      },
    }
    connection.server.notes.redis = { publish: () => Promise.resolve() }
    const timeout = new Promise((resolve) =>
      setTimeout(() => resolve('next() never called'), 2000),
    )
    assert.deepEqual(await Promise.race([run('results_init'), timeout]), [])
    await settled()
    assert.deepEqual(rejections, [])
    assert.match(errors(), /ECONNREFUSED|pubsub/)
    assert.equal(connection.notes.redis, undefined)
  })

  it('hook_disconnect: no unsubscribe without a subscription', async () => {
    plugin.db = { hIncrBy: async () => 1 }
    plugin.cfg.thresholds = { positive: 3 }
    connection.results.add(plugin, { score: 1 })
    let unsubscribed = false
    plugin.redis_unsubscribe = async () => {
      unsubscribed = true
    }
    await run('hook_disconnect')
    assert.equal(unsubscribed, false)
  })
})
