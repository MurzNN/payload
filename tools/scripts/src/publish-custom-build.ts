/**
 * Build and publish a custom Payload package set to GitHub Packages.
 *
 * Examples:
 *   pnpm runts ./tools/scripts/src/publish-custom-build.ts --suffix murz
 *   pnpm runts ./tools/scripts/src/publish-custom-build.ts --version 3.97.0 --suffix murz.1
 *   pnpm runts ./tools/scripts/src/publish-custom-build.ts --from-tag custom-build-v3.97.0-murz
 *
 * GitHub Packages only accepts scoped names that match the repository owner, so
 * packages are published as `@<scope>/payload` and `@<scope>/payloadcms-<name>`.
 * Consuming apps keep the original import names by installing those packages
 * through npm aliases.
 */

import type { PackageDetails } from '@tools/releaser'
import type { ExecSyncOptions } from 'child_process'

import { PROJECT_ROOT, ROOT_PACKAGE_JSON } from '@tools/constants'
import { getPackageDetails } from '@tools/releaser'
import chalk from 'chalk'
import { execFileSync, execSync, spawnSync } from 'child_process'
import fs from 'fs/promises'
import minimist from 'minimist'
import { pathToFileURL } from 'node:url'
import os from 'os'
import path from 'path'

const GITHUB_PACKAGES_REGISTRY = 'https://npm.pkg.github.com'
const BASE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Z]+(?:[.-][0-9A-Z]+)*)?$/i
const SUFFIX_PATTERN = /^[0-9A-Z](?:[0-9A-Z.-]*[0-9A-Z])?$/i
const PUBLISHED_VERSION_PATTERN =
  /^\d+\.\d+\.\d+(?:-[0-9A-Z]+(?:[.-][0-9A-Z]+)*)?-[0-9A-Z](?:[0-9A-Z.-]*[0-9A-Z])?$/i
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const

type PackageJson = {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  name: string
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  publishConfig?: Record<string, unknown>
  repository?: { directory?: string; type?: string; url?: string } | string
  version: string
}

type CliArgs = {
  dryRun: boolean
  fromTag?: string
  owner?: string
  scope?: string
  skipBuild: boolean
  suffix?: string
  version?: string
}

type ResolvedBuild = {
  owner: string
  publishedVersion: string
  repo: string
  scope: string
  suffix: string
  version: string
}

const execOpts: ExecSyncOptions = { cwd: PROJECT_ROOT, stdio: 'inherit' }

main().catch((error) => {
  console.error(error)
  process.exit(1)
})

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const rootPackageJson = JSON.parse(await fs.readFile(ROOT_PACKAGE_JSON, 'utf8')) as {
    version: string
  }
  const resolved = resolveBuild({ args, rootVersion: rootPackageJson.version })
  const packages = await getPublishablePackages()
  const nameMap = createNameMap({
    originalNames: packages.map((pkg) => pkg.name),
    scope: resolved.scope,
  })

  header('Custom Payload build')
  info(`Repository: ${resolved.owner}/${resolved.repo}`)
  info(`Scope: @${resolved.scope}`)
  info(`Version: ${resolved.publishedVersion}`)
  info(`Dist-tag: ${resolved.suffix}`)
  info(`Packages: ${packages.length}`)

  const originals = new Map<string, string>()
  const npmrcPath = path.join(os.tmpdir(), `payload-custom-build-${process.pid}.npmrc`)

  const restore = async () => {
    await restoreManifests(originals)
    await fs.rm(npmrcPath, { force: true })
  }

  const onSignal = () => {
    void restore().finally(() => process.exit(1))
  }

  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)

  try {
    if (!args.skipBuild) {
      header('Building packages')
      // `pnpm runts` disables Node type stripping for this process tree.
      // Payload's `prepare.mjs` imports `publishList.ts` with plain Node, so the
      // monorepo build must run with the same NODE_OPTIONS as official CI.
      execSync('pnpm run build:all', {
        ...execOpts,
        env: envForPayloadBuild(),
      })
    }

    if (!args.dryRun) {
      await writeNpmAuth({ npmrcPath, scope: resolved.scope })
    }

    header('Rewriting package manifests')
    await rewriteManifests({
      nameMap,
      originals,
      packages,
      publishedVersion: resolved.publishedVersion,
      repoUrl: `https://github.com/${resolved.owner}/${resolved.repo}.git`,
    })

    header(args.dryRun ? 'Dry-run publish' : 'Publishing packages')
    publishPackages({
      dryRun: args.dryRun,
      npmrcPath: args.dryRun ? undefined : npmrcPath,
      packages,
      suffix: resolved.suffix,
    })

    const snippet = createConsumerSnippet({
      nameMap,
      packages,
      publishedVersion: resolved.publishedVersion,
      scope: resolved.scope,
    })
    header('Consumer install')
    console.log(snippet)
    await writeGitHubSummary(snippet)
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await restore()
  }

  header('Done')
}

function parseArgs(argv: string[]): CliArgs {
  const parsed = minimist(argv, {
    boolean: ['dry-run', 'skip-build'],
    string: ['from-tag', 'owner', 'scope', 'suffix', 'version'],
  })

  return {
    dryRun: Boolean(parsed['dry-run']),
    fromTag: parsed['from-tag'] || undefined,
    owner: parsed.owner || undefined,
    scope: parsed.scope || undefined,
    skipBuild: Boolean(parsed['skip-build']),
    suffix: parsed.suffix || undefined,
    version: parsed.version || undefined,
  }
}

function resolveBuild({
  args,
  rootVersion,
}: {
  args: CliArgs
  rootVersion: string
}): ResolvedBuild {
  let version = args.version
  let suffix = args.suffix

  if (args.fromTag) {
    const parsedTag = parseCustomBuildTag({ rootVersion, tag: args.fromTag })
    version = parsedTag.version
    suffix = parsedTag.suffix
  }

  if (!suffix) {
    throw new Error(
      'Missing --suffix. Example: pnpm runts ./tools/scripts/src/publish-custom-build.ts --suffix murz',
    )
  }

  version ??= rootVersion

  if (!BASE_VERSION_PATTERN.test(version)) {
    throw new Error(
      `Invalid --version "${version}". Expected a version like 3.97.0 or 4.0.0-canary.14`,
    )
  }

  if (!SUFFIX_PATTERN.test(suffix)) {
    throw new Error(
      `Invalid --suffix "${suffix}". Use letters, numbers, dots, or hyphens, for example murz or murz.1`,
    )
  }

  const publishedVersion = `${version}-${suffix}`
  if (!PUBLISHED_VERSION_PATTERN.test(publishedVersion)) {
    throw new Error(`Invalid published version "${publishedVersion}"`)
  }

  const remote = parseGitHubRemote(args.owner)
  const scope = (args.scope || remote.owner).toLowerCase()

  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(scope)) {
    throw new Error(`Invalid npm scope "${scope}"`)
  }

  return {
    owner: remote.owner,
    publishedVersion,
    repo: remote.repo,
    scope,
    suffix,
    version,
  }
}

function parseCustomBuildTag({ rootVersion, tag }: { rootVersion: string; tag: string }): {
  suffix: string
  version: string
} {
  const prefix = `custom-build-v${rootVersion}-`
  if (!tag.startsWith(prefix) || tag.length === prefix.length) {
    throw new Error(
      `Invalid tag "${tag}". Expected custom-build-v${rootVersion}-<suffix>, for example custom-build-v${rootVersion}-murz`,
    )
  }

  return {
    suffix: tag.slice(prefix.length),
    version: rootVersion,
  }
}

function parseGitHubRemote(ownerOverride?: string): { owner: string; repo: string } {
  if (process.env.GITHUB_REPOSITORY) {
    const [owner, repo] = process.env.GITHUB_REPOSITORY.split('/')
    if (owner && repo) {
      return { owner: ownerOverride || owner, repo }
    }
  }

  const remoteUrl = execFileSync('git', ['remote', 'get-url', 'origin'], {
    cwd: PROJECT_ROOT,
    encoding: 'utf8',
  }).trim()

  const match = remoteUrl.match(/github\.com[:/](?<owner>[^/]+)\/(?<repo>[^/.]+)(?:\.git)?$/)
  if (!match?.groups?.owner || !match.groups.repo) {
    throw new Error(`Could not parse GitHub owner/repo from origin remote "${remoteUrl}"`)
  }

  return {
    owner: ownerOverride || match.groups.owner,
    repo: match.groups.repo,
  }
}

async function getPublishablePackages(): Promise<PackageDetails[]> {
  const packagePublishList = await loadPublishList()
  const packages = await getPackageDetails([...packagePublishList])
  const packagesByShortName = new Map(packages.map((pkg) => [pkg.shortName, pkg]))
  const ordered = packagePublishList.flatMap((shortName) => {
    const pkg = packagesByShortName.get(shortName)
    return pkg ? [pkg] : []
  })

  if (ordered.length !== packagePublishList.length) {
    throw new Error('Could not resolve every package in the publish list')
  }

  return ordered
}

async function loadPublishList(): Promise<string[]> {
  const publishListUrl = pathToFileURL(
    path.join(PROJECT_ROOT, 'tools/releaser/src/lib/publishList.ts'),
  ).href
  const publishListModule = (await import(publishListUrl)) as { packagePublishList: string[] }
  return [...publishListModule.packagePublishList]
}

function createNameMap({
  originalNames,
  scope,
}: {
  originalNames: string[]
  scope: string
}): Map<string, string> {
  return new Map(originalNames.map((name) => [name, toScopedPackageName({ name, scope })]))
}

function toScopedPackageName({ name, scope }: { name: string; scope: string }): string {
  if (name.startsWith('@payloadcms/')) {
    return `@${scope}/payloadcms-${name.slice('@payloadcms/'.length)}`
  }

  return `@${scope}/${name}`
}

async function rewriteManifests({
  nameMap,
  originals,
  packages,
  publishedVersion,
  repoUrl,
}: {
  nameMap: Map<string, string>
  originals: Map<string, string>
  packages: PackageDetails[]
  publishedVersion: string
  repoUrl: string
}): Promise<void> {
  for (const pkg of packages) {
    const packageJsonPath = path.join(PROJECT_ROOT, pkg.packagePath, 'package.json')
    const original = await fs.readFile(packageJsonPath, 'utf8')
    originals.set(packageJsonPath, original)

    const manifest = JSON.parse(original) as PackageJson
    const scopedName = nameMap.get(manifest.name)
    if (!scopedName) {
      throw new Error(`No scoped name mapping for ${manifest.name}`)
    }

    manifest.name = scopedName
    manifest.version = publishedVersion
    rewriteDependencyFields({ manifest, nameMap, publishedVersion })
    rewriteRepository({ manifest, repoUrl })
    manifest.publishConfig = {
      ...(manifest.publishConfig ?? {}),
      registry: GITHUB_PACKAGES_REGISTRY,
    }

    await fs.writeFile(packageJsonPath, `${JSON.stringify(manifest, null, 2)}\n`)
    info(`${pkg.name} -> ${scopedName}@${publishedVersion}`)
  }
}

function rewriteDependencyFields({
  manifest,
  nameMap,
  publishedVersion,
}: {
  manifest: PackageJson
  nameMap: Map<string, string>
  publishedVersion: string
}): void {
  for (const field of DEPENDENCY_FIELDS) {
    const deps = manifest[field]
    if (!deps) {
      continue
    }

    const rewritten: Record<string, string> = {}
    for (const [name, spec] of Object.entries(deps)) {
      const scopedName = nameMap.get(name)
      if (!scopedName) {
        rewritten[name] = spec
        continue
      }

      rewritten[scopedName] = publishedVersion
    }

    manifest[field] = rewritten
  }
}

function rewriteRepository({
  manifest,
  repoUrl,
}: {
  manifest: PackageJson
  repoUrl: string
}): void {
  if (typeof manifest.repository === 'string') {
    manifest.repository = repoUrl
    return
  }

  manifest.repository = {
    ...(manifest.repository ?? { type: 'git' }),
    type: manifest.repository?.type ?? 'git',
    url: repoUrl,
  }
}

async function restoreManifests(originals: Map<string, string>): Promise<void> {
  for (const [packageJsonPath, original] of originals) {
    await fs.writeFile(packageJsonPath, original)
  }
}

async function writeNpmAuth({
  npmrcPath,
  scope,
}: {
  npmrcPath: string
  scope: string
}): Promise<void> {
  const token = resolveAuthToken()
  const contents = [
    `@${scope}:registry=${GITHUB_PACKAGES_REGISTRY}`,
    `//npm.pkg.github.com/:_authToken=${token}`,
    '',
  ].join('\n')

  await fs.writeFile(npmrcPath, contents, { mode: 0o600 })
}

function resolveAuthToken(): string {
  const envToken = process.env.NODE_AUTH_TOKEN || process.env.GITHUB_TOKEN
  if (envToken) {
    return envToken
  }

  if (process.env.GITHUB_ACTIONS === 'true') {
    throw new Error('GITHUB_TOKEN or NODE_AUTH_TOKEN is required in GitHub Actions')
  }

  ensureLocalPackageScopes()
  const token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim()
  if (!token) {
    throw new Error('Could not read a GitHub token from gh. Run gh auth login and try again.')
  }

  return token
}

function ensureLocalPackageScopes(): void {
  const statusResult = spawnSync('gh', ['auth', 'status'], {
    encoding: 'utf8',
  })
  const status = `${statusResult.stdout ?? ''}${statusResult.stderr ?? ''}`
  if (statusResult.status !== 0) {
    throw new Error('GitHub CLI is not authenticated. Run gh auth login and try again.')
  }

  const scopesLine = status
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.includes('Token scopes:'))

  // GitHub treats write:packages as including read access, and `gh auth status`
  // often lists only write:packages after a successful refresh.
  const hasWrite = Boolean(scopesLine?.includes('write:packages'))
  const hasRead = Boolean(scopesLine?.includes('read:packages')) || hasWrite
  if (hasRead && hasWrite) {
    return
  }

  header('Refreshing GitHub token scopes for Packages')
  execFileSync(
    'gh',
    ['auth', 'refresh', '--hostname', 'github.com', '-s', 'read:packages,write:packages'],
    {
      stdio: 'inherit',
    },
  )
}

function publishPackages({
  dryRun,
  npmrcPath,
  packages,
  suffix,
}: {
  dryRun: boolean
  npmrcPath?: string
  packages: PackageDetails[]
  suffix: string
}): void {
  for (const pkg of packages) {
    const packageDir = path.join(PROJECT_ROOT, pkg.packagePath)
    const args = [
      'publish',
      '--no-git-checks',
      '--registry',
      GITHUB_PACKAGES_REGISTRY,
      '--tag',
      suffix,
    ]

    if (dryRun) {
      args.push('--dry-run')
    }

    info(`${dryRun ? 'Dry-run publishing' : 'Publishing'} ${pkg.packagePath}`)
    execFileSync('pnpm', args, {
      cwd: packageDir,
      env: {
        ...process.env,
        ...(npmrcPath ? { NPM_CONFIG_USERCONFIG: npmrcPath } : {}),
      },
      stdio: 'inherit',
    })
  }
}

function createConsumerSnippet({
  nameMap,
  packages,
  publishedVersion,
  scope,
}: {
  nameMap: Map<string, string>
  packages: PackageDetails[]
  publishedVersion: string
  scope: string
}): string {
  const aliases = packages
    .map((pkg) => {
      const scopedName = nameMap.get(pkg.name)
      return `    "${pkg.name}": "npm:${scopedName}@${publishedVersion}"`
    })
    .join(',\n')

  return [
    'Add this to the consuming app `.npmrc`:',
    '',
    `@${scope}:registry=${GITHUB_PACKAGES_REGISTRY}`,
    '//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}',
    '',
    'Then alias every Payload dependency in `package.json`:',
    '',
    '{',
    '  "dependencies": {',
    aliases,
    '  }',
    '}',
    '',
  ].join('\n')
}

async function writeGitHubSummary(snippet: string): Promise<void> {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY
  if (!summaryPath) {
    return
  }

  await fs.appendFile(summaryPath, `## Custom Payload build\n\n\`\`\`\n${snippet}\`\`\`\n`)
}

/**
 * Keep `runts` flags on the publish script itself, but do not pass
 * `--no-experimental-strip-types` into `pnpm run build:all`.
 */
function envForPayloadBuild(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  const nodeOptions = env.NODE_OPTIONS?.split(/\s+/).filter(
    (option) => option && option !== '--no-experimental-strip-types',
  )

  if (nodeOptions?.length) {
    env.NODE_OPTIONS = nodeOptions.join(' ')
  } else {
    delete env.NODE_OPTIONS
  }

  return env
}

function header(message: string): void {
  console.log(chalk.bold.green(`\n${message}\n`))
}

function info(message: string): void {
  console.log(chalk.white(message))
}
