# Changelog

The format is based on [Keep a Changelog](https://keepachangelog.com/).

### Unreleased

### [3.0.2] - 2026-12-27

- fix(config): ASN awards match the ASN results #80
- change(config): env_user_match -2 -> -1 #80
- change(config): generic_rdns -1 -> 0 #80
- fix(config): don't capture smtp_forward denials #81

If your `karma.ini` sets `plugins` in `[deny_excludes]`, add `queue/smtp_forward` to it. With `check_sender=true` in `smtp_forward.ini`, spoofed senders are now rejected.

### [3.0.1] - 2026-12-11

- feat: score core's invalid HELO result #78
- fix: flag rcpt_to only for unclaimed recipients

### [3.0.0] - 2026-12-05

- change: convert to ESM, require Node 24+
- change: exports map; no deep imports
- feat: .d.ts generated from JSDoc
- dep: @haraka/constants 2, haraka-plugin-redis 3
- dep: declare redis, which karma imports
- fix: a redis write error no longer exits Haraka
- fix: pubsub connect failure: log, continue
- fix: ASN history counts at connect
- fix: unsubscribe only when subscribed

### [2.5.3] - 2026-11-21

- fix: skip AUTH lines the auth plugin handles (#75)
- fix: don't record AUTH credentials in results
- doc: fix links to other plugins and docs (#74)

### [2.5.2] - 2026-06-07

- fix: update redis hmSet -> hSet
- test: refactored against test-fixtures 1.7.0 (#72)

### [2.5.1] - 2026-05-24

- fix: guard pubsub JSON.parse and validate payload shape in check_result
- fix: guard new RegExp() in check_result_match against invalid config
- fix: results_init fast-path now calls next() when notes.redis exists
- fix: preserve originating plugin on awards so AUTH repeat-scoring works
- fix: check_result_length measures collection length per karma.ini docs
- fix: detect empty hGetAll ({}) in ip_history_from_redis and check_asn (node-redis v4)
- docs: README threshold wording matches deny boundary

### [2.5.0] - 2026-05-24

- dep(address-rfc2821): -> @haraka/email-address

### [2.4.1] - 2026-05-13

- fix: after trapping a denysoft, return denysoft later (vs deny)
- config: update spammy TLDs
- fix(config): spamassassin hits -> score

### [2.4.0] - 2026-05-06

- extend spammy_tlds to support multi-label suffixes
- allow rspamd to deny(soft) image-only spam from specific ASNs

### [2.3.0] - 2026-05-05

- allow rspamd to greylist image-only spam
- allow rspamd to greylist Google Groups messages

### [2.2.0] - 2026-03-31

- allow rspamd to greylist ASNs when SA & rspamd agree
- replace to_object with arrays
- deps(all): updated to latest
- style: ES2024 updates throughout
- test: test runner is now node:test
- test: coverage 58% -> 86%
- remove unnecessary done callbacks in synchronous tests (#65)

### [2.1.8] - 2025-10-27

- fix: use optional chaining in should_we_skip
- reduce ASN details saved to results store
- config: update plugin names

### [2.1.7] - 2025-01-31

- replace utils.in_array with [].includes
- dep(eslint): upgrade to v9
- doc(CONTRIBUTORS): updated

### [2.1.6] - 2024-11-08

- fix missing error handler on redis client #61

### [2.1.5] - 2024-04-23

- doc(README): remove spurious markdown link
- doc(CONTRIBUTORS): added

### [2.1.4] - 2024-04-06

- eslint: reduce config to depending on @haraka
- package.json: added scripts
- doc(CHANGELOG): ordered urls
- doc(Changes) -> CHANGELOG
- prettier & eslint configs
- chore: populate package.json [files]

### [2.1.3] - 2023-12-12

- ci: use shared configs
- style(es6): replace for..i with for...of
- deps(\*): bump versions to latest

### [2.1.2] - 2023-12-11

- config: update several plugin names
- style(es6): refer to plugin as 'this'

### [2.1.1] - 2023-08-22

- fix: check_result unexpected return #50

### [2.1.0] - 2022-11-29

- fix: in disconnect, call redis_unsub after skip check
- dep(redis): 4 -> 4.1
- dep(pi-redis): 2 -> 2.0.5

#### [2.0.4] - 2022-05-28

- use .release as submodule

#### [2.0.3] - 2022-05-28

- fix: depend directly on redis
- fix: update redis command names for v4 compatibility
- fix: update redis commands to be async

#### [2.0.1] - 2022-05-27

- chore(ci): depend on shared GHA workflows

#### [2.0.0] - 2022-03-29

- remove lots of plugin=this
- remove unnecessary braces and trailing ;
- some promises.

#### 1.0.14 - 2022-02-14

- try to unsubscribe in case connection is marked to skip during transaction

#### 1.0.13 - 2019-04-23

- add 'exists' pattern

#### 1.0.12 - 2019-03-08

- don't interfere with STARTLS and AUTH when karma is listed above those plugins in config/plugins

#### 1.0.11 - 2017-10-25

- private addresses and flagged connections exemption

#### 1.0.10 - 2017-08-30

- add TLS awards #19

#### 1.0.9 - 2017-07-29

- splash on some es6
- add AppVeyor CI testing

#### 1.0.8 - 2017-06-26

- revert #9, it breaks current Haraka deployments

#### 1.0.7 - 2017-06-16

- update for eslint 4 compat
- Add results_redis_publish=true for haraka-results changes #9

#### 1.0.6 - 2017-05-04

- emit error if redis plugin didn't create connection

#### 1.0.5 - 2017-02-06

- move merge_redis_ini into load_karma_ini, so it also gets applied
  after a karma.ini change
- skip redis operations when no connection exists

#### 1.0.4 - 2017-01-29

- use the new haraka-plugin-redis
- remove exceptions for soft denials. This makes denial time simpler.
- rules updates

#### 1.0.3 - 2017-01-27

- add rule #280 for known-senders
- add support for 'length' type, with eq, gt, and lt operators
- use shared haraka-eslint

#### 1.0.2 - 2017-01-24

- use redis.merge_redis_ini()

[2.0.0]: https://github.com/haraka/haraka-plugin-karma/releases/tag/2.0.0
[2.0.1]: https://github.com/haraka/haraka-plugin-karma/releases/tag/2.0.1
[2.0.2]: https://github.com/haraka/haraka-plugin-karma/releases/tag/2.0.2
[2.0.3]: https://github.com/haraka/haraka-plugin-karma/releases/tag/2.0.3
[2.0.4]: https://github.com/haraka/haraka-plugin-karma/releases/tag/2.0.4
[2.1.0]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v2.1.0
[2.1.1]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v2.1.1
[2.1.2]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v2.1.2
[2.1.3]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v2.1.3
[2.1.4]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v2.1.4
[2.1.5]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v2.1.5
[2.1.6]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v2.1.6
[2.1.7]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v2.1.7
[2.1.8]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v2.1.8
[2.2.0]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v2.2.0
[2.3.0]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v2.3.0
[2.4.0]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v2.4.0
[2.4.1]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v2.4.1
[2.5.0]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v2.5.0
[2.5.1]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v2.5.1
[2.5.2]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v2.5.2
[2.5.3]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v2.5.3
[3.0.0]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v3.0.0
[3.0.1]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v3.0.1
[3.0.2]: https://github.com/haraka/haraka-plugin-karma/releases/tag/v3.0.2
