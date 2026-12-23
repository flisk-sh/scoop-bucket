import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const workflow = readFileSync(new URL('../.github/workflows/update.yml', import.meta.url), 'utf8');

test('manifest updater accepts release notifications and tests idempotency', () => {
  assert.match(workflow, /repository_dispatch:\s*\r?\n\s+types:\s*\[flisk-release-published\]/);
  assert.match(workflow, /RELEASE_TAG:\s*\$\{\{ github\.event\.client_payload\.tag \}\}/);
  assert.match(workflow, /"\$RELEASE_TAG" != "\$latest"/);
  assert.match(workflow, /scripts\/update-manifest\.sh "\$latest"/);
  assert.doesNotMatch(workflow, /scripts\/update-manifest\.sh "\$RELEASE_TAG"/);
  assert.match(workflow, /scripts\/update-manifest\.sh "v\$version"/);
  assert.match(workflow, /cmp --silent .* bucket\/flisk\.json/);
});

test('the publisher needs no secret, and publishes only a manifest that was installed on Windows', () => {
  const job = workflow.slice(workflow.indexOf('\n  publish:'));
  assert.doesNotMatch(workflow, /secrets\./);
  assert.match(job, /needs: \[candidate, test\]/);
  assert.match(job, /permissions:\r?\n\s+contents: write\r?\n/);
  assert.doesNotMatch(job, /--force/);
});

// The `run: |` script of the named step, as the runner would receive it.
function stepScript(name) {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.notEqual(start, -1, `no step named ${name}`);
  const run = lines.findIndex((line, i) => i > start && line.trim() === 'run: |');
  const body = [];
  for (const line of lines.slice(run + 1)) {
    if (line && !line.startsWith('          ')) break;
    body.push(line.slice(10));
  }
  return body.join('\n');
}

// Runs a step in an empty directory with the given commands replaced by stubs.
function runStep(t, name, { stubs, env = {}, setup }) {
  const dir = mkdtempSync(join(tmpdir(), 'update-workflow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const [command, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, command), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, command), 0o755);
  }
  setup?.(dir);
  const calls = join(dir, 'calls');
  writeFileSync(calls, '');
  const result = spawnSync('bash', ['-eo', 'pipefail', '-c', stepScript(name)], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...env,
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      CALLS: calls,
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: join(dir, 'output'),
      GITHUB_REPOSITORY: 'flisk-sh/scoop-bucket',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return { dir, result, calls: readFileSync(calls, 'utf8') };
}

const curlStub = `
echo "$*" >>"$CALLS"
case "$*" in
  */releases/latest) printf '%s' https://github.com/flisk-sh/releases/releases/tag/v2.0.0 ;;
  *checksums.txt) printf '%064d  flisk-windows-amd64.exe\\n%064d  flisk-cli-engine.tar.gz\\n' 1 2 ;;
  *) exit 1 ;;
esac`;

function writeManifest(t, tag) {
  return runStep(t, 'Write the manifest for the latest release', {
    stubs: { curl: curlStub },
    env: { RELEASE_TAG: tag },
    setup(dir) {
      cpSync(fileURLToPath(new URL('.', import.meta.url)), join(dir, 'scripts'), { recursive: true });
      spawnSync('git', ['init', '-q'], { cwd: dir });
    },
  });
}

test('an older release notification publishes the latest release instead', (t) => {
  const { dir, result, calls } = writeManifest(t, 'v1.0.0');
  assert.match(result.stdout, /Ignoring stale release notification v1\.0\.0; latest is v2\.0\.0/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'bucket/flisk.json'), 'utf8')).version, '2.0.0');
  assert.doesNotMatch(calls, /v1\.0\.0/);
});

test('a current or absent release tag publishes the latest release quietly', (t) => {
  for (const tag of ['v2.0.0', '']) {
    const { dir, result } = writeManifest(t, tag);
    assert.doesNotMatch(result.stdout, /stale/);
    assert.match(readFileSync(join(dir, 'output'), 'utf8'), /^version=2\.0\.0$/m);
  }
});

const publish = (t, unchanged) =>
  runStep(t, 'Push the tested manifest', {
    stubs: { git: `echo "git $*" >>"$CALLS"\nif [[ "$1" == diff ]]; then exit ${unchanged ? 0 : 1}; fi` },
    env: { VERSION: '2.0.0' },
  }).calls;

test('a new manifest is committed with a sign-off and pushed', (t) => {
  assert.match(publish(t, false), /git add bucket\/flisk\.json\n[^]*git commit -s -m flisk 2\.0\.0\ngit push\n$/);
});

test('a version another run already published is not pushed again', (t) => {
  assert.doesNotMatch(publish(t, true), /git (commit|push)/);
});
