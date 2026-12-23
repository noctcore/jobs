import { afterEach, describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isPublished,
  parseTags,
  planRelease,
  releaseTag,
  runCommand,
  type Manifest,
  type Runner,
} from './release-plan.js';

const manifest: Manifest = { name: '@noctcore/jobs', version: '0.4.0' };
const notFound = { status: 1, stdout: '', stderr: 'npm error code E404' };

function runner(result: { status: number | null; stdout: string; stderr: string }): Runner {
  return () => result;
}

const quiet = (): void => {};

describe('release plan', () => {
  test('npm showing the version counts as published without asking git', () => {
    const run = runner({ status: 0, stdout: '0.4.0\n', stderr: '' });

    expect(
      isPublished(manifest, run, () => {
        throw new Error('git must not be asked');
      }),
    ).toBe(true);
  });

  test('exit 0 with other output is an error, not a publish', () => {
    const run = runner({ status: 0, stdout: '0.3.0\n', stderr: '' });

    expect(() => isPublished(manifest, run, () => new Set())).toThrow('returned');
  });

  test('E404 with the per-package tag counts as published and prints a note', () => {
    const lines: string[] = [];
    const tags = new Set(['@noctcore/jobs@0.4.0']);

    expect(
      isPublished(
        manifest,
        runner(notFound),
        () => tags,
        (line) => lines.push(line),
      ),
    ).toBe(true);

    expect(lines[0]).toContain('tag @noctcore/jobs@0.4.0 exists');
  });

  test('E404 with only the combined v tag is still unpublished', () => {
    expect(isPublished(manifest, runner(notFound), () => new Set(['v0.4.0']), quiet)).toBe(false);
  });

  test('E404 with no tag for this version is unpublished', () => {
    const tags = new Set(['@noctcore/jobs@0.3.0', 'v0.3.0']);

    expect(isPublished(manifest, runner(notFound), () => tags, quiet)).toBe(false);
  });

  test('other npm failures fail the run', () => {
    const run = runner({ status: 1, stdout: '', stderr: 'npm error code ENOTFOUND' });

    expect(() => isPublished(manifest, run, () => new Set())).toThrow('npm view failed');
  });

  test('a hostile name or version never reaches a command', () => {
    const run: Runner = () => {
      throw new Error('no command may run');
    };

    const none = (): Set<string> => new Set();

    expect(() => isPublished({ name: '@a/b; rm -rf', version: '1.0.0' }, run, none)).toThrow(
      'unexpected package name',
    );

    expect(() => isPublished({ name: '@a/b', version: '1.0.0 && x' }, run, none)).toThrow(
      'unexpected package name',
    );
  });

  test('parseTags reads ls-remote output and folds peeled lines', () => {
    const output = [
      'abc\trefs/tags/v0.4.0',
      'def\trefs/tags/@noctcore/jobs@0.4.0',
      'def\trefs/tags/@noctcore/jobs@0.4.0^{}',
      'ghi\trefs/heads/main',
    ].join('\n');

    expect([...parseTags(output)].sort()).toEqual(['@noctcore/jobs@0.4.0', 'v0.4.0']);
  });

  test('the release tag is the per-package shape the workflow pushes', () => {
    expect(releaseTag(manifest)).toBe('@noctcore/jobs@0.4.0');
  });
});

describe('runCommand', () => {
  const refused: readonly (readonly [string, string[]])[] = [
    ['a spec with a shell word in it', ['view', '@noctcore/jobs@1.0.0 & calc', 'version']],
    ['a spec that is not a package version', ['view', 'left-pad', 'version']],
    ['another npm command', ['publish', '@noctcore/jobs@1.0.0', 'version']],
    ['an extra argument', ['view', '@noctcore/jobs@1.0.0', 'version', '--json']],
    ['another field', ['view', '@noctcore/jobs@1.0.0', 'scripts']],
  ];

  for (const [what, args] of refused)
    test(`refuses npm with ${what}`, () => {
      expect(() => runCommand('npm', args)).toThrow(/refusing to run npm/u);
    });
});

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A throwaway repository: `.changeset/` with these files, `packages/` with these manifests. */
function tree(changesets: string[], manifests: Manifest[]): string {
  const root = mkdtempSync(join(tmpdir(), 'release-plan-'));

  roots.push(root);
  mkdirSync(join(root, '.changeset'));

  for (const file of ['README.md', 'config.json', ...changesets]) {
    mkdirSync(dirname(join(root, '.changeset', file)), { recursive: true });
    writeFileSync(join(root, '.changeset', file), '');
  }

  manifests.forEach((entry, index) => {
    mkdirSync(join(root, 'packages', `p${index}`), { recursive: true });
    writeFileSync(join(root, 'packages', `p${index}`, 'package.json'), JSON.stringify(entry));
  });

  return root;
}

/** npm knows only the `published` specs; origin has no tags. Every call is recorded. */
function registry(published: string[], calls: string[] = []): Runner {
  return (command, args) => {
    calls.push(`${command} ${args.join(' ')}`);

    if (command === 'git') return { status: 0, stdout: '', stderr: '' };

    const spec = args[1] ?? '';

    return published.includes(spec)
      ? { status: 0, stdout: `${spec.slice(spec.lastIndexOf('@') + 1)}\n`, stderr: '' }
      : notFound;
  };
}

describe('planRelease', () => {
  test('pending changesets open the Version Packages PR without asking npm', () => {
    const calls: string[] = [];
    const root = tree(['some-change.md'], [manifest]);

    expect(planRelease(root, registry([], calls), quiet)).toEqual({
      changesets: true,
      unpublished: false,
    });

    expect(calls).toEqual([]);
  });

  test('no changesets and a version npm does not have is for publishing', () => {
    const root = tree([], [manifest]);

    expect(planRelease(root, registry(['@noctcore/jobs@0.3.0']), quiet)).toEqual({
      changesets: false,
      unpublished: true,
    });
  });

  test('no changesets and every version on npm is nothing to do', () => {
    const root = tree([], [manifest]);

    expect(planRelease(root, registry(['@noctcore/jobs@0.4.0']), quiet)).toEqual({
      changesets: false,
      unpublished: false,
    });
  });

  test('a private package is never waiting to be published', () => {
    const calls: string[] = [];

    const root = tree(
      [],
      [manifest, { name: '@noctcore/internal', version: '9.9.9', private: true }],
    );

    expect(planRelease(root, registry(['@noctcore/jobs@0.4.0'], calls), quiet)).toEqual({
      changesets: false,
      unpublished: false,
    });

    expect(calls).toEqual(['npm view @noctcore/jobs@0.4.0 version']);
  });
});

describe('pending changesets', () => {
  const pending = (root: string): boolean =>
    planRelease(root, registry(['@noctcore/jobs@0.4.0']), quiet).changesets;

  function inPre(mode: 'pre' | 'exit'): string {
    const root = tree(['pre/consumed-change.md'], [manifest]);

    writeFileSync(join(root, '.changeset', 'pre.json'), JSON.stringify({ mode, tag: 'rc' }));

    return root;
  }

  test('after pre exit the consumed changesets are pending again', () => {
    expect(pending(inPre('exit'))).toBe(true);
  });

  test('in prerelease mode the consumed changesets are not pending', () => {
    expect(pending(inPre('pre'))).toBe(false);
  });

  for (const file of ['README.md', 'readme.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.x.md'])
    test(`${file} is not a changeset`, () => {
      const root = mkdtempSync(join(tmpdir(), 'release-plan-'));

      roots.push(root);
      mkdirSync(join(root, '.changeset'));
      mkdirSync(join(root, 'packages'));
      writeFileSync(join(root, '.changeset', file), '');

      expect(pending(root)).toBe(false);
    });
});

/** A registry for the real `npm view`: every package answers with `status`. */
function fakeRegistry(status: number): { url: string; stop: () => void } {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => Response.json({ error: 'from the test' }, { status }),
  });

  return { url: server.url.href, stop: () => void server.stop(true) };
}

/**
 * Runs a copy of the script as the workflow does, with `root` as its repository,
 * the real npm and git, and npm pointed at `registryUrl`.
 */
async function execute(
  root: string,
  registryUrl: string,
): Promise<{ status: number; stderr: string; output: string }> {
  const script = join(root, 'scripts', 'release-plan.ts');
  const output = join(root, 'github-output');

  mkdirSync(dirname(script), { recursive: true });
  copyFileSync(fileURLToPath(new URL('./release-plan.ts', import.meta.url)), script);
  writeFileSync(output, '');
  writeFileSync(join(root, 'npmrc'), '');

  // The runner's own npm settings would otherwise point npm somewhere else.
  const inherited = Object.entries(process.env).filter(([key]) => !/^npm_config_/iu.test(key));

  const child = Bun.spawn([process.execPath, script], {
    cwd: root,
    env: {
      ...Object.fromEntries(inherited),
      GITHUB_OUTPUT: output,
      npm_config_registry: registryUrl,
      npm_config_userconfig: join(root, 'npmrc'),
      npm_config_cache: join(root, 'npm-cache'),
      npm_config_fetch_retries: '0',
    },
    stdout: 'ignore',
    stderr: 'pipe',
  });

  const stderr = await new Response(child.stderr).text();

  return { status: await child.exited, stderr, output: readFileSync(output, 'utf8') };
}

async function executeAgainst(root: string, status: number): ReturnType<typeof execute> {
  const server = fakeRegistry(status);

  try {
    return await execute(root, server.url);
  } finally {
    server.stop();
  }
}

function git(cwd: string, ...args: string[]): void {
  const result = Bun.spawnSync(['git', ...args], { cwd });

  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
}

interface Workflow {
  jobs: Record<
    string,
    {
      if?: string;
      outputs?: Record<string, string>;
      steps: { id?: string; run?: string }[];
    }
  >;
}

const PROCESS_TIMEOUT_MS = 60_000;

describe('the executed script', () => {
  test(
    'writes to GITHUB_OUTPUT the keys release.yml reads',
    async () => {
      const result = await executeAgainst(tree(['some-change.md'], [manifest]), 500);

      expect(result.status).toBe(0);
      expect(result.output).toBe('changesets=true\nunpublished=false\n');

      const source = readFileSync(
        new URL('../.github/workflows/release.yml', import.meta.url),
        'utf8',
      );

      const workflow = Bun.YAML.parse(source) as Workflow;

      const keys = result.output
        .trim()
        .split('\n')
        .map((line) => line.split('=')[0] ?? '');

      const plan = workflow.jobs['plan'];

      expect(plan?.steps.find((step) => step.id === 'plan')?.run).toBe(
        'bun scripts/release-plan.ts',
      );

      expect(plan?.outputs).toEqual(
        Object.fromEntries(keys.map((key) => [key, `\${{ steps.plan.outputs.${key} }}`])),
      );

      const read = Object.values(workflow.jobs).flatMap((job) =>
        [...(job.if ?? '').matchAll(/needs\.plan\.outputs\.(\w+)/gu)].map((match) => match[1]),
      );

      expect([...new Set(read)].sort()).toEqual([...keys].sort());
    },
    PROCESS_TIMEOUT_MS,
  );

  test(
    'reports a version neither npm nor origin has',
    async () => {
      const root = tree([], [manifest]);

      git(root, 'init', '--quiet', '--bare', 'origin.git');
      git(root, 'init', '--quiet');
      git(root, 'remote', 'add', 'origin', join(root, 'origin.git'));

      const result = await executeAgainst(root, 404);

      expect(result.status).toBe(0);
      expect(result.output).toBe('changesets=false\nunpublished=true\n');
    },
    PROCESS_TIMEOUT_MS,
  );

  test(
    'exits non-zero when the npm lookup fails',
    async () => {
      const result = await executeAgainst(tree([], [manifest]), 500);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('npm view failed');
      expect(result.output).toBe('');
    },
    PROCESS_TIMEOUT_MS,
  );

  test(
    'exits non-zero when git ls-remote fails',
    async () => {
      const result = await executeAgainst(tree([], [manifest]), 404);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('git ls-remote failed');
      expect(result.output).toBe('');
    },
    PROCESS_TIMEOUT_MS,
  );
});
