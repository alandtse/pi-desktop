import { ipcMain, app } from 'electron'
import type { CommitCheckResult, UpdateCheckResult } from '../../shared/ipc-contracts'
import { IPC_CHANNELS } from '../../shared/ipc-contracts'
import { isNewerVersion } from '../../shared/version-compare'
import { appLog } from '../app-log'
import { BUILD_COMMIT, commitsBehind } from '../commit-desync'
import { loadAppSettings } from './settings'
import type { IpcContext } from './context'

/**
 * The repository whose releases this build can actually install.
 *
 * Deliberately not `FaqFirebase/pi-desktop`. This fork carries work upstream
 * does not have (package updates and their progress panel, the Mission Control
 * inbox, installer checksums, the relay mesh, the restart fixes), so taking
 * upstream's asset replaces the app with a build that lacks all of it. The
 * check therefore reads only releases published from this fork and reports
 * nothing while it has none — which is the honest answer, not an error.
 */
const UPDATE_REPO = 'alandtse/pi-desktop'
const UPDATE_CHECK_TIMEOUT_MS = 8000

export interface GithubRelease {
  tag_name: string
  html_url: string
  name: string | null
  draft: boolean
  prerelease: boolean
}

/**
 * The highest published release, ignoring drafts. The API returns them
 * newest-first, but a backport can publish a lower version later, so the
 * newest by date is not necessarily the newest by version.
 */
export function latestPublishedRelease(
  releases: readonly GithubRelease[],
): GithubRelease | null {
  const published = releases.filter((r) => !r.draft)
  if (published.length === 0) return null
  let latest = published[0]
  for (const r of published) {
    if (isNewerVersion(r.tag_name.replace(/^v/, ''), latest.tag_name.replace(/^v/, ''))) latest = r
  }
  return latest
}

/** Check GitHub releases (including prereleases) for a version newer than this build. */
async function checkForUpdate(): Promise<UpdateCheckResult> {
  const currentVersion = app.getVersion()
  const noUpdate: UpdateCheckResult = { updateAvailable: false, currentVersion, latestVersion: currentVersion, url: '' }

  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS)
    const res = await fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases?per_page=10`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Pi-Desktop' },
      signal: controller.signal,
    })
    clearTimeout(timer)
    if (!res.ok) return noUpdate

    const releases = (await res.json()) as GithubRelease[]
    const latest = latestPublishedRelease(releases)
    if (!latest) return noUpdate

    const latestVersion = latest.tag_name.replace(/^v/, '')
    return {
      updateAvailable: isNewerVersion(latestVersion, currentVersion),
      currentVersion,
      latestVersion,
      url: latest.html_url,
      name: latest.name ?? latest.tag_name,
    }
  } catch (err) {
    appLog.warn('updates', 'Update check failed', err)
    return noUpdate
  }
}

export function registerUpdateHandlers(ctx: IpcContext): void {
  ipcMain.handle(IPC_CHANNELS.UPDATE_CHECK, async (): Promise<UpdateCheckResult> => {
    return checkForUpdate()
  })

  ipcMain.handle(IPC_CHANNELS.UPDATE_CHECK_COMMIT, async (): Promise<CommitCheckResult> => {
    const settings = await loadAppSettings(ctx.workspaceManager)
    return checkBuildCommit({
      buildCommit: BUILD_COMMIT,
      repo: settings.commitUpdateRepo,
      branch: settings.commitUpdateBranch,
    })
  })
}

/** Shape of GitHub's compare endpoint as far as this check reads it. */
export interface GithubComparison {
  status?: string
  behind_by?: number
  base_commit?: { html_url?: string; sha?: string }
}

/**
 * Compare the commit this build came from against the repo's current commit.
 *
 * The release check cannot answer this: a checkout built from source reports the
 * version of the tag it descends from, so it says "up to date" while the binary
 * is however many commits behind. Compare the commit instead, and report only the
 * commits the repo has that the build does not — a build AHEAD of the branch is a
 * local commit, which is a normal working checkout, not a desync.
 */
export async function checkBuildCommit(options: {
  buildCommit: string
  repo: string
  branch: string
  fetchImpl?: typeof fetch
}): Promise<CommitCheckResult> {
  const { buildCommit, repo, branch } = options
  const fetchImpl = options.fetchImpl ?? fetch
  const unknown: CommitCheckResult = {
    buildCommit,
    latestCommit: '',
    behind: null,
    branch,
    repo,
    url: '',
  }

  // A build with no commit cannot be compared. Say so instead of calling it
  // current (which would hide the problem) or stale (which would invent one).
  if (!buildCommit.trim()) {
    return { ...unknown, error: 'This build carries no commit' }
  }

  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), UPDATE_CHECK_TIMEOUT_MS)
    const res = await fetchImpl(
      `https://api.github.com/repos/${repo}/compare/${branch}...${buildCommit}`,
      {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Pi-Desktop' },
        signal: controller.signal,
      },
    )
    clearTimeout(timer)
    if (!res.ok) {
      // 404 means the repo (or the build commit in it) is not visible to an
      // anonymous request — a private fork, or a build from a rewritten history.
      return { ...unknown, error: `GitHub returned ${res.status}` }
    }

    const comparison = (await res.json()) as GithubComparison
    const behind = commitsBehind(buildCommit, comparison)
    return {
      buildCommit,
      latestCommit: comparison.base_commit?.sha ?? '',
      behind,
      branch,
      repo,
      url: comparison.base_commit?.html_url ?? '',
    }
  } catch (err) {
    appLog.warn('updates', 'Commit check failed', err)
    return { ...unknown, error: err instanceof Error ? err.message : String(err) }
  }
}
