import { test } from 'node:test'
import assert from 'node:assert/strict'
import { latestPublishedRelease, type GithubRelease } from './update-handlers'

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
