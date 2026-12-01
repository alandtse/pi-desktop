/**
 * The git commit this build came from, baked in by electron.vite.config.ts.
 *
 * The version string cannot distinguish a build from this checkout from an
 * older one — `0.2.2-alpha` names a release, so a local bundle 130 commits ahead
 * reports the same version as the tag. The commit travels with the build so the
 * app can say whether the binary on disk is behind the repo it came from.
 *
 * Empty when the bundle was built without git (a source tarball, a CI image that
 * does not fetch history). Callers must treat empty as "unknown", never as "the
 * root commit": an unknown build cannot be called desynced.
 */
declare const __BUILD_COMMIT__: string

export const BUILD_COMMIT: string = typeof __BUILD_COMMIT__ === 'string' ? __BUILD_COMMIT__ : ''

/** Short form for display: the first seven characters, or '' when unknown. */
export function buildCommitShort(commit: string = BUILD_COMMIT): string {
  return commit.trim().slice(0, 7)
}

/**
 * How many commits `built` is behind `latest`, given the compare API's answer.
 *
 * Null when the comparison could not be made: an unknown build commit, or a
 * repo whose history does not contain the build commit at all (a rebuild from a
 * tarball, or a rewritten history). Reporting a number there would invent a
 * distance.
 */
export function commitsBehind(
  built: string,
  comparison: { status?: string; behind_by?: number } | null | undefined,
): number | null {
  if (!built.trim()) return null
  if (!comparison) return null
  const behind = comparison.behind_by
  if (typeof behind !== 'number' || !Number.isFinite(behind) || behind < 0) return null
  return behind
}

/**
 * Whether a commit comparison means the build is out of date.
 *
 * A build ahead of the target branch is not desynced: it is a local commit the
 * remote has not seen yet, which is exactly what a working checkout looks like.
 * Only commits the remote has and the build does not make it stale.
 */
export function isDesynced(behind: number | null): boolean {
  return behind !== null && behind > 0
}
