# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[3]
ACTION_DIR = ROOT / ".github/actions/codeql-scan"
ACTION = ACTION_DIR / "action.yml"
MERGE = ACTION_DIR / "scripts/merge-sarif.sh"


def sarif(*levels):
    results = [
        {"ruleId": f"rule/{level}-{index}", "level": level, "message": {"text": level}}
        for index, level in enumerate(levels)
    ]
    return {"version": "2.1.0", "runs": [{"tool": {"driver": {"name": "CodeQL"}}, "results": results}]}


class CodeqlScanSarifTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="codeql-scan-")
        self.addCleanup(self.temp.cleanup)
        self.workspace = Path(self.temp.name) / "workspace"
        self.results = self.workspace / "results"
        self.results.mkdir(parents=True)
        self.runner_temp = Path(self.temp.name) / "runner-temp"
        self.runner_temp.mkdir()

    def write(self, name, document):
        (self.results / name).write_text(json.dumps(document))

    def step(self, name):
        result = subprocess.run(
            ["yq", "-o=json", f'.runs.steps[] | select(.name == "{name}")', str(ACTION)],
            capture_output=True, text=True, check=True, timeout=15,
        )
        return json.loads(result.stdout)

    def gate(self, severity="error"):
        script = self.step("Quality Gate")["run"]
        for expression, value in {
            "${{ inputs.fail-on-findings }}": "true",
            "${{ inputs.fail-on-severity }}": severity,
            "${{ github.workspace }}": str(self.workspace),
        }.items():
            script = script.replace(expression, value)
        self.assertNotIn("${{", script)
        return subprocess.run(
            ["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script],
            cwd=self.workspace, capture_output=True, text=True, timeout=30,
            env={**os.environ, "GITHUB_ACTION_PATH": str(ACTION_DIR), "RUNNER_TEMP": str(self.runner_temp)},
        )

    def merge(self):
        return subprocess.run(
            ["bash", str(MERGE), str(self.results), str(self.runner_temp / "merged.sarif")],
            capture_output=True, text=True, timeout=30,
        )

    def test_gate_fails_when_any_language_has_findings(self):
        # One file is clean and the other one has the finding. Both orders are
        # covered because the order in which the files are listed is not fixed.
        for clean, dirty in (("javascript.sarif", "python.sarif"), ("python.sarif", "javascript.sarif")):
            with self.subTest(dirty=dirty):
                self.write(clean, sarif())
                self.write(dirty, sarif("error"))
                result = self.gate()
                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn("Errors (Critical/High): 1", result.stdout)

    def test_gate_adds_up_findings_of_every_language(self):
        self.write("javascript.sarif", sarif("error", "warning"))
        self.write("python.sarif", sarif("error", "note"))
        result = self.gate("note")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("Total Issues: 4", result.stdout)
        self.assertIn("Errors (Critical/High): 2", result.stdout)

    def test_gate_passes_when_every_language_is_clean(self):
        self.write("javascript.sarif", sarif())
        self.write("python.sarif", sarif("warning"))
        result = self.gate()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("Quality Gate: PASSED", result.stdout)

    def test_gate_with_one_language_is_unchanged(self):
        self.write("go.sarif", sarif("error", "warning"))
        failed = self.gate()
        self.assertEqual(failed.returncode, 1, failed.stdout + failed.stderr)
        self.assertIn("Total Issues: 2", failed.stdout)

        self.write("go.sarif", sarif("warning"))
        passed = self.gate()
        self.assertEqual(passed.returncode, 0, passed.stdout + passed.stderr)

    def test_gate_without_sarif_keeps_the_warning(self):
        result = self.gate()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("No SARIF file found", result.stdout)

    def test_gate_without_results_directory_still_fails(self):
        self.results.rmdir()
        result = self.gate()
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("Quality Gate: PASSED", result.stdout)

    def test_merge_keeps_the_runs_of_every_file(self):
        self.write("javascript.sarif", sarif("error"))
        self.write("python.sarif", sarif("warning", "note"))
        result = self.merge()
        self.assertEqual(result.returncode, 0, result.stderr)
        merged = Path(result.stdout.strip())
        self.assertEqual(merged, self.runner_temp / "merged.sarif")
        document = json.loads(merged.read_text())
        self.assertEqual(document["version"], "2.1.0")
        self.assertEqual(len(document["runs"]), 2)
        self.assertEqual(
            sorted(item["level"] for run in document["runs"] for item in run["results"]),
            ["error", "note", "warning"],
        )

    def test_merge_without_sarif_prints_nothing(self):
        result = self.merge()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertFalse((self.runner_temp / "merged.sarif").exists())

    def test_merge_rejects_an_unreadable_sarif(self):
        self.write("javascript.sarif", sarif("error"))
        (self.results / "python.sarif").write_text("{not json")
        result = self.merge()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")

    @unittest.skipIf(os.geteuid() == 0, "root can list any directory")
    def test_merge_fails_when_the_results_cannot_be_listed(self):
        self.write("javascript.sarif", sarif("error"))
        locked = self.results / "locked"
        locked.mkdir()
        locked.chmod(0)
        self.addCleanup(locked.chmod, 0o700)
        result = self.merge()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        gate = self.gate()
        self.assertNotEqual(gate.returncode, 0)
        self.assertNotIn("Quality Gate: PASSED", gate.stdout)

    def test_gate_and_comment_read_the_merged_sarif(self):
        for name in ("Quality Gate", "Post CodeQL Results to PR"):
            with self.subTest(step=name):
                script = self.step(name)["run"]
                self.assertIn("scripts/merge-sarif.sh", script)
                self.assertNotIn("/results -name", script)


if __name__ == "__main__":
    unittest.main()
