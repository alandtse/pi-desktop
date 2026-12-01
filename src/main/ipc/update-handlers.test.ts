import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkBuildCommit, latestPublishedRelease, type GithubRelease } from './update-handlers'
import { commitsBehind, isDesynced } from '../commit-desync'

function release(tag: string, extra: Partial<GithubRelease> = {}): GithubRelease {
  return {
    tag_name: tag,
    html_url: `https://example.invalid/${tag}`,
    name: null,
    draft: false,
    prerelease: true,
    ...extra,
  }
}

test('the newest published release wins by version, not by API order', () => {
  // A backport published later must not downgrade the answer to an older tag.
  const latest = latestPublishedRelease([
    release('v0.2.1-alpha'),
    release('v0.2.3-alpha'),
    release('v0.2.2-alpha'),
  ])
  assert.equal(latest?.tag_name, 'v0.2.3-alpha')
})

test('a draft release is never offered', () => {
  const latest = latestPublishedRelease([
    release('v0.2.3-alpha', { draft: true }),
    release('v0.2.2-alpha'),
  ])
  assert.equal(latest?.tag_name, 'v0.2.2-alpha')
})

test('no published release reports nothing, not the current version as latest', () => {
  assert.equal(latestPublishedRelease([]), null)
  assert.equal(latestPublishedRelease([release('v0.2.3-alpha', { draft: true })]), null)
})

test('prerelease order follows semver, so beta outranks alpha', () => {
  const latest = latestPublishedRelease([release('v0.2.3-alpha'), release('v0.2.3-beta')])
  assert.equal(latest?.tag_name, 'v0.2.3-beta')
})

// ─── Commit check (source builds) ────────────────────────────────────────────
//
// A bundle built from a checkout reports the version of the tag it descends
// from, so the release check says "up to date" no matter how far ahead or behind
// the binary is. Comparing commits is the only way a source build can notice.

test('commitsBehind reports the commits the repo has that the build does not', () => {
  assert.equal(commitsBehind('abc1234', { status: 'behind', behind_by: 12 }), 12)
  assert.equal(commitsBehind('abc1234', { status: 'identical', behind_by: 0 }), 0)
})

test('commitsBehind refuses to invent a distance it cannot prove', () => {
  // A build with no commit, a failed compare, and a nonsense count all mean
  // "unknown" — never 0, which would read as up to date.
  assert.equal(commitsBehind('', { behind_by: 5 }), null)
  assert.equal(commitsBehind('   ', { behind_by: 5 }), null)
  assert.equal(commitsBehind('abc1234', null), null)
  assert.equal(commitsBehind('abc1234', {}), null)
  assert.equal(commitsBehind('abc1234', { behind_by: Number.NaN }), null)
  assert.equal(commitsBehind('abc1234', { behind_by: -1 }), null)
})

test('a build ahead of the branch is not desynced', () => {
  // A local commit the remote has not seen is a normal working checkout, not a
  // stale build; reporting it as a desync would cry wolf on every unpushed day.
  assert.equal(isDesynced(0), false)
  assert.equal(isDesynced(null), false)
  assert.equal(isDesynced(1), true)
  assert.equal(isDesynced(130), true)
})

test('a build with no baked commit reports that, not a false "current"', async () => {
  const result = await checkBuildCommit({ buildCommit: '', repo: 'a/b', branch: 'master' })
  assert.equal(result.behind, null)
  assert.match(result.error ?? '', /carries no commit/)
})

test('a successful compare reports the distance and the commit URL', async () => {
  let requested = ''
  const result = await checkBuildCommit({
    buildCommit: 'deadbee',
    repo: 'alandtse/pi-desktop',
    branch: 'master',
    fetchImpl: (async (url: string) => {
      requested = url
      return {
        ok: true,
        json: async () => ({
          status: 'behind',
          behind_by: 3,
          base_commit: { sha: 'cafebabe', html_url: 'https://example.invalid/cafebabe' },
        }),
      }
    }) as unknown as typeof fetch,
  })
  assert.equal(requested, 'https://api.github.com/repos/alandtse/pi-desktop/compare/master...deadbee')
  assert.equal(result.behind, 3)
  assert.equal(result.latestCommit, 'cafebabe')
  assert.equal(result.url, 'https://example.invalid/cafebabe')
  assert.equal(result.error, undefined)
})

test('a 404 compare (private fork or rewritten history) is an error, not "current"', async () => {
  const result = await checkBuildCommit({
    buildCommit: 'deadbee',
    repo: 'private/fork',
    branch: 'master',
    fetchImpl: (async () => ({ ok: false, status: 404 })) as unknown as typeof fetch,
  })
  assert.equal(result.behind, null)
  assert.match(result.error ?? '', /404/)
})
