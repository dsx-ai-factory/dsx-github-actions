#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# CodeQL writes one SARIF file per analyzed language. Merge the runs of every
# SARIF file in the results directory into one document and print its path, so
# the quality gate and the PR comment count the findings of all languages.
# Prints nothing when the directory has no SARIF file, and fails when the
# directory does not exist (the analysis did not get to write its results).
set -euo pipefail
results_dir="${1:?Results directory required}"
merged="${2:?Merged SARIF path required}"

if [ ! -d "$results_dir" ]; then
  echo "::error::CodeQL results directory not found: $results_dir" >&2
  exit 1
fi

# A listing that fails must stop the caller: an incomplete list would let the
# gate pass on the files that could be read.
if ! listing=$(find "$results_dir" -name '*.sarif' -type f | LC_ALL=C sort); then
  echo "::error::Unable to list the CodeQL SARIF files in $results_dir" >&2
  exit 1
fi

if [ -z "$listing" ]; then
  exit 0
fi

files=()
while IFS= read -r file; do
  files+=("$file")
done <<< "$listing"

# A file that is empty or has no runs array is a result that was not written
# in full. Merging it would count as zero findings and let the gate pass.
for file in "${files[@]}"; do
  if ! jq -e '.runs | type == "array"' "$file" > /dev/null 2>&1; then
    echo "::error::Not a readable SARIF file: $file" >&2
    exit 1
  fi
done

if ! jq -s '{version: (.[0].version // "2.1.0"), runs: [.[] | .runs[]]}' "${files[@]}" > "$merged.tmp"; then
  rm -f "$merged.tmp"
  echo "::error::Unable to read the CodeQL SARIF files in $results_dir" >&2
  exit 1
fi
mv "$merged.tmp" "$merged"

echo "Merged ${#files[@]} SARIF file(s) from $results_dir" >&2
echo "$merged"
