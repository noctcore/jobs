# Releasing

Releases are made by the `release` workflow (`.github/workflows/release.yml`) with
[changesets](https://github.com/changesets/changesets). Publishing goes through npm trusted
publishing (GitHub OIDC), so there is no npm token anywhere, and every version carries provenance.

## The flow

1. **Pull requests carry a changeset.** A PR that changes the package runs `bun run changeset`,
   in the entry format of [.changeset/README.md](.changeset/README.md); a PR that releases nothing
   runs `bun run changeset --empty`. The `changeset status` check enforces it, and
   `bun run check:changesets` fails a changeset that breaks the format.
2. **Merging to `main` opens or updates the "Version Packages" PR.** A `plan` job reads the tree
   (`bun scripts/release-plan.ts`); with changesets pending, the `version` job runs
   `bun run version-packages` (which runs `harness release-notes version`). It bumps the version,
   writes the package CHANGELOG, records the publish run in `changelog/releases.json` and rewrites
   the root `CHANGELOG.md`, so the PR shows the exact notes. It then refreshes `bun.lock`.
3. **Review the Version Packages PR.** Check the version and the notes. Edit a changeset on
   `main` if the wording is wrong, and the PR updates itself. The PR is pushed with `GITHUB_TOKEN`,
   so GitHub starts no CI for it: close and reopen it (or push an empty commit to its branch) so
   the required checks run.
4. **Merging the Version Packages PR publishes, after an approval.** With no changesets pending and
   a version that npm does not have, the `publish` job starts and waits for the `release`
   environment's required reviewer. Once approved it builds and tests, then runs
   `bun run release` (`changeset publish`). The new version goes to npm with provenance, the
   workflow pushes a `@noctcore/jobs@<version>` tag, and the step after it creates one GitHub
   release for the publish run, named and tagged by the date of its version step
   (`2026-12-02`; a second run that day is `2026-12-02.2`), listing every package and version it
   published.

If the publish worked but the GitHub release was not created, run the `release` workflow by hand
from `main`: with no changesets pending, the `publish` job starts, and once approved it creates the
missing release for the newest run when every
per-package tag of it exists, and does nothing when the release is already there. The docs
changelog page (`/changelog/`) is rebuilt from the same data file.

Pending changesets combine: two minors waiting at once release as one minor. Merge the Version
Packages PR between them to keep them as separate versions.

The release jobs run only on `main`. Never run `npm publish` by hand for a real version and never
push release tags by hand.

## When a publish fails or is rejected

Re-run the original run from the Actions page. A re-run plans at that run's own commit, and
`changeset publish` publishes only what is not on npm yet. After a publish that stopped part way,
the GitHub release may then need one manual run from `main`.

A manual run does not replace the re-run once a new changeset has landed on `main`: it sees the
pending changeset, takes the Version Packages path and publishes nothing.

## The release approval

`release.yml` has three jobs. `plan` (read only) picks the path. `version` (write token, no OIDC)
opens or updates the Version Packages PR, with no approval. `publish` is the only job with
`id-token: write` and the only one in `environment: release`. It runs only when no changesets are
pending and either a public package's version is not on npm or the run is a manual one from `main`.
It stops until the environment's required reviewer approves the run in the Actions UI (or a
repository admin bypasses the protection). A push with nothing to publish skips it, and so does any
run with changesets pending, manual or not.

A run waiting for approval holds the workflow's concurrency group, and the group never cancels a run
in flight, so later pushes to `main` queue behind it: the Version Packages PR is not updated until
the waiting run is approved, rejected or cancelled.

npm can show a new version a few minutes after the publish, so the plan also counts a version as
published when its `@noctcore/jobs@<version>` tag exists on origin.

## Checks before a release

`bun run check:package` (publint and arethetypeswrong) and `bun run release:dry-run` (build, then
`npm publish --dry-run`) show what would be published. The package ships only `dist`, `README.md`,
`LICENSE` and `package.json`.

## Owner-only steps

### Once, to set up the repository

1. Create the public repository `noctcore/jobs` and push `main`.
2. Copy the settings of `noctcore/auth`:
   - the `main` ruleset: pull request required, the required checks
     `build · lint · typecheck · package shape`, `test`, `test · windows`, `integration · redis`,
     `peer range floor (nest 11.0.0, bullmq 6.3.0, ioredis 5.4.0)` and `changeset status`, no force
     push, no deletion;
   - Actions: "Allow GitHub Actions to create and approve pull requests" on (the Version Packages
     PR), and workflow permissions read-only by default (each workflow asks for what it needs);
   - private vulnerability reporting, Dependabot alerts and security updates, secret scanning and
     push protection on; Discussions as on auth.
3. Create the labels the workflows and templates use (the labeler never creates one):
   `release`, `dependencies`, `ci`, `bug`, `enhancement`, `pkg: jobs`, `area: testing`,
   `area: docs`.

### Once, for the release approval

1. Keep the `release` environment (repository Settings, Environments): the owner as required
   reviewer, deployment branches limited to `main`. A job that names an environment that does not
   exist makes GitHub create it with no protection.
2. Right after the change that adds the environment is merged, delete every trusted publisher
   connection that names no environment, on every package at once. Until then the approval is not
   enforced: anyone who can push a branch could run a `release.yml` without `environment:` and
   without the `main` guard. With the connection gone, publishing fails closed until step 3. (The
   npm docs list the environment as an optional field of a connection and do not say what one
   without it accepts, so both sentences are inferences.) Run these logged in to npm with 2FA:

   ```sh
   npx npm@12 trust list @noctcore/jobs
   npx npm@12 trust revoke @noctcore/jobs --id=<id of each entry without the release environment>
   npx npm@12 trust list @noctcore/jobs
   ```

3. Add the connection bound to `release`, with `npm publish` allowed, only while that package's
   `publish` run is waiting for approval, then approve the run. A new connection expires if it has
   not published within 2 days, and an expired one must be deleted before a new one is added.

   ```sh
   npx npm@12 trust github @noctcore/jobs --repo noctcore/jobs --file release.yml --env release --allow-publish
   npx npm@12 trust list @noctcore/jobs
   ```

   Packages that are released separately are bound separately, each at its own first publish after
   this change. Packages in one fixed version group publish together and are bound together.

### Once, for the first publish

npm only lets you register a trusted publisher on a package that exists, so the name is created
first, then the workflow publishes 0.1.0.

1. Create the package with a placeholder, from a clean directory outside the repository, logged in
   with 2FA:

   ```sh
   mkdir jobs-placeholder && cd jobs-placeholder
   printf '{ "name": "@noctcore/jobs", "version": "0.0.1", "description": "Placeholder; the first release is 0.1.0.", "license": "MIT", "repository": { "type": "git", "url": "git+https://github.com/noctcore/jobs.git" } }\n' > package.json
   printf '# @noctcore/jobs\n\nPlaceholder. See https://github.com/noctcore/jobs\n' > README.md
   npm publish --access public
   npm deprecate @noctcore/jobs@0.0.1 "Placeholder, use 0.1.0 or later."
   ```

2. Register the trusted publisher, either on npmjs.com (package, Settings, Trusted publisher,
   GitHub Actions: organization or user `noctcore`, repository `jobs`, workflow `release.yml`,
   environment `release`, with `npm publish` allowed) or from the command line:

   ```sh
   npx npm@12 trust github @noctcore/jobs --repo noctcore/jobs --file release.yml --env release --allow-publish
   ```

   Run the first CI publish soon after: a trust configuration that has never been used can expire
   (about two days at the time of writing), and then it has to be registered again.
3. On the package's npm settings, set publishing access to "Require two-factor authentication and
   disallow tokens", so trusted publishing is the only way in.
4. Merge the first pull request into `main` (it carries `.changeset/first-release.md`). The release
   workflow opens the Version Packages PR for `0.1.0`; review the changelog and merge it. The
   workflow publishes `@noctcore/jobs@0.1.0` (after the approval) with provenance, tags it and creates the GitHub
   release.
5. Check the result: `npm view @noctcore/jobs@0.1.0 dist.attestations` shows the provenance, and
   the npm page shows the "Built and signed on GitHub Actions" badge.

### Every release

- Merge the Version Packages PR, then approve the `publish` run waiting on the `release`
  environment. Nothing else publishes.
- Moving dist-tags needs an interactive npm login with 2FA (trusted publishing only covers
  `npm publish`).
