# Changesets

This folder holds [changesets](https://github.com/changesets/changesets): one Markdown file per pending
change, recording how `@noctcore/jobs` bumps and why. Add one with `bun run changeset` and commit it with
the change. A change that releases nothing (tests or docs inside the package) adds an empty one with
`bun run changeset --empty`.

During 0.x, a change that weakens a default or removes a check, or one that changes behaviour a running
app would notice (a job that ran before now refused, a different key in Redis), is `minor` with a
"Behaviour change" paragraph. New features are `minor`. Fixes are `patch`. From 1.0, breaking changes are
`major`. See `SECURITY.md`.

## The entry format

The text of a changeset is one entry of the release notes (the GitHub release, the root CHANGELOG.md and
the docs changelog page are all rendered from it):

```md
---
'@noctcore/jobs': minor
---

Add `dedupe.example()`, which drops a job whose key was enqueued in the last minute.

Behaviour change: an enqueue with the same key as a job from the last minute is now dropped.

Action needed: pass `dedupe.none()` to keep the old behaviour.

Docs: /guides/dedupe/

Any further paragraph is the entry's full text.
```

- The first paragraph is a one-line summary of at most 200 characters.
- `Behaviour change:` what a running app would notice or what can break on upgrade.
- `Action needed:` what a user has to do.
- `Docs:` one path on the docs site.

Each label starts its paragraph, written exactly as above, with the text on the same line. All three are
optional. `bun run check:changesets` checks every pending changeset, and the `changeset` workflow runs it
on every pull request. See the
[release notes guide](https://noctcore.github.io/harness/guides/release-notes/).
