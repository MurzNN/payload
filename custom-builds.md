# Custom Payload builds

This fork can publish a patched Payload release to GitHub Packages so other projects can install it without changing application imports.

GitHub Packages only accepts scoped package names that match the GitHub owner. Official names such as `payload` and `@payloadcms/ui` cannot be published there. Custom builds are therefore published as `@<scope>/payload` and `@<scope>/payloadcms-<name>`. Consuming apps keep the original import names by installing those packages through npm aliases.

Example for owner `MurzNN`, version `3.97.0`, and suffix `murz`:

| Official package         | Custom package                  |
| ------------------------ | ------------------------------- |
| `payload`                | `@murznn/payload`               |
| `@payloadcms/ui`         | `@murznn/payloadcms-ui`         |
| `@payloadcms/db-mongodb` | `@murznn/payloadcms-db-mongodb` |
| `create-payload-app`     | `@murznn/create-payload-app`    |

The published version is always `<version>-<suffix>`, for example `3.97.0-murz` or `4.0.0-canary.14-murz`.

## Add this tooling to another branch

`feat/custom-builds` is an orphan branch with a single commit. It contains only the custom-build files, not the Payload history. Merge it into any branch based on `3.x` or `main`:

```bash
git checkout your-feature-branch
git merge --allow-unrelated-histories feat/custom-builds
```

The commit only adds new files, so it does not rewrite `package.json` or other shared Payload files. After the merge, publish with the command in the next section.

## Publish a new build

The publish script builds every package in the official Payload publish list, rewrites the manifests for GitHub Packages, publishes them, then restores the original `package.json` files. Do not commit those temporary rewrites.

### Prerequisites

1. Use a fork, not `payloadcms/payload`. The GitHub Actions workflow refuses to run on the upstream repository.
2. Authenticate GitHub CLI with Packages access:

```bash
gh auth login
gh auth refresh --hostname github.com -s read:packages,write:packages
```

3. Install dependencies from the repository root:

```bash
pnpm install
```

### Publish locally

From the repository root:

```bash
pnpm runts ./tools/scripts/src/publish-custom-build.ts --suffix murz
```

`--version` defaults to the root `package.json` version. Override it when needed:

```bash
pnpm runts ./tools/scripts/src/publish-custom-build.ts --version 3.97.0 --suffix murz
```

Useful flags:

| Flag                  | Purpose                                                                              |
| --------------------- | ------------------------------------------------------------------------------------ |
| `--suffix <suffix>`   | Required unless `--from-tag` is set. Becomes the npm prerelease suffix and dist-tag. |
| `--version <version>` | Base version. Defaults to the root `package.json` version.                           |
| `--from-tag <tag>`    | Parse `custom-build-v<version>-<suffix>`.                                            |
| `--scope <scope>`     | npm scope. Defaults to the GitHub owner, lowercased.                                 |
| `--owner <owner>`     | GitHub owner used in `repository.url`. Defaults to `origin`.                         |
| `--dry-run`           | Build, rewrite, and pack without uploading.                                          |
| `--skip-build`        | Reuse an existing `pnpm run build:all` output.                                       |

npm versions are immutable. To publish another build of the same Payload version, use a new suffix such as `murz.1`.

After a successful publish, the script prints the consumer `.npmrc` and alias snippet for that build.

### Publish from GitHub Actions

The workflow [`.github/workflows/publish-custom-build.yml`](.github/workflows/publish-custom-build.yml) builds and publishes when a matching tag is pushed. The workflow file must already be present on the tagged commit.

```bash
git tag custom-build-v3.97.0-murz
git push origin custom-build-v3.97.0-murz
```

Tag format:

```text
custom-build-v<version>-<suffix>
```

`<version>` must match the root `package.json` version of the tagged commit. Examples:

- `custom-build-v3.97.0-murz` publishes `3.97.0-murz`
- `custom-build-v3.97.0-murz.1` publishes `3.97.0-murz.1`
- `custom-build-v4.0.0-canary.14-murz` publishes `4.0.0-canary.14-murz`

You can also run the workflow manually from the Actions tab with `version`, `suffix`, and optional `dry_run` inputs.

The first publish creates private packages. Give consuming users or CI read access to those packages, or change the package visibility in GitHub.

## Use a custom build in an app

Application imports stay the same:

```ts
import { buildConfig } from 'payload'
import { mongooseAdapter } from '@payloadcms/db-mongodb'
```

Only registry auth and `package.json` dependency values change.

### 1. Authenticate to GitHub Packages

Create a GitHub personal access token (classic) with `read:packages`. In the consuming app, add or update `.npmrc`:

```ini
@murznn:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

Replace `murznn` with the GitHub owner scope of the custom build, lowercased. Set `GITHUB_TOKEN` in the local environment or CI secrets. Do not commit the token.

GitHub Packages requires authentication even for public packages.

### 2. Alias every Payload dependency

Replace each official Payload dependency with an npm alias that still uses the original package name. Alias every Payload package the app depends on, including transitive packages such as `@payloadcms/translations`. If a package is left on the official version, the app may install a mix of official and custom builds.

Before:

```json
{
  "dependencies": {
    "@payloadcms/db-mongodb": "3.97.0",
    "@payloadcms/next": "3.97.0",
    "@payloadcms/richtext-lexical": "3.97.0",
    "@payloadcms/translations": "3.97.0",
    "@payloadcms/ui": "3.97.0",
    "payload": "3.97.0"
  }
}
```

After:

```json
{
  "dependencies": {
    "@payloadcms/db-mongodb": "npm:@murznn/payloadcms-db-mongodb@3.97.0-murz",
    "@payloadcms/next": "npm:@murznn/payloadcms-next@3.97.0-murz",
    "@payloadcms/richtext-lexical": "npm:@murznn/payloadcms-richtext-lexical@3.97.0-murz",
    "@payloadcms/translations": "npm:@murznn/payloadcms-translations@3.97.0-murz",
    "@payloadcms/ui": "npm:@murznn/payloadcms-ui@3.97.0-murz",
    "payload": "npm:@murznn/payload@3.97.0-murz"
  }
}
```

Use the same custom version for every aliased package. Then reinstall:

```bash
pnpm install
```

If the lockfile still resolves official packages, delete `node_modules` and the lockfile, then install again.

### 3. Confirm the custom packages are installed

```bash
node -e "console.log(require('./node_modules/payload/package.json').name, require('./node_modules/payload/package.json').version)"
node -e "console.log(require('./node_modules/@payloadcms/db-mongodb/package.json').name, require('./node_modules/@payloadcms/db-mongodb/package.json').version)"
```

Expected output for the example build:

```text
@murznn/payload 3.97.0-murz
@murznn/payloadcms-db-mongodb 3.97.0-murz
```

## Switch back to official packages

1. Restore the original dependency versions in `package.json`:

```json
{
  "dependencies": {
    "@payloadcms/db-mongodb": "3.97.0",
    "@payloadcms/next": "3.97.0",
    "@payloadcms/richtext-lexical": "3.97.0",
    "@payloadcms/translations": "3.97.0",
    "@payloadcms/ui": "3.97.0",
    "payload": "3.97.0"
  }
}
```

2. Remove the GitHub Packages lines from `.npmrc`:

```ini
@murznn:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
```

Keep any unrelated `.npmrc` settings.

3. Reinstall from the public npm registry:

```bash
rm -rf node_modules pnpm-lock.yaml
pnpm install
```

4. Confirm the official packages are installed:

```bash
node -e "console.log(require('./node_modules/payload/package.json').name, require('./node_modules/payload/package.json').version)"
```

Expected output:

```text
payload 3.97.0
```
