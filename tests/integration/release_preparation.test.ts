import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

const execute = promisify(execFile);
const repositoryRoot = path.resolve(__dirname, '..', '..');

it('keeps an existing release tag until license scan and package verification succeed', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-release-tag-'));
  const git = async (...args: string[]) => (await execute('git', args, { cwd: root })).stdout.trim();
  try {
    await fs.mkdir(path.join(root, 'scripts'));
    await fs.mkdir(path.join(root, 'src'));
    const script = path.join(root, 'scripts', 'release-local.sh');
    await fs.copyFile(path.join(repositoryRoot, 'scripts', 'release-local.sh'), script);
    await fs.writeFile(path.join(root, 'package.json'), '{"version":"0.4.0"}\n');
    await fs.writeFile(path.join(root, 'package-lock.json'), '{}\n');
    await fs.writeFile(path.join(root, 'src', 'version.ts'), '\n');
    await fs.writeFile(path.join(root, 'scripts', 'npm'), `#!/usr/bin/env bash
case "$*" in
  'audit --omit=dev') exit 29 ;;
  'run license:scan') exit "$LICENSE_SCAN_STATUS" ;;
  'run package:verify') exit "$VERIFY_STATUS" ;;
esac
`, { mode: 0o755 });
    await git('init');
    await git('config', 'user.name', 'Release Fixture');
    await git('config', 'user.email', 'release-fixture@example.invalid');
    await git('config', 'tag.gpgSign', 'false');
    await git('config', 'commit.gpgSign', 'false');
    await git('add', '.');
    await git('commit', '-m', 'old release');
    await git('tag', '-a', 'v0.4.0', '-m', 'old release');
    const oldTag = await git('rev-parse', 'refs/tags/v0.4.0');
    await git('commit', '--allow-empty', '-m', 'new release candidate');
    const prepare = ({ licenseScan = '0', verify = '0' } = {}) => execute('bash', [script, 'v0.4.0', '--replace-local-tag', '--skip-audit'], {
      cwd: root,
      env: {
        ...process.env,
        PATH: `${path.join(root, 'scripts')}${path.delimiter}${process.env.PATH ?? ''}`,
        LICENSE_SCAN_STATUS: licenseScan,
        VERIFY_STATUS: verify,
      },
    });

    await expect(prepare({ licenseScan: '18', verify: '19' })).rejects.toMatchObject({ code: 18 });
    expect(await git('rev-parse', 'refs/tags/v0.4.0')).toBe(oldTag);
    await expect(prepare({ verify: '19' })).rejects.toMatchObject({ code: 19 });
    expect(await git('rev-parse', 'refs/tags/v0.4.0')).toBe(oldTag);
    await prepare();
    expect(await git('cat-file', '-t', 'refs/tags/v0.4.0')).toBe('tag');
    expect(await git('rev-parse', 'refs/tags/v0.4.0^{commit}')).toBe(await git('rev-parse', 'HEAD'));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.each([
  { file: 'ci.yml', job: 'gates' },
  { file: 'release.yml', job: 'release' },
])('requires a license scan before packaging in $file', async ({ file, job }) => {
  const workflow = parse(await fs.readFile(path.join(repositoryRoot, '.github', 'workflows', file), 'utf8')) as {
    jobs: Record<string, { steps: Array<{ run?: string; if?: string; 'continue-on-error'?: boolean }> }>;
  };
  const steps = workflow.jobs[job]!.steps;
  const scan = steps.findIndex(step => step.run === 'npm run license:scan');
  expect(scan).toBeGreaterThanOrEqual(0);
  expect(scan).toBeLessThan(steps.findIndex(step => step.run === 'npm run build'));
  expect(steps[scan]!.if).toBeUndefined();
  expect(steps[scan]!['continue-on-error'] ?? false).toBe(false);
});

it.each([
  { version: '0.4.0-rc.1', tag: 'next', fallback: true },
  { version: '0.4.0+build-extra', tag: 'latest', fallback: false },
])('publishes the checked archive for $version to $tag', async ({ version, tag, fallback }) => {
  type Step = { id?: string; name: string; run?: string; uses?: string };
  type Job = { needs?: string; steps: Step[] };
  const { jobs } = parse(await fs.readFile(path.join(repositoryRoot, '.github', 'workflows', 'release.yml'), 'utf8')) as {
    jobs: { release: Job; 'npm-publish': Job };
  };
  const publishJob = jobs['npm-publish'];
  expect(publishJob.needs).toBe('release');
  expect(jobs.release.steps.map(step => step.run)).toContain('npm run package:verify');
  expect(publishJob.steps.some(step => step.uses?.startsWith('actions/download-artifact@'))).toBe(true);
  const versionCheck = jobs.release.steps.find(step => step.id === 'version')?.run;
  const publish = publishJob.steps.find(step => step.name === 'Publish to npm')?.run;
  expect(versionCheck).toBeDefined();
  expect(publish).toBeDefined();

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xcompiler-release-workflow-'));
  try {
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: '@xcompiler/cli', version }));
    await fs.writeFile(path.join(root, 'npm'), `#!/usr/bin/env bash
case "$1" in
  publish)
    printf '%s\\n' "$*" >> "$PUBLISH_LOG"
    if [[ "$FALLBACK" == true && "$*" == *--provenance* ]]; then exit 1; fi
    ;;
  view) exit 1 ;;
esac
`, { mode: 0o755 });
    const output = path.join(root, 'version-output');
    const log = path.join(root, 'publish-log');
    const env = { ...process.env, PATH: `${root}${path.delimiter}${process.env.PATH ?? ''}`, GITHUB_REF_NAME: `v${version}`,
      GITHUB_OUTPUT: output, RUNNER_TEMP: root, PUBLISH_LOG: log, FALLBACK: String(fallback), NODE_AUTH_TOKEN: 'fixture' };
    await execute('bash', ['-ec', versionCheck!], { cwd: root, env });
    const versionOutput = await fs.readFile(output, 'utf8');
    expect(versionOutput).toBe(`npm-spec=@xcompiler/cli@${version}\nnpm-tag=${tag}\n`);

    const archiveDirectory = path.join(root, 'xcompiler-npm-release');
    await fs.mkdir(archiveDirectory);
    const archive = path.join(archiveDirectory, 'checked.tgz');
    await fs.writeFile(archive, 'checked archive');
    const versionValues = Object.fromEntries(versionOutput.trim().split('\n').map(line => line.split('=')));
    await execute('bash', ['-ec', publish!], { cwd: root, env: {
      ...env, PACKAGE_SPEC: versionValues['npm-spec'], NPM_TAG: versionValues['npm-tag'],
    } });
    const publishArgs = `publish ${archive} --access public${tag === 'next' ? ' --tag next' : ''}`;
    const expected = [`${publishArgs} --provenance`];
    if (fallback) expected.push(publishArgs);
    expect((await fs.readFile(log, 'utf8')).trim().split('\n')).toEqual(expected);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
