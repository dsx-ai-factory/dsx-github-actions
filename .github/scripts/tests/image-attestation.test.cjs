// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../../..');
const scripts = path.join(root, '.github/scripts');
const buildScripts = path.join(root, '.github/actions/docker-build/scripts');
const image = 'ghcr.io/example/app';
const fakeDigest = `sha256:${'f'.repeat(64)}`;

function fixture(t, architectures = ['amd64', 'arm64'], plain = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-attest-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const layout = path.join(dir, 'oci');
  const reports = path.join(dir, 'reports');
  const bin = path.join(dir, 'bin');
  for (const p of [path.join(layout, 'blobs/sha256'), reports, bin]) fs.mkdirSync(p, { recursive: true });
  const write = (name, value) => fs.writeFileSync(name, JSON.stringify(value));
  function blob(value) {
    const data = JSON.stringify(value);
    const digest = `sha256:${createHash('sha256').update(data).digest('hex')}`;
    fs.writeFileSync(path.join(layout, 'blobs/sha256', digest.slice(7)), data);
    return digest;
  }
  const entries = architectures.map(arch => {
    const config = { os: 'linux', architecture: arch, ...(arch === 'arm64' ? { variant: 'v8' } : {}) };
    const digest = blob({ schemaVersion: 2, config: { digest: blob(config) }, layers: [] });
    return { digest, platform: { os: 'linux', architecture: arch, ...(config.variant ? { variant: config.variant } : {}) } };
  });
  const manifest = plain
    ? JSON.parse(fs.readFileSync(path.join(layout, 'blobs/sha256', entries[0].digest.slice(7))))
    : { schemaVersion: 2, manifests: [...entries, {
        digest: fakeDigest, platform: { os: 'unknown', architecture: 'unknown' },
        annotations: { 'vnd.docker.reference.type': 'attestation-manifest' },
      }] };
  const digest = blob(manifest);
  write(path.join(layout, 'index.json'), { manifests: [{ digest }, { digest }] });
  write(path.join(dir, 'manifest.json'), manifest);
  const platforms = entries.map(entry => ({ platform: `linux/${entry.platform.architecture}`, digest: entry.digest }));
  const metadata = { digest, platforms };
  write(path.join(dir, 'expected.json'), metadata);
  fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.COMMANDS, JSON.stringify(args) + '\\n');
const metadata = JSON.parse(fs.readFileSync(process.env.EXPECTED));
if (args[0] === 'buildx') {
  if (args.includes('--raw')) process.stdout.write(fs.readFileSync(process.env.MANIFEST));
  else if (args.includes('--format')) {
    const format = args[args.indexOf('--format') + 1];
    if (format === '{{json .Manifest}}') {
      // Before the first write, a tag is missing unless EXISTING_DIGEST says otherwise.
      if (!fs.readFileSync(process.env.COMMANDS, 'utf8').includes('"create"')) {
        if (process.env.EXISTING_DIGEST) process.stdout.write(JSON.stringify({digest: process.env.EXISTING_DIGEST}));
        else { process.stderr.write(process.env.INSPECT_ERROR || 'ERROR: ' + args.at(-3) + ': not found'); process.exit(1); }
      } else process.stdout.write(JSON.stringify({digest: process.env.PROMOTED_DIGEST || metadata.digest}));
    }
    else process.stdout.write('Name: fixture\\nDigest: ' + metadata.digest);
  }
  process.exit(0);
}
const configVolume = args.find(a => a.endsWith(':/grype.yaml:ro'));
if (configVolume) fs.copyFileSync(configVolume.slice(0, -':/grype.yaml:ro'.length), path.join(path.dirname(process.env.COMMANDS), 'grype-mounted.yaml'));
const reportVolume = args.find(a => a.endsWith(':/reports'));
const reportDir = reportVolume.slice(0, -':/reports'.length);
if (args.includes('syft-test')) {
  const platform = args[args.indexOf('--platform') + 1];
  const key = platform.replaceAll('/', '-');
  const digest = process.env.WRONG_SYFT_DIGEST || metadata.platforms.find(p => p.platform === platform).digest;
  fs.writeFileSync(path.join(reportDir, key + '.syft.json'), JSON.stringify({source: {metadata: {manifestDigest: digest}}}));
  fs.writeFileSync(path.join(reportDir, key + '.spdx.json'), process.env.SPDX_FIXTURE
    ? fs.readFileSync(process.env.SPDX_FIXTURE)
    : JSON.stringify({spdxVersion: 'SPDX-2.3', SPDXID: 'SPDXRef-DOCUMENT'}));
} else if (args.includes('grype-test')) {
  const source = args.find(a => a.startsWith('sbom:/reports/'));
  const key = path.basename(source).replace('.syft.json', '');
  const syft = JSON.parse(fs.readFileSync(path.join(reportDir, key + '.syft.json')));
  const rc = Number(process.env.GRYPE_EXIT || 0);
  fs.writeFileSync(path.join(reportDir, key + '.grype.json'), JSON.stringify({
    source: {target: {manifestDigest: syft.source.metadata.manifestDigest}},
    matches: rc === 2 ? [{vulnerability: {severity: 'Critical'}}] : []
  }));
  for (const suffix of ['.sarif', '.txt']) fs.writeFileSync(path.join(reportDir, key + suffix), 'report');
  process.exit(rc);
} else process.exit(1);
`, { mode: 0o755 });
  const env = {
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    RUNNER_TEMP: dir, SCAN_CACHE: path.join(dir, 'grype-cache'),
    OCI_LAYOUT: layout, EXPECTED_DIGEST: digest, PLATFORMS: platforms.map(p => p.platform).join(','),
    REPORTS: reports, SYFT_IMAGE: 'syft-test', GRYPE_IMAGE: 'grype-test',
    SCAN_REPORTS: reports, SCAN_DIGEST: digest,
    GITHUB_OUTPUT: path.join(dir, 'outputs'), GITHUB_STEP_SUMMARY: path.join(dir, 'summary'),
    IMAGE: image, IMAGE_TAGS: `${image}:v1\n${image}:latest`,
    COMMANDS: path.join(dir, 'commands'), EXPECTED: path.join(dir, 'expected.json'),
    MANIFEST: path.join(dir, 'manifest.json'),
  };
  const run = (script, overrides = {}, options = {}) => spawnSync('bash', [script], { env: { ...env, ...overrides }, encoding: 'utf8', ...options });
  const commands = () => fs.existsSync(env.COMMANDS)
    ? fs.readFileSync(env.COMMANDS, 'utf8').trim().split('\n').map(JSON.parse) : [];
  const generate = () => {
    const result = run(path.join(buildScripts, 'sbom-oci.sh'));
    assert.equal(result.status, 0, result.stderr);
  };
  const prepare = (overrides = {}) => run(path.join(scripts, 'prepare-image-attestation.sh'), overrides);
  const matrix = () => JSON.parse(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8').split('\n')
    .find(line => line.startsWith('matrix=')).slice('matrix='.length)).include;
  return { dir, reports, env, metadata, manifest, write, run, commands, generate, prepare, matrix };
}

test('SBOM generation works without running Grype', t => {
  const f = fixture(t);
  f.generate();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.reports, 'image.json'))), f.metadata);
  assert.equal(f.commands().filter(c => c.includes('syft-test')).length, 2);
  assert.equal(f.commands().filter(c => c.includes('grype-test')).length, 0);
});

for (const [name, arches, plain, subjects] of [
  ['single manifest', ['amd64'], true, 1],
  ['single-platform index', ['arm64'], false, 2],
  ['multi-platform index with BuildKit metadata', ['amd64', 'arm64'], false, 3],
]) {
  test(`${name}: SBOMs bind to children, provenance includes the root once`, t => {
    const f = fixture(t, arches, plain);
    f.generate();
    const result = f.prepare();
    assert.equal(result.status, 0, result.stderr);
    const matrix = f.matrix();
    assert.equal(matrix.length, subjects);
    assert.equal(matrix.filter(row => row.digest === f.metadata.digest).length, 1);
    for (const p of f.metadata.platforms) {
      const row = matrix.find(row => row.platform === p.platform);
      assert.equal(row.digest, p.digest);
      assert.equal(row.sbom, `${p.platform.replaceAll('/', '-')}.spdx.json`);
    }
  });
}

test('preparation outputs each verified platform digest', t => {
  const f = fixture(t);
  f.generate();
  assert.equal(f.prepare().status, 0);
  const line = fs.readFileSync(f.env.GITHUB_OUTPUT, 'utf8').split('\n').find(l => l.startsWith('platform_digests='));
  assert.deepEqual(JSON.parse(line.slice('platform_digests='.length)),
    Object.fromEntries(f.metadata.platforms.map(p => [p.platform, p.digest])));
});

test('arm64/v8 input is normalized consistently', t => {
  const f = fixture(t, ['arm64']);
  f.generate();
  assert.equal(f.prepare({ PLATFORMS: 'linux/arm64/v8' }).status, 0);
});

for (const [name, change] of [
  ['missing platform', f => { f.env.PLATFORMS += ',linux/arm/v7'; }],
  ['unexpected platform', f => { f.env.PLATFORMS = 'linux/amd64'; }],
  ['duplicate platform', f => { f.env.PLATFORMS += ',linux/amd64'; }],
  ['wrong root digest', f => { f.env.EXPECTED_DIGEST = fakeDigest; }],
  ['different registry child digest', f => { f.manifest.manifests[0].digest = fakeDigest; f.write(f.env.MANIFEST, f.manifest); }],
  ['wrong SBOM subject', f => { f.write(path.join(f.reports, 'linux-amd64.syft.json'), {source: {metadata: {manifestDigest: fakeDigest}}}); }],
  ['missing SPDX file', f => { fs.unlinkSync(path.join(f.reports, 'linux-amd64.spdx.json')); }],
  ['malformed SPDX file', f => { f.write(path.join(f.reports, 'linux-amd64.spdx.json'), {}); }],
  ['empty platform evidence', f => { f.write(path.join(f.reports, 'image.json'), {digest: f.metadata.digest, platforms: []}); }],
]) {
  test(`pre-signing validation rejects ${name}`, t => {
    const f = fixture(t);
    f.generate();
    change(f);
    assert.notEqual(f.prepare().status, 0);
    assert.ok(!fs.existsSync(f.env.GITHUB_OUTPUT));
  });
}

test('SBOM generation rejects an incomplete OCI export before invoking Syft', t => {
  const f = fixture(t, ['amd64']);
  const result = f.run(path.join(buildScripts, 'sbom-oci.sh'), { PLATFORMS: 'linux/amd64,linux/arm64' });
  assert.notEqual(result.status, 0);
  assert.equal(f.commands().length, 0);
});

test('SBOM generation rejects a tool result for a different digest', t => {
  const f = fixture(t);
  assert.notEqual(f.run(path.join(buildScripts, 'sbom-oci.sh'), { WRONG_SYFT_DIGEST: fakeDigest }).status, 0);
  assert.ok(!fs.existsSync(path.join(f.reports, 'image.json')));
});

for (const [name, rc, critical, success] of [
  ['clean', '0', 'true', true],
  ['critical blocked', '2', 'true', false],
  ['critical allowed', '2', 'false', true],
  ['tool failure always blocks', '1', 'false', false],
]) {
  test(`scan policy remains unchanged: ${name}`, t => {
    const f = fixture(t);
    f.generate();
    const result = f.run(path.join(buildScripts, 'scan-oci.sh'), { GRYPE_EXIT: rc, SCAN_FAIL_ON_CRITICAL: critical });
    assert.equal(result.status === 0, success, result.stderr);
    assert.equal(f.commands().filter(c => c.includes('syft-test')).length, 2, 'scan must reuse SBOMs');
    if (rc !== '1') assert.equal(f.commands().filter(c => c.includes('grype-test')).length, 2);
  });
}

for (const [name, config] of [
  ['missing file', f => path.join(f.dir, 'missing.yaml')],
  ['directory', f => f.dir],
]) {
  test(`scan rejects a Grype config that is a ${name}`, t => {
    const f = fixture(t);
    f.generate();
    const result = f.run(path.join(buildScripts, 'scan-oci.sh'), { SCAN_CONFIG: config(f) });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Grype config must be a readable file/);
  });
}

// A caller checkout plus a sibling directory that the scan must never read.
function grypeWorkspace(f, content = 'ignore: []\n') {
  const workspace = path.join(f.dir, 'workspace');
  const outside = path.join(f.dir, 'outside');
  fs.mkdirSync(path.join(workspace, '.github'), { recursive: true });
  fs.mkdirSync(outside);
  const inside = path.join(workspace, '.github', 'grype.yaml');
  const secret = path.join(outside, 'grype.yaml');
  fs.writeFileSync(inside, content);
  fs.writeFileSync(secret, content);
  return { workspace, inside, secret };
}
const grypeScans = f => f.commands().filter(c => c.includes('grype-test'));
const mountedConfig = f => path.join(f.dir, 'grype-mounted.yaml');

test('scan mounts a read-only snapshot of an ignore-only Grype config from the workspace', t => {
  const f = fixture(t);
  f.generate();
  const rules = 'ignore:\n  - vulnerability: GO-2026-0001\n    package:\n      name: example.com/lib\n';
  const w = grypeWorkspace(f, rules);
  const result = f.run(path.join(buildScripts, 'scan-oci.sh'), { GITHUB_WORKSPACE: w.workspace, SCAN_CONFIG: w.inside });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(mountedConfig(f), 'utf8'), rules);
  assert.equal(grypeScans(f).length, 2);
  for (const scan of grypeScans(f)) {
    assert.ok(scan.some(arg => arg.endsWith(':/grype.yaml:ro')), 'config must be mounted read-only');
    assert.equal(scan[scan.indexOf('--config') + 1], '/grype.yaml');
  }
});

test('scan resolves a relative Grype config from the caller working directory', t => {
  const f = fixture(t);
  f.generate();
  const w = grypeWorkspace(f);
  const result = f.run(path.join(buildScripts, 'scan-oci.sh'),
    { GITHUB_WORKSPACE: w.workspace, SCAN_CONFIG: '.github/grype.yaml' }, { cwd: w.workspace });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(grypeScans(f).length, 2);
});

test('scan requires the workspace before it reads a Grype config', t => {
  const f = fixture(t);
  f.generate();
  const w = grypeWorkspace(f);
  const result = f.run(path.join(buildScripts, 'scan-oci.sh'), { GITHUB_WORKSPACE: '', SCAN_CONFIG: w.inside });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /GITHUB_WORKSPACE/);
  assert.equal(grypeScans(f).length, 0);
  assert.ok(!fs.existsSync(mountedConfig(f)));
});

for (const [name, locate] of [
  ['an absolute path outside the workspace', w => w.secret],
  ['a relative path that leaves the workspace', w => `${w.workspace}/../outside/grype.yaml`],
  ['a symlink to a file outside the workspace', w => {
    const link = path.join(w.workspace, '.github', 'linked.yaml');
    fs.symlinkSync(w.secret, link);
    return link;
  }],
  ['a sibling directory that shares the workspace name prefix', w => {
    const sibling = `${w.workspace}-other`;
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(sibling, 'grype.yaml'), 'ignore: []\n');
    return path.join(sibling, 'grype.yaml');
  }],
]) {
  test(`scan rejects a Grype config from ${name}`, t => {
    const f = fixture(t);
    f.generate();
    const w = grypeWorkspace(f);
    const result = f.run(path.join(buildScripts, 'scan-oci.sh'), { GITHUB_WORKSPACE: w.workspace, SCAN_CONFIG: locate(w) });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Grype config must be inside the workspace/);
    assert.equal(grypeScans(f).length, 0);
    assert.ok(!fs.existsSync(mountedConfig(f)), 'the outside file must not be copied or mounted');
  });
}

for (const [name, content] of [
  ['database settings', 'db:\n  update-url: https://example.invalid/databases\n'],
  ['database settings beside ignore rules', 'ignore: []\ndb:\n  auto-update: false\n'],
  ['registry settings', 'registry:\n  insecure-use-http: true\n'],
  ['JSON-style settings', '{"db": {"auto-update": false}}\n'],
  ['a quoted settings key', '"db":\n  auto-update: false\n'],
  ['an upper-case settings key', 'DB:\n  auto-update: false\n'],
  ['an inline merge key', '<<: {db: {update-url: https://example.invalid/databases}}\nignore: []\n'],
  ['an alias merge key', 'ignore:\n  - &x {db: {update-url: https://example.invalid/databases}}\n<<: *x\n'],
  ['a second document', 'ignore: []\n---\ndb: {}\n'],
  ['a list document', '- ignore\n'],
  ['an empty file', ''],
  ['ignore that is not a list', 'ignore: all\n'],
  ['invalid YAML', 'ignore: [\n'],
]) {
  test(`scan rejects a Grype config with ${name}`, t => {
    const f = fixture(t);
    f.generate();
    const w = grypeWorkspace(f, content);
    const result = f.run(path.join(buildScripts, 'scan-oci.sh'), { GITHUB_WORKSPACE: w.workspace, SCAN_CONFIG: w.inside });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /contains only ignore rules/);
    assert.equal(grypeScans(f).length, 0);
    assert.ok(!fs.existsSync(mountedConfig(f)), 'a rejected config must not be mounted');
  });
}

test('scan fails closed when yq is not the expected implementation', t => {
  const f = fixture(t);
  f.generate();
  fs.writeFileSync(path.join(f.dir, 'bin', 'yq'), '#!/usr/bin/env bash\necho "yq 3.4.3"\n', { mode: 0o755 });
  const w = grypeWorkspace(f);
  const result = f.run(path.join(buildScripts, 'scan-oci.sh'), { GITHUB_WORKSPACE: w.workspace, SCAN_CONFIG: w.inside });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /mikefarah yq is required/);
  assert.equal(grypeScans(f).length, 0);
});

test('promotion preserves single-manifest digests', t => {
  const f = fixture(t, ['amd64'], true);
  const result = f.run(path.join(scripts, 'promote-attested-image.sh'));
  assert.equal(result.status, 0, result.stderr);
  const create = f.commands().find(c => c.includes('create'));
  assert.ok(create.includes('--prefer-index=false'));
  assert.equal(create.at(-1), `${image}@${f.metadata.digest}`);
  assert.equal(f.commands().filter(c => c.includes('inspect')).length, 2);
});

test('all release tags are validated before the first registry write', t => {
  const f = fixture(t);
  const result = f.run(path.join(scripts, 'promote-attested-image.sh'), { IMAGE_TAGS: `${image}:v1\nghcr.io/other/app:latest` });
  assert.notEqual(result.status, 0);
  assert.equal(f.commands().length, 0);
});

test('promotion can tag a second repository from the attested digest', t => {
  const f = fixture(t);
  const second = 'registry.example.com/team/app';
  const result = f.run(path.join(scripts, 'promote-attested-image.sh'), {
    PROMOTE_IMAGE: second, IMAGE_TAGS: `${image}:v1\n${second}:v1`,
  });
  assert.equal(result.status, 0, result.stderr);
  const create = f.commands().find(c => c.includes('create'));
  assert.equal(create.at(-1), `${image}@${f.metadata.digest}`);
  assert.deepEqual(create.filter((a, i) => create[i - 1] === '--tag'), [`${image}:v1`, `${second}:v1`]);
});

test('a tag outside both repositories is rejected before any registry write', t => {
  const f = fixture(t);
  const result = f.run(path.join(scripts, 'promote-attested-image.sh'), {
    PROMOTE_IMAGE: 'registry.example.com/team/app', IMAGE_TAGS: 'registry.example.com/other/app:v1',
  });
  assert.notEqual(result.status, 0);
  assert.equal(f.commands().length, 0);
});

test('promotion fails if a release tag resolves to another digest', t => {
  const f = fixture(t);
  assert.notEqual(f.run(path.join(scripts, 'promote-attested-image.sh'), { PROMOTED_DIGEST: fakeDigest }).status, 0);
});

for (const [name, overrides, success] of [
  ['missing tags', {}, true],
  ['tags already at the attested digest', { EXISTING_DIGEST: 'self' }, true],
  ['a tag at another digest', { EXISTING_DIGEST: fakeDigest }, false],
  ['a registry error', { INSPECT_ERROR: 'ERROR: unauthorized' }, false],
  ['a token endpoint answering 404 Not Found', {
    INSPECT_ERROR: 'ERROR: failed to authorize: failed to fetch anonymous token: unexpected status from GET request to https://registry.example/token: 404 Not Found',
  }, false],
]) {
  test(`immutable tags: ${name}`, t => {
    const f = fixture(t);
    if (overrides.EXISTING_DIGEST === 'self') overrides.EXISTING_DIGEST = f.metadata.digest;
    const result = f.run(path.join(scripts, 'promote-attested-image.sh'), { IMMUTABLE_TAGS: 'true', ...overrides });
    assert.equal(result.status === 0, success, result.stderr);
    assert.equal(f.commands().some(c => c.includes('create')), success, 'refusal must precede every write');
  });
}

function spdxFixture(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spdx-limit-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const document = {
    spdxVersion: 'SPDX-2.3', SPDXID: 'SPDXRef-DOCUMENT',
    documentNamespace: 'https://example.invalid/spdx/fixture',
    name: 'fixture', dataLicense: 'CC0-1.0',
    creationInfo: { creators: ['Tool: syft-test'], created: '2026-10-24T00:00:00Z' },
    files: [{ SPDXID: 'SPDXRef-File-original', fileName: 'app', checksums: [] }],
    ...overrides,
  };
  const file = path.join(dir, 'linux-amd64.spdx.json');
  fs.writeFileSync(file, JSON.stringify(document));
  const compact = () => spawnSync('jq', ['-cf', path.join(buildScripts, 'compact-spdx.jq'), file], { encoding: 'utf8' });
  const limit = (overrides = {}) => spawnSync('bash', [path.join(buildScripts, 'limit-spdx.sh'), file], {
    env: { ...process.env, ...overrides }, encoding: 'utf8',
  });
  return { dir, file, document, compact, limit };
}

test('SPDX compaction changes only file IDs and their typed references', t => {
  const a = 'SPDXRef-File-original', b = 'SPDXRef-File-second';
  const external = `DocumentRef-other:${a}`;
  const f = spdxFixture(t, {
    documentDescribes: ['SPDXRef-Package-app', a],
    packages: [{ SPDXID: 'SPDXRef-Package-app', name: a, hasFiles: [a, b] }],
    files: [
      { SPDXID: a, fileName: a, checksums: [], fileDependencies: [b, external] },
      { SPDXID: b, fileName: 'second', checksums: [], comment: a },
    ],
    relationships: [{ spdxElementId: a, relatedSpdxElement: b, relationshipType: 'CONTAINS' },
      { spdxElementId: a, relatedSpdxElement: external, relationshipType: 'OTHER' }],
    snippets: [{ SPDXID: 'SPDXRef-Snippet-1', name: a, snippetFromFile: b,
      ranges: [{ startPointer: { reference: a, offset: 0 }, endPointer: { reference: b, offset: 1 } }] }],
  });
  const result = f.compact();
  assert.equal(result.status, 0, result.stderr);
  const { document, idMap } = JSON.parse(result.stdout);
  const expected = structuredClone(f.document);
  expected.documentNamespace += '/dsx-file-ids-v1';
  expected.documentDescribes[1] = 'SPDXRef-f0';
  expected.packages[0].hasFiles = ['SPDXRef-f0', 'SPDXRef-f1'];
  expected.files[0].SPDXID = 'SPDXRef-f0';
  expected.files[0].fileDependencies = ['SPDXRef-f1', external];
  expected.files[1].SPDXID = 'SPDXRef-f1';
  expected.relationships[0].spdxElementId = 'SPDXRef-f0';
  expected.relationships[0].relatedSpdxElement = 'SPDXRef-f1';
  expected.relationships[1].spdxElementId = 'SPDXRef-f0';
  expected.snippets[0].snippetFromFile = 'SPDXRef-f1';
  expected.snippets[0].ranges[0].startPointer.reference = 'SPDXRef-f0';
  expected.snippets[0].ranges[0].endPointer.reference = 'SPDXRef-f1';
  assert.deepEqual(document, expected);
  assert.deepEqual(idMap.fileIds, { 'SPDXRef-f0': a, 'SPDXRef-f1': b });
  assert.equal(idMap.originalNamespace, f.document.documentNamespace);
});

for (const [name, overrides] of [
  ['duplicate file IDs', { files: [{ SPDXID: 'SPDXRef-File-1' }, { SPDXID: 'SPDXRef-File-1' }] }],
  ['collision with a package', { packages: [{ SPDXID: 'SPDXRef-f0' }] }],
  ['collision with a snippet', { snippets: [{ SPDXID: 'SPDXRef-f0' }] }],
  ['file duplicating the document ID', { files: [{ SPDXID: 'SPDXRef-DOCUMENT' }] }],
  ['unsupported SPDX version', { spdxVersion: 'SPDX-2.2' }],
]) {
  test(`SPDX compaction rejects ${name}`, t => {
    const f = spdxFixture(t, overrides);
    assert.notEqual(f.compact().status, 0);
  });
}

test('small SPDX reports stay byte-for-byte unchanged with no sidecars', t => {
  const f = spdxFixture(t);
  const before = fs.readFileSync(f.file);
  const result = f.limit();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.deepEqual(fs.readdirSync(f.dir), [path.basename(f.file)]);
});

test('oversized reports retain every record, exact source bytes, and an inverse ID map', t => {
  const files = Array.from({ length: 1024 }, (_, n) => ({
    SPDXID: `SPDXRef-File-${n}-${'a'.repeat(8300)}`, fileName: `app/${n}`, checksums: [],
  }));
  const f = spdxFixture(t, { files, relationships: files.map(file => ({
    spdxElementId: 'SPDXRef-DOCUMENT', relatedSpdxElement: file.SPDXID, relationshipType: 'DESCRIBES',
  })) });
  const before = fs.readFileSync(f.file);
  assert(before.length > 16777216);
  const result = f.limit();
  assert.equal(result.status, 0, result.stderr);
  const compacted = JSON.parse(fs.readFileSync(f.file));
  const map = JSON.parse(fs.readFileSync(f.file.replace('.spdx.json', '.spdx-id-map.json')));
  assert(fs.statSync(f.file).size <= 16777216);
  assert.deepEqual(fs.readFileSync(f.file.replace('.spdx.json', '.spdx.original.json')), before);
  assert.equal(compacted.files.length, files.length);
  assert.equal(compacted.relationships.length, files.length);
  compacted.documentNamespace = map.originalNamespace;
  for (const file of compacted.files) file.SPDXID = map.fileIds[file.SPDXID];
  for (const relation of compacted.relationships) relation.relatedSpdxElement = map.fileIds[relation.relatedSpdxElement];
  assert.deepEqual(compacted, f.document);
});

test('reports still over the limit fail without dropping or replacing evidence', t => {
  const f = spdxFixture(t, { comment: 'x'.repeat(16777216) });
  const before = fs.readFileSync(f.file);
  const result = f.limit();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no evidence was removed/);
  assert.deepEqual(fs.readFileSync(f.file), before);
  assert.deepEqual(fs.readdirSync(f.dir), [path.basename(f.file)]);
});

test('pre-signing validation rejects an oversized SPDX report before returning subjects', t => {
  const f = fixture(t, ['amd64']);
  f.generate();
  fs.writeFileSync(path.join(f.reports, 'linux-amd64.spdx.json'), JSON.stringify({
    spdxVersion: 'SPDX-2.3', SPDXID: 'SPDXRef-DOCUMENT', comment: 'x'.repeat(16777216),
  }));
  const result = f.prepare();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /16 MiB signing limit/);
  assert.ok(!fs.existsSync(f.env.GITHUB_OUTPUT));
});

for (const prepare of ['false', 'true']) {
  test(`large SBOM generation enforces the signing limit only when prepare-attestation=${prepare}`, t => {
    const f = fixture(t, ['amd64']);
    const source = spdxFixture(t, { comment: 'x'.repeat(16777216) });
    f.env.SPDX_FIXTURE = source.file;
    f.env.PREPARE_ATTESTATION = prepare;
    const result = f.run(path.join(buildScripts, 'sbom-oci.sh'));
    assert.equal(result.status === 0, prepare === 'false', result.stderr);
    if (prepare === 'false') {
      assert.deepEqual(fs.readFileSync(path.join(f.reports, 'linux-amd64.spdx.json')), fs.readFileSync(source.file));
    }
  });
}

for (const [bytes, success] of [[16777216, true], [16777217, false]]) {
  test(`SPDX signing limit at ${bytes} bytes ${success ? 'keeps the source unchanged' : 'fails closed'}`, t => {
    const f = spdxFixture(t, { files: [], comment: '' });
    f.document.comment = 'x'.repeat(bytes - fs.statSync(f.file).size);
    fs.writeFileSync(f.file, JSON.stringify(f.document));
    const before = fs.readFileSync(f.file);
    assert.equal(before.length, bytes);
    const result = f.limit();
    assert.equal(result.status === 0, success, result.stderr);
    if (!success) assert.match(result.stderr, /no evidence was removed/);
    assert.deepEqual(fs.readFileSync(f.file), before);
    assert.deepEqual(fs.readdirSync(f.dir), [path.basename(f.file)]);
  });
}

for (const [name, suffix] of [['original', '.spdx.original.json'], ['map', '.spdx-id-map.json']]) {
  test(`SPDX normalization refuses an existing ${name} sidecar`, t => {
    const f = spdxFixture(t);
    fs.appendFileSync(f.file, ' '.repeat(16777216));
    const before = fs.readFileSync(f.file);
    const sidecar = f.file.replace('.spdx.json', suffix);
    const existing = Buffer.from(`existing ${name} evidence\n`);
    fs.writeFileSync(sidecar, existing);
    const result = f.limit();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Refusing to replace existing SPDX source evidence/);
    assert.deepEqual(fs.readFileSync(f.file), before);
    assert.deepEqual(fs.readFileSync(sidecar), existing);
    assert.deepEqual(fs.readdirSync(f.dir).sort(), [path.basename(f.file), path.basename(sidecar)].sort());
  });
}

test('SPDX normalization preserves source when final report rename fails', t => {
  const f = spdxFixture(t);
  fs.appendFileSync(f.file, ' '.repeat(16777216));
  const before = fs.readFileSync(f.file);
  const bin = path.join(f.dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'mv'), `#!/usr/bin/env node
const fs = require('node:fs');
const [source, destination] = process.argv.slice(2).filter(arg => arg !== '--');
if (destination === process.env.FAIL_REPORT_RENAME) {
  process.stderr.write('injected final SPDX report rename failure\\n');
  process.exit(73);
}
fs.renameSync(source, destination);
`, { mode: 0o755 });
  const result = f.limit({
    PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAIL_REPORT_RENAME: f.file,
  });
  assert.equal(result.status, 73, result.stderr);
  assert.match(result.stderr, /injected final SPDX report rename failure/);
  assert.deepEqual(fs.readFileSync(f.file), before);
  const original = f.file.replace('.spdx.json', '.spdx.original.json');
  const mapping = f.file.replace('.spdx.json', '.spdx-id-map.json');
  assert.deepEqual(fs.readFileSync(original), before);
  const map = JSON.parse(fs.readFileSync(mapping));
  assert.deepEqual(map.fileIds, { 'SPDXRef-f0': f.document.files[0].SPDXID });
  assert.deepEqual(fs.readdirSync(f.dir).sort(),
    ['bin', path.basename(f.file), path.basename(original), path.basename(mapping)].sort());
});
