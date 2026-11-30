# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[3]
WORKFLOWS = ROOT / ".github/workflows"

# The only checkouts that keep their credential: a later step pushes with it.
PUSHING_CHECKOUTS = {
    # "Update Major Version Tag" moves the major tag with `git push origin`.
    ("release.yml", "Checkout repository"),
    # The release candidate tag is pushed with the deploy key of this checkout.
    ("release-candidate.yml", "Checkout source history without product release configuration"),
}


def indentation(line):
    return len(line) - len(line.lstrip())


def checkout_steps(path):
    """Yield (step name, step lines) for every actions/checkout step of a workflow."""
    lines = path.read_text().splitlines()
    for start, line in enumerate(lines):
        if not line.lstrip().startswith("- "):
            continue
        depth = indentation(line)
        step = [line]
        for following in lines[start + 1:]:
            if following.strip() and indentation(following) <= depth:
                break
            step.append(following)
        # Keys of the step itself sit two columns right of its dash.
        keys = [line[depth + 2:]] + [entry[depth + 2:] for entry in step[1:] if indentation(entry) == depth + 2]
        if not any(re.match(r"uses:\s*actions/checkout@", key) for key in keys):
            continue
        names = [key.split(":", 1)[1].strip() for key in keys if key.startswith("name:")]
        yield (names[0] if names else ""), step


class WorkflowCheckoutTests(unittest.TestCase):
    def test_checkouts_keep_no_credentials(self):
        found = set()
        checked = 0
        for path in sorted(WORKFLOWS.glob("*.yml")):
            for name, step in checkout_steps(path):
                checked += 1
                persists = not any(re.fullmatch(r"\s*persist-credentials:\s*false\s*", entry) for entry in step)
                with self.subTest(workflow=path.name, step=name):
                    if (path.name, name) in PUSHING_CHECKOUTS:
                        found.add((path.name, name))
                        self.assertTrue(persists, "listed as pushing, but it keeps no credential")
                    else:
                        self.assertFalse(persists, "set persist-credentials: false, or list why it must push")
        self.assertGreater(checked, 30, "the workflow parser found too few checkouts")
        self.assertEqual(found, PUSHING_CHECKOUTS, "an exception names a checkout that no longer exists")

    def test_container_build_checkouts_are_covered(self):
        steps = list(checkout_steps(WORKFLOWS / "build-cds-containers.yml"))
        self.assertEqual([name for name, _ in steps], ["Checkout code"] * 3)

    def test_release_fetch_needs_no_credential(self):
        # publish-images reads the current main with a plain fetch. It works
        # without a credential only while nothing rewrites the remote.
        text = (WORKFLOWS / "build-cds-containers.yml").read_text()
        self.assertIn("git fetch --no-tags origin main", text)
        self.assertNotIn("extraheader", text)


if __name__ == "__main__":
    unittest.main()
