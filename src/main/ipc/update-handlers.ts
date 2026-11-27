import { ipcMain, app } from 'electron'
import type { UpdateCheckResult } from '../../shared/ipc-contracts'
import { IPC_CHANNELS } from '../../shared/ipc-contracts'
import { isNewerVersion } from '../../shared/version-compare'
import { appLog } from '../app-log'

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

export function registerUpdateHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.UPDATE_CHECK, async (): Promise<UpdateCheckResult> => {
    return checkForUpdate()
  })
}
