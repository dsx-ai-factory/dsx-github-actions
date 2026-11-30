# Copyright 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest

ACTION = Path(__file__).resolve().parents[1]
ROOT = ACTION.parents[2]
SCRIPT = ACTION / 'scripts/install-fern-cli.sh'
REVIEWED = ACTION / 'fern-cli-integrity.txt'
TARBALL = b'not a real tarball: the fake npm only copies these bytes\n'

# A stand-in for npm. `pack` writes TARBALL to the destination, `install`
# creates what npm would leave in the prefix. Every call is recorded.
FAKE_NPM = r'''#!/usr/bin/env python3
import json, os, sys
from pathlib import Path

args = sys.argv[1:]
with open(os.environ['CALLS'], 'a') as calls:
    calls.write(json.dumps(args) + '\n')
if args[0] == 'pack':
    spec = args[-1]
    name, version = spec.rsplit('@', 1)
    destination = Path(args[args.index('--pack-destination') + 1])
    if os.environ.get('FAKE_PACK') != 'nothing':
        (destination / f'{name}-{version}.tgz').write_bytes(Path(os.environ['FAKE_TARBALL']).read_bytes())
    print(f'{name}-{version}.tgz')
elif args[0] == 'install':
    modules = Path(args[args.index('--prefix') + 1]) / 'node_modules'
    package = modules / 'fern-api'
    package.mkdir(parents=True)
    (package / 'cli.cjs').write_text('#!/usr/bin/env node\n')
    (package / 'package.json').write_text(json.dumps(
        {'name': 'fern-api', 'version': os.environ.get('FAKE_INSTALLED_VERSION', '9.9.9')}))
    (modules / '.bin').mkdir()
    if os.environ.get('FAKE_INSTALL') != 'no-bin':
        (modules / '.bin/fern').symlink_to('../fern-api/cli.cjs')
        (package / 'cli.cjs').chmod(0o755)
    if os.environ.get('FAKE_INSTALL') == 'extra':
        extra = modules / '@boundaryml/baml'
        extra.mkdir(parents=True)
        (extra / 'package.json').write_text('{"name":"@boundaryml/baml"}')
    # npm leaves empty scope directories for the optional packages it omits.
    (modules / '@scarf').mkdir(exist_ok=True)
else:
    sys.exit(f'unexpected npm call: {args}')
'''


def integrity_of(data):
    return 'sha512-' + base64.b64encode(hashlib.sha512(data).digest()).decode()


def reviewed_versions():
    entries = {}
    for line in REVIEWED.read_text().splitlines():
        if line and not line.startswith('#'):
            version, integrity = line.split(' ')
            entries[version] = integrity
    return entries


@unittest.skipUnless(shutil.which('node'), 'node is required to hash the tarball')
class InstallFernCliTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='fern-cli-test-')
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        (self.bin / 'npm').write_text(FAKE_NPM)
        (self.bin / 'npm').chmod(0o755)
        (self.root / 'runner-temp').mkdir()
        (self.root / 'tarball').write_bytes(TARBALL)
        self.env = {
            'PATH': f"{self.bin}{os.pathsep}{os.environ['PATH']}",
            'HOME': str(self.root),
            'RUNNER_TEMP': str(self.root / 'runner-temp'),
            'GITHUB_PATH': str(self.root / 'github-path'),
            'GITHUB_ENV': str(self.root / 'github-env'),
            'CALLS': str(self.root / 'calls'),
            'FAKE_TARBALL': str(self.root / 'tarball'),
            'FERN_CLI_VERSION': '9.9.9',
            'FERN_CLI_INTEGRITY': integrity_of(TARBALL),
        }

    def install(self, script=SCRIPT, **env):
        return subprocess.run(['bash', str(script)], cwd=self.root, env=self.env | env,
                              capture_output=True, text=True, timeout=30)

    def calls(self):
        path = self.root / 'calls'
        return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []

    def leftovers(self):
        return sorted(path.name for path in (self.root / 'runner-temp').iterdir())

    def assert_rejected(self, result, message, *, npm_calls):
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(message, result.stderr)
        self.assertEqual([call[0] for call in self.calls()], npm_calls)
        self.assertFalse((self.root / 'github-path').exists(), 'nothing may reach PATH after a failure')
        self.assertFalse((self.root / 'github-env').exists())
        self.assertEqual(self.leftovers(), [], 'a failed install must leave nothing behind')

    def test_installs_only_the_checked_tarball_without_scripts(self):
        result = self.install()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        pack, install = self.calls()
        self.assertEqual(pack[0], 'pack')
        self.assertIn('--ignore-scripts', pack)
        self.assertEqual(pack[-1], 'fern-api@9.9.9')
        self.assertEqual(install[0], 'install')
        for flag in ('--ignore-scripts', '--omit=optional', '--no-package-lock', '--no-save'):
            self.assertIn(flag, install)
        self.assertNotIn('--global', install)
        self.assertNotIn('-g', install)
        # The checked file is what gets installed, not a registry name.
        self.assertTrue(install[-1].endswith('/download/fern-api-9.9.9.tgz'), install[-1])
        prefix = Path(install[install.index('--prefix') + 1])
        self.assertEqual(prefix.parent, self.root / 'runner-temp')
        self.assertEqual((self.root / 'github-path').read_text(), f'{prefix}/node_modules/.bin\n')
        # Later steps must run this CLI, not a release it fetches at run time.
        self.assertEqual((self.root / 'github-env').read_text(), 'FERN_NO_VERSION_REDIRECTION=true\n')
        self.assertTrue((prefix / 'node_modules/.bin/fern').exists())
        self.assertFalse((prefix / 'download').exists())

    def test_tarball_that_differs_from_the_integrity_is_not_installed(self):
        (self.root / 'tarball').write_bytes(TARBALL + b'tampered')
        self.assert_rejected(self.install(), 'does not match the expected integrity', npm_calls=['pack'])

    def test_missing_tarball_is_not_installed(self):
        self.assert_rejected(self.install(FAKE_PACK='nothing'), 'npm did not return', npm_calls=['pack'])

    def test_version_without_a_reviewed_integrity_is_rejected_before_any_download(self):
        self.assertNotIn('9.9.9', reviewed_versions())
        self.assert_rejected(self.install(FERN_CLI_INTEGRITY=''), 'has no reviewed integrity', npm_calls=[])

    def test_inexact_versions_are_rejected_before_any_download(self):
        for version in ('latest', '5.186', '^5.186.0', '5.186.0 || 6', '5.186.0;id', '../5.186.0', ''):
            with self.subTest(version=version):
                result = self.install(FERN_CLI_VERSION=version)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(self.calls(), [])
                self.assertFalse((self.root / 'github-path').exists())

    def test_malformed_integrity_is_rejected_before_any_download(self):
        good = integrity_of(TARBALL)
        for integrity in ('sha1-' + good[7:], good[:-2], good + 'A', 'sha512-' + '!' * 86 + '==',
                          good.replace('sha512-', 'sha512-\n'), 'sha512-' + good[7:] + ' ' + good):
            with self.subTest(integrity=integrity):
                self.assert_rejected(self.install(FERN_CLI_INTEGRITY=integrity),
                                     'must be an npm sha512 integrity value', npm_calls=[])

    def test_any_other_installed_package_is_rejected(self):
        self.assert_rejected(self.install(FAKE_INSTALL='extra'),
                             'did not install exactly the checked Fern CLI package', npm_calls=['pack', 'install'])

    def test_missing_executable_is_rejected(self):
        self.assert_rejected(self.install(FAKE_INSTALL='no-bin'),
                             'did not install exactly the checked Fern CLI package', npm_calls=['pack', 'install'])

    def test_tarball_of_another_version_is_rejected(self):
        self.assert_rejected(self.install(FAKE_INSTALLED_VERSION='9.9.8'),
                             'contains Fern CLI 9.9.8, not 9.9.9', npm_calls=['pack', 'install'])

    def test_reviewed_list_supplies_the_integrity(self):
        # The script reads the list next to its own directory, so use a copy
        # of the action with a list that names the fake release.
        action = self.root / 'action'
        (action / 'scripts').mkdir(parents=True)
        shutil.copy(SCRIPT, action / 'scripts/install-fern-cli.sh')
        (action / 'fern-cli-integrity.txt').write_text(
            f'# comment 9.9.9 sha512-ignored\n9.9.8 {integrity_of(b"other")}\n9.9.9 {integrity_of(TARBALL)}\n')
        script = action / 'scripts/install-fern-cli.sh'
        result = self.install(script, FERN_CLI_INTEGRITY='')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual([call[0] for call in self.calls()], ['pack', 'install'])
        (self.root / 'calls').unlink()
        (self.root / 'github-path').unlink()
        (self.root / 'github-env').unlink()
        shutil.rmtree(self.root / 'runner-temp')
        (self.root / 'runner-temp').mkdir()
        # The caller's value wins over the list, so a wrong one is refused.
        self.assert_rejected(self.install(script, FERN_CLI_INTEGRITY=integrity_of(b'other')),
                             'does not match the expected integrity', npm_calls=['pack'])


class ReviewedFernReleasesTest(unittest.TestCase):
    def test_every_entry_is_an_exact_version_with_a_sha512(self):
        entries = [line for line in REVIEWED.read_text().splitlines() if line and not line.startswith('#')]
        self.assertTrue(entries)
        for line in entries:
            with self.subTest(line=line):
                self.assertRegex(line, r'^[0-9]+\.[0-9]+\.[0-9]+ sha512-[A-Za-z0-9+/]{86}==$')
        self.assertEqual(len(reviewed_versions()), len(entries), 'a version is listed twice')

    def test_default_versions_are_reviewed(self):
        reviewed = reviewed_versions()
        sources = [ACTION / 'action.yml', *sorted((ROOT / '.github/workflows').glob('*fern-docs*.yml'))]
        defaults = set()
        for source in sources:
            text = source.read_text()
            lines = text.splitlines()
            for number, line in enumerate(lines):
                if line.strip() not in ('fern-cli-version:', 'fern_cli_version:'):
                    continue
                indent = len(line) - len(line.lstrip())
                for nested in lines[number + 1:]:
                    if nested.strip() and len(nested) - len(nested.lstrip()) <= indent:
                        break
                    match = re.fullmatch(r"\s+default: '([^']+)'", nested)
                    if match:
                        defaults.add(match.group(1))
            with self.subTest(source=source.name):
                self.assertNotIn('npm install --global', text)
        self.assertTrue(defaults, 'no default Fern CLI version found')
        for version in defaults:
            with self.subTest(version=version):
                self.assertIn(version, reviewed)

    def test_action_installs_through_the_checked_script(self):
        text = (ACTION / 'action.yml').read_text()
        self.assertIn('run: bash "$ACTION_PATH/scripts/install-fern-cli.sh"', text)
        self.assertIn('FERN_CLI_INTEGRITY: ${{ inputs.fern-cli-integrity }}', text)
        for workflow in sorted((ROOT / '.github/workflows').glob('*fern-docs*.yml')):
            text = workflow.read_text()
            if 'fern-cli-version:' in text:
                with self.subTest(workflow=workflow.name):
                    self.assertIn('fern-cli-integrity: ${{ inputs.fern_cli_integrity }}', text)


if __name__ == '__main__':
    unittest.main()
