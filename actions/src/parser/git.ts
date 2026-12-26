import { mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { simpleGit, type SimpleGit } from 'simple-git'
import { compareVersions } from '../version'
import { tagToVersion } from './github'

export interface LatestTag {
  /** The tag, as named upstream */
  tag: string
  /** The PKGBUILD version for the tag */
  version: string
}

/** Git environment that fails instead of prompting for credentials. */
export function gitEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value
    }
  }
  return { ...env, GIT_TERMINAL_PROMPT: '0' }
}

/** A git command that prints nothing for this long is killed. */
export const GIT_BLOCK_TIMEOUT_MS = 2 * 60 * 1000

/**
 * Creates a git client that never prompts for credentials and gives up on a
 * stalled host.
 *
 * @param baseDir - The directory to run in (the current one by default)
 */
export function newGit(baseDir?: string): SimpleGit {
  return simpleGit({
    ...(baseDir ? { baseDir } : {}),
    timeout: { block: GIT_BLOCK_TIMEOUT_MS }
  }).env(gitEnv())
}

/**
 * Lists the tags of a git repository, whatever the host.
 *
 * @param url - The repository URL
 */
export async function listGitTags(url: string): Promise<string[]> {
  const output = await newGit().listRemote(['--tags', '--refs', url])

  return output
    .split('\n')
    .map(line => line.split('\t')[1])
    .filter((ref): ref is string => Boolean(ref))
    .map(ref => ref.replace(/^refs\/tags\//, ''))
}

/**
 * Picks the highest version among the tags that match `tagRegex`.
 *
 * @param tags - The tags to choose from
 * @param tagRegex - Only consider tags matching this regex
 * @param versionRegex - Regex whose first capture group is the version within
 *   a tag (e.g. `^(\d+\.\d+\.\d+)-alt\d+$`); tags that don't match are ignored
 * @throws {Error} If no tag matches
 */
export function selectLatestTag(
  tags: string[],
  tagRegex?: string,
  versionRegex?: string
): LatestTag {
  const tagMatcher = tagRegex ? new RegExp(tagRegex) : undefined
  const versionMatcher = versionRegex ? new RegExp(versionRegex) : undefined
  let best: { tag: string; key: string } | undefined

  for (const tag of tags) {
    if (tagMatcher && !tagMatcher.test(tag)) {
      continue
    }

    let key = tag
    if (versionMatcher) {
      const match = versionMatcher.exec(tag)
      if (!match?.[1]) {
        continue
      }
      key = match[1]
    }

    // Compare by version first and by the whole tag on a tie (e.g. -alt1 < -alt2)
    const order = best ? compareVersions(key, best.key) : 1
    if (
      !best ||
      order > 0 ||
      (order === 0 && compareVersions(tag, best.tag) > 0)
    ) {
      best = { tag, key }
    }
  }

  if (!best) {
    throw new Error(
      `No tags matching ${[tagRegex, versionRegex].filter(Boolean).join(' / ') || 'any pattern'}`
    )
  }

  return { tag: best.tag, version: tagToVersion(best.key) }
}

/**
 * Finds the latest version of a git repository from its tags.
 *
 * @param url - The repository URL
 * @param tagRegex - Only consider tags matching this regex
 * @param versionRegex - Regex whose first capture group is the version within a tag
 */
export async function findLatestGitTag(
  url: string,
  tagRegex?: string,
  versionRegex?: string
): Promise<LatestTag> {
  try {
    return selectLatestTag(await listGitTags(url), tagRegex, versionRegex)
  } catch (error) {
    throw new Error(
      `Failed to find the latest tag of ${url}: ${error instanceof Error ? error.message : error}`
    )
  }
}

/**
 * Finds the head of a branch, for upstreams that publish no tags. The version
 * starts with the commit date, so pacman sees newer commits as upgrades.
 *
 * @param url - The repository URL
 * @param branch - The branch to follow
 * @returns The full commit hash as `tag`, and the PKGBUILD version
 */
export async function findLatestGitCommit(
  url: string,
  branch: string
): Promise<LatestTag> {
  const dir = await mkdtemp(join(tmpdir(), 'pkgupdate-'))
  try {
    await newGit().clone(url, dir, [
      '--depth=1',
      '--filter=blob:none',
      '--no-checkout',
      '--quiet',
      '--branch',
      branch
    ])
    const output = await newGit(dir).raw(['log', '-1', '--format=%H %ct'])
    const [commit, seconds] = output.trim().split(' ')
    const stamp = new Date(Number(seconds) * 1000)
      .toISOString()
      .replace(/\D/g, '')
      .slice(0, 12)
    return { tag: commit, version: `r${stamp}.g${commit.slice(0, 7)}` }
  } catch (error) {
    throw new Error(
      `Failed to find the head of ${branch} in ${url}: ${error instanceof Error ? error.message : error}`
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
