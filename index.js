// karma - reward good and penalize bad mail senders

import * as constants from '@haraka/constants'
import redis from 'redis'

const phase_prefixes = ['connect', 'helo', 'mail_from', 'rcpt_to', 'data']

export function register() {
  this.inherits('haraka-plugin-redis')

  // set up defaults
  this.deny_hooks = [
    'unrecognized_command',
    'helo',
    'data',
    'data_post',
    'queue',
    'queue_outbound',
  ]
  this.deny_exclude_hooks = ['rcpt_to', 'queue', 'queue_outbound']
  this.deny_exclude_plugins = [
    'access',
    'helo.checks',
    'headers',
    'spamassassin',
    'mail_from.is_resolvable',
    'clamd',
    'queue/smtp_forward',
    'tls',
  ]

  this.load_karma_ini()

  this.register_hook('init_master', 'init_redis_plugin')
  this.register_hook('init_child', 'init_redis_plugin')

  this.register_hook('connect_init', 'results_init')
  this.register_hook('connect_init', 'ip_history_from_redis')

  // after the rcpt plugins, so it sees only recipients none of them accepted
  this.register_hook('rcpt', 'rcpt_unclaimed', 100)
}

export function load_karma_ini() {
  this.cfg = this.config.get(
    'karma.ini',
    {
      booleans: ['+asn.enable'],
    },
    () => this.load_karma_ini(),
  )

  this.merge_redis_ini()

  const cfg = this.cfg
  if (cfg.deny?.hooks) this.deny_hooks = this.stringToArray(cfg.deny.hooks)

  const e = cfg.deny_excludes
  if (e?.hooks) this.deny_exclude_hooks = this.stringToArray(e.hooks)
  if (e?.plugins) this.deny_exclude_plugins = this.stringToArray(e.plugins)

  if (cfg.result_awards) this.preparse_result_awards()

  this.rspamdDenyAsns = cfg.rspamd_deny?.asn ?? cfg.greylist?.asn ?? []

  if (!cfg.redis) cfg.redis = {}
  if (!cfg.redis.host && cfg.redis.server_ip) {
    cfg.redis.host = cfg.redis.server_ip // backwards compat
  }
  if (!cfg.redis.port && cfg.redis.server_port) {
    cfg.redis.port = cfg.redis.server_port // backwards compat
  }
}

export async function results_init(next, connection) {
  if (this.should_we_skip(connection)) {
    connection.logdebug(this, 'skipping')
    return next()
  }

  if (connection.results.get('karma')) {
    connection.logerror(this, 'this should never happen')
    return next() // init once per connection
  }

  if (this.cfg.awards) {
    // todo is a list of connection/transaction awards to 'watch' for.
    // When discovered, apply the awards value
    const todo = {}
    for (const key in this.cfg.awards) {
      todo[key] = this.cfg.awards[key].toString()
    }
    connection.results.add(this, { score: 0, todo })
  } else {
    connection.results.add(this, { score: 0 })
  }

  if (!connection.server.notes.redis) {
    connection.logerror(this, 'karma requires the redis plugin')
    return next()
  }

  if (!this.result_awards) return next() // not configured

  if (connection.notes.redis) {
    connection.logdebug(this, `redis already subscribed`)
    return next() // another plugin has already called this.
  }

  const client = redis.createClient(this.redisCfg.pubsub)
  client.on('error', (err) => {
    connection.logerror(this, err.message)
  })
  try {
    await client.connect()
    await client.pSubscribe(this.get_redis_sub_channel(connection), (message) =>
      this.check_result(connection, message),
    )
    connection.notes.redis = client
  } catch (err) {
    connection.results.add(this, { err: `pubsub: ${err.message}` })
    client.destroy()
  }

  next()
}

export function preparse_result_awards() {
  if (!this.result_awards) this.result_awards = {}

  const cra = this.cfg.result_awards
  // arrange results for rapid traversal by check_result() :
  // ex: karma.result_awards.clamd.fail = { .... }
  for (const anum of Object.keys(cra)) {
    const [pi_name, prop, operator, value, award, reason, resolv] =
      cra[anum].split(/(?:\s*\|\s*)/)

    const ra = this.result_awards

    if (!ra[pi_name]) ra[pi_name] = {}

    if (!ra[pi_name][prop]) ra[pi_name][prop] = []

    ra[pi_name][prop].push({
      id: anum,
      plugin: pi_name,
      operator,
      value,
      award,
      reason,
      resolv,
    })
  }
}

export function check_result(connection, message) {
  // {"plugin":"karma","result":{"fail":"spamassassin.hits"}}
  // {"plugin":"geoip","result":{"country":"CN"}}

  let m
  try {
    m = JSON.parse(message)
  } catch (err) {
    connection.logerror(this, `invalid pubsub payload: ${err.message}`)
    return
  }
  if (!m || typeof m !== 'object' || typeof m.plugin !== 'string') return
  if (!m.result || typeof m.result !== 'object') return

  if (m.result.asn) {
    this.check_result_asn(m.result.asn, connection)
  }
  if (!this.result_awards[m.plugin]) return // no awards for plugin

  for (const r of Object.keys(m.result)) {
    if (r === 'emit') continue // r: pass, fail, skip, err, ...

    const pi_prop = this.result_awards[m.plugin][r]
    if (!pi_prop) continue // no award for this plugin property

    const thisResult = m.result[r]
    // ignore empty arrays, objects, and strings
    if (Array.isArray(thisResult) && thisResult.length === 0) continue
    if (typeof thisResult === 'object' && !Object.keys(thisResult).length) {
      continue
    }
    if (typeof thisResult === 'string' && !thisResult) continue // empty

    // do any award conditions match this result?
    for (const thisAward of pi_prop) {
      // { id: '011', operator: 'equals', value: 'all_bad', award: '-2'}
      const thisResArr = this.result_as_array(thisResult)
      switch (thisAward.operator) {
        case 'eq':
        case 'equal':
        case 'equals':
          this.check_result_equal(thisResArr, thisAward, connection)
          break
        case 'match':
          this.check_result_match(thisResArr, thisAward, connection)
          break
        case 'lt':
          this.check_result_lt(thisResArr, thisAward, connection)
          break
        case 'gt':
          this.check_result_gt(thisResArr, thisAward, connection)
          break
        case 'length':
          this.check_result_length(thisResArr, thisAward, connection)
          break
      }
    }
  }
}

export function result_as_array(result) {
  if (typeof result === 'string') return [result]
  if (typeof result === 'number') return [result]
  if (typeof result === 'boolean') return [result]
  if (Array.isArray(result)) return result
  if (typeof result === 'object') return Object.values(result)
  this.loginfo(`what format is result: ${result}`)
  return result
}

export function check_result_asn(asn, conn) {
  if (!this.cfg.asn_awards) return
  if (!this.cfg.asn_awards[asn]) return

  conn.results.incr(this, { score: this.cfg.asn_awards[asn] })
  conn.results.push(this, { fail: 'asn_awards' })
}

export function check_result_lt(thisResult, thisAward, conn) {
  for (const element of thisResult) {
    const tr = parseFloat(element)
    if (tr >= parseFloat(thisAward.value)) continue
    if (conn.results.has('karma', 'awards', thisAward.id)) continue

    conn.results.incr(this, { score: thisAward.award })
    conn.results.push(this, { awards: thisAward.id })
  }
}

export function check_result_gt(thisResult, thisAward, conn) {
  for (const element of thisResult) {
    const tr = parseFloat(element)
    if (tr <= parseFloat(thisAward.value)) continue
    if (conn.results.has('karma', 'awards', thisAward.id)) continue

    conn.results.incr(this, { score: thisAward.award })
    conn.results.push(this, { awards: thisAward.id })
  }
}

export function check_result_equal(thisResult, thisAward, conn) {
  for (const element of thisResult) {
    if (thisAward.value === 'true') {
      if (!element) continue
    } else {
      if (element != thisAward.value) continue
    }
    if (!/auth/.test(thisAward.plugin)) {
      // only auth attempts are scored > 1x
      if (conn.results.has('karma', 'awards', thisAward.id)) continue
    }

    conn.results.incr(this, { score: thisAward.award })
    conn.results.push(this, { awards: thisAward.id })
  }
}

export function check_result_match(thisResult, thisAward, conn) {
  let re
  try {
    re = new RegExp(thisAward.value, 'i')
  } catch {
    conn.results.add(this, { err: `invalid regex: ${thisAward.value}` })
    return
  }

  for (const element of thisResult) {
    if (!re.test(element)) continue
    if (conn.results.has('karma', 'awards', thisAward.id)) continue

    conn.results.incr(this, { score: thisAward.award })
    conn.results.push(this, { awards: thisAward.id })
  }
}

export function check_result_length(thisResult, thisAward, conn) {
  const [operator, qty] = thisAward.value.split(/\s+/)
  const len = thisResult.length
  const threshold = parseFloat(qty)

  switch (operator) {
    case 'eq':
    case 'equal':
    case 'equals':
      if (len !== threshold) return
      break
    case 'gt':
      if (len <= threshold) return
      break
    case 'lt':
      if (len >= threshold) return
      break
    default:
      conn.results.add(this, { err: `invalid operator: ${operator}` })
      return
  }

  if (conn.results.has('karma', 'awards', thisAward.id)) return

  conn.results.incr(this, { score: thisAward.award })
  conn.results.push(this, { awards: thisAward.id })
}

export function check_result_exists(thisResult, thisAward, conn) {
  for (let i = 0; i < thisResult.length; i++) {
    const [operator] = thisAward.value.split(/\s+/)

    switch (operator) {
      case 'any':
      case '':
        break
      default:
        conn.results.add(this, { err: `invalid operator: ${operator}` })
        continue
    }

    conn.results.incr(this, { score: thisAward.award })
    conn.results.push(this, { awards: thisAward.id })
  }
}

export function apply_tarpit(connection, hook, score, next) {
  if (!this.cfg.tarpit) return next() // tarpit disabled in config

  // If tarpit is enabled on the reset_transaction hook, Haraka doesn't
  // wait. Then bad things happen, like a Haraka crash.
  if (['reset_transaction', 'queue'].includes(hook)) return next()

  // no delay for senders with good karma
  const k = connection.results.get('karma')
  if (score === undefined) score = parseFloat(k.score)
  if (score >= 0) return next()

  // how long to delay?
  const delay = this.tarpit_delay(score, connection, hook, k)
  if (!delay) return next()

  connection.logdebug(this, `tarpitting ${hook} for ${delay}s`)
  setTimeout(() => {
    connection.logdebug(this, `tarpit ${hook} end`)
    next()
  }, delay * 1000)
}

export function tarpit_delay(score, connection, hook, k) {
  if (this.cfg.tarpit.delay && parseFloat(this.cfg.tarpit.delay)) {
    connection.logdebug(this, 'static tarpit')
    return parseFloat(this.cfg.tarpit.delay)
  }

  const delay = score * -1 // progressive tarpit

  // detect roaming users based on MSA ports that require auth
  if (
    [587, 465].includes(connection.local.port) &&
    ['ehlo', 'connect'].includes(hook)
  ) {
    return this.tarpit_delay_msa(connection, delay, k)
  }

  const max = this.cfg.tarpit.max || 5
  if (delay > max) {
    connection.logdebug(this, `tarpit capped to: ${max}`)
    return max
  }

  return delay
}

export function tarpit_delay_msa(connection, delay, k) {
  const trg = 'tarpit reduced for good'

  delay = parseFloat(delay)

  // Reduce delay for good history
  const history = (k.good || 0) - (k.bad || 0)
  if (history > 0) {
    delay = delay - 2
    connection.logdebug(this, `${trg} history: ${delay}`)
  }

  // Reduce delay for good ASN history
  let asn = connection.results.get('asn')
  if (!asn) asn = connection.results.get('geoip')
  if (asn?.asn && asn.asn_score > 0) {
    connection.logdebug(this, `${trg} neighbors: ${delay}`)
    delay = delay - 2
  }

  const max = this.cfg.tarpit.max_msa || 2
  if (delay > max) {
    connection.logdebug(this, `tarpit capped at: ${delay}`)
    delay = max
  }

  return delay
}

export function should_we_skip(connection) {
  if (connection.remote?.is_private) return true
  if (connection.notes?.disable_karma) return true
  return false
}

export function should_rspamd_deny(connection) {
  // check connection's ASN is in the configured list
  const cr = connection.results
  const asn = cr.get('asn')?.asn ?? cr.get('geoip')?.asn
  if (!this.rspamdDenyAsns.includes(String(asn))) return false

  // check SpamAssassin score exceeds configured threshold
  const saScore = parseFloat(
    connection.transaction?.results?.get('spamassassin')?.hits ?? 0,
  )
  const saThreshold = parseFloat(this.cfg.rspamd_deny?.spamassassin_score ?? 5)
  if (saScore >= saThreshold) return true // SA & rspamd agree

  const gGroups = connection.transaction.header.get('X-Google-Group-Id')
  const imgOnly = connection.transaction.header
    .get('content-type')
    ?.startsWith('multipart/related')
  if (gGroups && imgOnly) return true

  return false
}

export function should_we_deny(next, connection, hook) {
  const r = connection.results.get('karma')
  if (!r) return next()

  this.check_awards(connection) // update awards first

  const score = parseFloat(r.score)
  if (isNaN(score)) {
    connection.logerror(this, 'score is NaN')
    connection.results.add(this, { score: 0 })
    return next()
  }

  let negative_limit = -5
  if (this.cfg.thresholds && this.cfg.thresholds.negative) {
    negative_limit = parseFloat(this.cfg.thresholds.negative)
  }

  if (score > negative_limit) {
    return this.apply_tarpit(connection, hook, score, next)
  }
  if (!this.deny_hooks.includes(hook)) {
    return this.apply_tarpit(connection, hook, score, next)
  }

  let rejectMsg = this.cfg.deny?.message ?? `very bad karma score: ${score}`

  if (/\{/.test(rejectMsg)) {
    rejectMsg = rejectMsg.replace(/\{score\}/, score)
    rejectMsg = rejectMsg.replace(/\{uuid\}/, connection.uuid)
  }

  const deny_rc = r.deny_rc ?? constants.DENY

  return this.apply_tarpit(connection, hook, score, () => {
    next(deny_rc, rejectMsg)
  })
}

export function hook_deny(next, connection, params) {
  if (this.should_we_skip(connection)) return next()

  const [pi_rc, , pi_name, , , pi_hook] = params

  // exceptions, whose 'DENY' should not be captured
  if (pi_name) {
    if (pi_name === 'karma') return next()
    if (this.deny_exclude_plugins.includes(pi_name)) return next()
    if (pi_name === 'rspamd' && this.should_rspamd_deny(connection))
      return next()
  }
  if (pi_hook && this.deny_exclude_hooks.includes(pi_hook)) return next()

  if (!connection.results) return next(constants.OK) // resume the connection

  // intercept any other denials
  connection.results.add(this, { msg: `deny: ${pi_name}` })
  connection.results.incr(this, { score: -2 })

  // Remember the worst-severity intercepted code so a later karma-issued
  // deny doesn't escalate a soft reject (e.g. rspamd greylist) to a hard
  // reject.
  this.track_intercepted_rc(connection, pi_rc)

  next(constants.OK) // resume the connection
}

export function track_intercepted_rc(connection, pi_rc) {
  const k = connection.results.get('karma')
  if (!k) return

  if (pi_rc === constants.DENY || pi_rc === constants.DENYDISCONNECT) {
    connection.results.add(this, { deny_rc: constants.DENY })
    return
  }

  if (
    (pi_rc === constants.DENYSOFT || pi_rc === constants.DENYSOFTDISCONNECT) &&
    k.deny_rc !== constants.DENY
  ) {
    connection.results.add(this, { deny_rc: constants.DENYSOFT })
  }
}

export async function hook_connect(next, connection) {
  if (this.should_we_skip(connection)) return next()

  const asnkey = this.get_asn_key(connection)
  if (asnkey) await this.check_asn(connection, asnkey)
  this.should_we_deny(next, connection, 'connect')
}

export function hook_helo(next, connection) {
  if (this.should_we_skip(connection)) return next()

  this.should_we_deny(next, connection, 'helo')
}

export function hook_ehlo(next, connection) {
  if (this.should_we_skip(connection)) return next()

  this.should_we_deny(next, connection, 'ehlo')
}

export function hook_vrfy(next, connection) {
  if (this.should_we_skip(connection)) return next()

  this.should_we_deny(next, connection, 'vrfy')
}

export function hook_noop(next, connection) {
  if (this.should_we_skip(connection)) return next()

  this.should_we_deny(next, connection, 'noop')
}

export function hook_data(next, connection) {
  if (this.should_we_skip(connection)) return next()

  this.should_we_deny(next, connection, 'data')
}

export function hook_queue(next, connection) {
  if (this.should_we_skip(connection)) return next()

  this.should_we_deny(next, connection, 'queue')
}

export function hook_queue_outbound(next, connection) {
  if (this.should_we_skip(connection)) return next()

  this.should_we_deny(next, connection, 'queue_outbound')
}

export function hook_reset_transaction(next, connection) {
  if (this.should_we_skip(connection)) return next()

  connection.results.add(this, { emit: true })
  this.should_we_deny(next, connection, 'reset_transaction')
}

export function hook_unrecognized_command(next, connection, params) {
  if (this.should_we_skip(connection)) return next()

  const verb = params[0].toUpperCase()

  // in case karma is in config/plugins before tls
  if (verb === 'STARTTLS') return next()

  // in case karma is in config/plugins before AUTH plugin(s)
  if (connection.notes.authenticating) return next()

  let cmd = params
  if (verb === 'AUTH') {
    const method = params[1]?.split(/\s+/)[0] ?? ''
    // auth_base sets notes.authenticating only after it accepts this first line
    if (connection.notes.allowed_auth_methods?.includes(method.toUpperCase()))
      return next()
    // drop the initial response, it holds the credentials
    cmd = [params[0], method]
  }

  connection.results.incr(this, { score: -1 })
  connection.results.add(this, { fail: `cmd:(${cmd})` })

  return this.should_we_deny(next, connection, 'unrecognized_command')
}

export async function ip_history_from_redis(next, connection) {
  if (this.should_we_skip(connection)) return next()

  const expire = (this.cfg.redis.expire_days || 60) * 86400 // to days
  const dbkey = `karma|${connection.remote.ip}`

  // redis plugin is emitting errors, no need to here
  if (!this.db) return next()

  try {
    const dbr = await this.db.hGetAll(dbkey)

    if (!dbr || Object.keys(dbr).length === 0) {
      await this.init_ip(dbkey, connection.remote.ip, expire)
      return next()
    }

    this.db
      .multi()
      .hIncrBy(dbkey, 'connections', 1) // increment total conn
      .expire(dbkey, expire) // extend expiration
      .exec()
      .catch((err) => {
        connection.results.add(this, { err })
      })

    const results = {
      good: dbr.good,
      bad: dbr.bad,
      connections: dbr.connections,
      history: Number(dbr.good || 0) - Number(dbr.bad || 0),
      emit: true,
    }

    // Careful: don't become self-fulfilling prophecy.
    if (Number(dbr.good || 0) > 5 && Number(dbr.bad || 0) === 0) {
      results.pass = 'all_good'
    }
    if (Number(dbr.bad || 0) > 5 && Number(dbr.good || 0) === 0) {
      results.fail = 'all_bad'
    }

    connection.results.add(this, results)

    this.check_awards(connection)
    next()
  } catch (err) {
    connection.results.add(this, { err })
    next()
  }
}

export function hook_mail(next, connection, params) {
  if (this.should_we_skip(connection)) return next()

  this.check_spammy_tld(params[0], connection)

  // look for invalid (RFC 5321,(2)821) space in envelope from
  const full_from = connection.current_line
  if (full_from.toUpperCase().substring(0, 11) !== 'MAIL FROM:<') {
    connection.loginfo(this, `RFC ignorant env addr format: ${full_from}`)
    connection.results.add(this, { fail: 'rfc5321.MailFrom' })
  }

  // apply TLS awards (if defined)
  if (this.cfg.tls !== undefined) {
    if (this.cfg.tls.set && connection.tls.enabled) {
      connection.results.incr(this, { score: this.cfg.tls.set })
    }
    if (this.cfg.tls.unset && !connection.tls.enabled) {
      connection.results.incr(this, { score: this.cfg.tls.unset })
    }
  }

  return this.should_we_deny(next, connection, 'mail')
}

export function rcpt_unclaimed(next, connection, params) {
  if (this.should_we_skip(connection)) return next()

  const rcpt = params[0]

  // rcpt_unclaimed runs last (priority 100): recipients no rcpt plugin permitted
  // hook_rcpt_ok catches accepted recipients

  // odds of from_user=rcpt_user in ham: < 1%, in spam > 40%
  // 2015-05 30-day sample: 84% spam correlation
  if (connection?.transaction?.mail_from?.user === rcpt.user) {
    connection.results.add(this, { fail: 'env_user_match' })
  }

  this.check_syntax_RcptTo(connection)

  connection.results.add(this, { fail: 'rcpt_to' })

  return this.should_we_deny(next, connection, 'rcpt')
}

export function hook_rcpt_ok(next, connection, rcpt) {
  if (this.should_we_skip(connection)) return next()

  const txn = connection.transaction
  if (txn && txn.mail_from && txn.mail_from.user === rcpt.user) {
    connection.results.add(this, { fail: 'env_user_match' })
  }

  this.check_syntax_RcptTo(connection)

  return this.should_we_deny(next, connection, 'rcpt')
}

export function hook_data_post(next, connection) {
  // goal: prevent delivery of spam before queue

  if (this.should_we_skip(connection)) return next()

  /*
  This should not be a default due to highly probability of false positives,
  but I've found it extremely effective against a recent (most of 2024) spam
  campaign that Gmail apparently has no interest in stopping.
  if (connection.transaction.header.get_decoded('subject').match(/\p{Emoji}/gu)) {
    connection.results.add(this, { msg: 'subject_contains_emoji' })
    if (connection.transaction.mail_from.host === 'gmail.com') {
      connection.results.incr(this, { score: -10 })
      connection.results.add(this, { msg: 'emoji_from_gmail' })
    }
  }
  */

  this.check_awards(connection) // update awards

  const results = connection.results.collate(this)
  connection.logdebug(this, `adding header: ${results}`)
  connection.transaction.remove_header('X-Haraka-Karma')
  connection.transaction.add_header('X-Haraka-Karma', results)

  return this.should_we_deny(next, connection, 'data_post')
}

export async function increment(connection, key) {
  if (!this.db) return

  try {
    await this.db.hIncrBy(`karma|${connection.remote.ip}`, key, 1)

    const asnkey = this.get_asn_key(connection)
    if (asnkey) await this.db.hIncrBy(asnkey, key, 1)
  } catch (err) {
    connection.results.add(this, { err: `increment: ${err.message}` })
  }
}

export async function hook_disconnect(next, connection) {
  if (this.should_we_skip(connection)) return next()

  if (connection.notes.redis) await this.redis_unsubscribe(connection)

  const k = connection.results.get('karma')
  if (!k || k.score === undefined) {
    connection.results.add(this, { err: 'karma results missing' })
    return next()
  }

  if (!this.cfg.thresholds) {
    this.check_awards(connection)
    connection.results.add(this, { msg: 'no action', emit: true })
    return next()
  }

  if (k.score > (this.cfg.thresholds.positive || 3)) {
    await this.increment(connection, 'good')
  }
  if (k.score < 0) {
    await this.increment(connection, 'bad')
  }

  connection.results.add(this, { emit: true })
  next()
}

export function get_award_loc_from_note(connection, award) {
  if (connection.transaction) {
    const obj = this.assemble_note_obj(connection.transaction, award)
    if (obj) return obj
  }

  const obj = this.assemble_note_obj(connection, award)
  if (obj) return obj
}

export function get_award_loc_from_results(connection, loc_bits) {
  let pi_name = loc_bits[1]
  let notekey = loc_bits[2]

  if (phase_prefixes.includes(pi_name)) {
    pi_name = `${loc_bits[1]}.${loc_bits[2]}`
    notekey = loc_bits[3]
  }

  let obj
  if (connection.transaction) obj = connection.transaction.results.get(pi_name)

  if (!obj) obj = connection.results.get(pi_name)
  if (!obj) return

  if (notekey) return obj[notekey]
  return obj
}

export function get_award_location(connection, award_key) {
  // based on award key, find the requested note or result
  const bits = award_key.split('@')
  const loc_bits = bits[0].split('.')
  if (loc_bits.length === 1) return connection[bits[0]] // ex: relaying

  if (loc_bits[0] === 'notes') {
    // ex: notes.spf_mail_helo
    return this.get_award_loc_from_note(connection, bits[0])
  }

  if (loc_bits[0] === 'results') {
    // ex: results.geoip.distance
    return this.get_award_loc_from_results(connection, loc_bits)
  }

  // ex: transaction.results.spf
  if (
    connection.transaction &&
    loc_bits[0] === 'transaction' &&
    loc_bits[1] === 'results'
  ) {
    loc_bits.shift()
    return this.get_award_loc_from_results(connection.transaction, loc_bits)
  }

  connection.logdebug(this, `unknown location for ${award_key}`)
}

export function get_award_condition(note_key, note_val) {
  let wants
  const keybits = note_key.split('@')
  if (keybits[1]) {
    wants = keybits[1]
  }

  const valbits = note_val.split(/\s+/)
  if (!valbits[1]) return wants
  if (valbits[1] !== 'if') return wants // no if condition

  if (valbits[2].match(/^(equals|gt|lt|match)$/)) {
    if (valbits[3]) wants = valbits[3]
  }
  return wants
}

export function check_awards(connection) {
  const karma = connection.results.get('karma')
  if (!karma?.todo) return

  for (const key in karma.todo) {
    //     loc                     =     terms
    // note_location [@wants]      = award [conditions]
    // results.geoip.too_far       = -1
    // results.geoip.distance@4000 = -1 if gt 4000
    const award_terms = karma.todo[key]

    const note = this.get_award_location(connection, key)
    if (note === undefined) continue
    let wants = this.get_award_condition(key, award_terms)

    // test the desired condition
    const bits = award_terms.split(/\s+/)
    const award = parseFloat(bits[0])
    if (bits[1] !== 'if') {
      // no if conditions
      if (!note) continue // failed truth test
      if (!wants) {
        // no wants, truth matches
        this.apply_award(connection, key, award)
        delete karma.todo[key]
        continue
      }
      if (note !== wants) continue // didn't match
    }

    // the matching logic here is inverted, weeding out misses (continue)
    // Matches fall through (break) to the apply_award below.
    const condition = bits[2]
    switch (condition) {
      case 'equals':
        if (wants != note) continue
        break
      case 'gt':
        if (parseFloat(note) <= parseFloat(wants)) continue
        break
      case 'lt':
        if (parseFloat(note) >= parseFloat(wants)) continue
        break
      case 'match':
        if (Array.isArray(note)) {
          if (new RegExp(wants, 'i').test(note)) break
        }
        if (note.toString().match(new RegExp(wants, 'i'))) break
        continue
      case 'length': {
        const operator = bits[3]
        if (bits[4]) {
          wants = bits[4]
        }
        switch (operator) {
          case 'gt':
            if (note.length <= parseFloat(wants)) continue
            break
          case 'lt':
            if (note.length >= parseFloat(wants)) continue
            break
          case 'equals':
            if (note.length !== parseFloat(wants)) continue
            break
          default:
            connection.logerror(
              this,
              `length operator "${operator}" not supported.`,
            )
            continue
        }
        break
      }
      case 'in': // if in pass whitelisted
        if (bits[4]) {
          wants = bits[4]
        }
        if (!Array.isArray(note)) continue
        if (!wants) continue
        if (note.indexOf(wants) !== -1) break // found!
        continue
      default:
        continue
    }
    this.apply_award(connection, key, award)
    delete karma.todo[key]
  }
}

export function apply_award(connection, nl, award) {
  if (!award) return
  if (isNaN(award)) {
    // garbage in config
    connection.logerror(this, `non-numeric award from: ${nl}:${award}`)
    return
  }

  nl = nl.split('@')[0] // strip off @... if present

  connection.results.incr(this, { score: award })
  connection.logdebug(this, `applied ${nl}:${award}`)

  let trimmed
  if (nl.startsWith('notes.')) trimmed = nl.slice(6)
  else if (nl.startsWith('results.')) trimmed = nl.slice(8)
  else if (nl.startsWith('transaction.results.')) trimmed = nl.slice(20)
  else trimmed = nl

  if (trimmed.startsWith('rcpt_to.')) trimmed = trimmed.slice(8)
  else if (trimmed.startsWith('mail_from.')) trimmed = trimmed.slice(10)
  else if (trimmed.startsWith('connect.')) trimmed = trimmed.slice(8)
  else if (trimmed.startsWith('data.')) trimmed = trimmed.slice(5)

  if (award > 0) connection.results.add(this, { pass: trimmed })
  if (award < 0) connection.results.add(this, { fail: trimmed })
}

export function check_spammy_tld(mail_from, connection) {
  if (!this.cfg.spammy_tlds) return
  if (mail_from.isNull()) return // null sender (bounce)

  const labels = mail_from.host.split('.')

  for (let i = 0; i < labels.length; i++) {
    const suffix = labels.slice(i).join('.')
    const tld_penalty = parseFloat(this.cfg.spammy_tlds[suffix] || 0)
    if (tld_penalty === 0) continue

    connection.results.incr(this, { score: tld_penalty })
    connection.results.add(this, { fail: 'spammy.TLD' })
    return
  }
}

export function check_syntax_RcptTo(connection) {
  // look for an illegal (RFC 5321,(2)821) space in envelope recipient
  const full_rcpt = connection.current_line
  if (full_rcpt.toUpperCase().substring(0, 9) === 'RCPT TO:<') return

  connection.loginfo(this, `illegal envelope address format: ${full_rcpt}`)
  connection.results.add(this, { fail: 'rfc5321.RcptTo' })
}

export function assemble_note_obj(prefix, key) {
  let note = prefix
  const parts = key.split('.')
  while (parts.length > 0) {
    let next = parts.shift()
    if (phase_prefixes.includes(next)) {
      next = `${next}.${parts.shift()}`
    }
    note = note[next]
    if (note === null || note === undefined) break
  }
  return note
}

export async function check_asn(connection, asnkey) {
  if (!this.db) return

  const report_as = { name: this.name }
  if (this.cfg.asn.report_as) report_as.name = this.cfg.asn.report_as

  try {
    const res = await this.db.hGetAll(asnkey)

    if (!res || Object.keys(res).length === 0) {
      const expire = (this.cfg.redis.expire_days || 60) * 86400 // days
      await this.init_asn(asnkey, expire)
      return
    }

    await this.db.hIncrBy(asnkey, 'connections', 1)
    const asn_score = Number(res.good || 0) - Number(res.bad || 0)

    if (asn_score) {
      connection.results.add(report_as, { asn_score })
      if (asn_score < -5) {
        connection.results.add(report_as, { fail: 'asn:history' })
      } else if (asn_score > 5) {
        connection.results.add(report_as, { pass: 'asn:history' })
      }
    }

    if (Number(res.bad || 0) > 5 && Number(res.good || 0) === 0) {
      connection.results.add(report_as, { fail: 'asn:all_bad' })
    }
    if (Number(res.good || 0) > 5 && Number(res.bad || 0) === 0) {
      connection.results.add(report_as, { pass: 'asn:all_good' })
    }

    connection.results.add(report_as, { emit: true })
  } catch (err) {
    connection.results.add(this, { err: `check_asn: ${err.message}` })
  }
}

export async function init_ip(dbkey, rip, expire) {
  if (!this.db) return
  await this.db
    .multi()
    .hSet(dbkey, { bad: 0, good: 0, connections: 1 })
    .expire(dbkey, expire)
    .exec()
}

export function get_asn_key(connection) {
  if (!this.cfg.asn.enable) return
  let asn = connection.results.get('asn')
  if (!asn || !asn.asn) asn = connection.results.get('geoip')
  if (!asn || !asn.asn || isNaN(asn.asn)) return
  return `as${asn.asn}`
}

export async function init_asn(asnkey, expire) {
  if (!this.db) return
  await this.db
    .multi()
    .hSet(asnkey, { bad: 0, good: 0, connections: 1 })
    .expire(asnkey, expire * 2) // keep ASN longer
    .exec()
}

/**
 * Splits a list on whitespace, commas and semicolons.
 * @param {string} input
 * @returns {string[]}
 */
export function stringToArray(input) {
  if (typeof input !== 'string') throw new Error('Input must be a string')
  return input.split(/[\s,;]+/).filter((item) => item) // split and remove empty items
}
