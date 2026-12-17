#!/usr/bin/env bash
# SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
# SPDX-License-Identifier: Apache-2.0

# Run only after every subject's signed evidence has been verified.
set -euo pipefail
: "${IMAGE:?}" "${EXPECTED_DIGEST:?}" "${IMAGE_TAGS:?}"
# Tags may also name PROMOTE_IMAGE, a second repository on any registry.
repos=("$IMAGE" ${PROMOTE_IMAGE:+"$PROMOTE_IMAGE"})
for repo in "${repos[@]}"; do
  [[ "$repo" =~ ^[a-z0-9.-]+(:[0-9]+)?/[a-z0-9._/-]+$ ]]
done
[[ "$EXPECTED_DIGEST" =~ ^sha256:[a-f0-9]{64}$ ]]
tags=()
while IFS= read -r tag; do
  [[ -n "$tag" ]] || continue
  ok=false
  for repo in "${repos[@]}"; do
    suffix="${tag#"$repo:"}"
    if [[ "$tag" == "$repo:"* && "$suffix" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$ ]]; then ok=true; fi
  done
  [[ "$ok" == true ]] || {
    echo '::error::Release tags must belong to the attested image repository or promote_image'
    exit 1
  }
  tags+=(--tag "$tag")
done <<< "$IMAGE_TAGS"
(( ${#tags[@]} > 0 ))
# A tag already at this digest is an interrupted run finishing; any other is refused.
if [[ "${IMMUTABLE_TAGS:-false}" == true ]]; then
  err="$(mktemp)"
  trap 'rm -f "$err"' EXIT
  while IFS= read -r tag; do
    [[ -n "$tag" ]] || continue
    if existing="$(docker buildx imagetools inspect "$tag" --format '{{json .Manifest}}' 2>"$err")"; then
      [[ "$(jq -er '.digest' <<< "$existing")" == "$EXPECTED_DIGEST" ]] || {
        echo "::error::$tag already exists at another digest. Delete it to publish a new build under it."
        exit 1
      }
    # Only buildx's missing-tag error counts; an auth failure can also say "Not Found".
    elif [[ "$(tail -n 1 "$err")" != *"$tag: not found" ]]; then
      echo "::error::Could not check $tag: $(<"$err")"
      exit 1
    fi
  done <<< "$IMAGE_TAGS"
fi
# Do not wrap a plain single-platform manifest in a new index.
docker buildx imagetools create --prefer-index=false "${tags[@]}" "$IMAGE@$EXPECTED_DIGEST"
while IFS= read -r tag; do
  [[ -n "$tag" ]] || continue
  digest="$(docker buildx imagetools inspect "$tag" --format '{{json .Manifest}}' | jq -er '.digest')"
  [[ "$digest" == "$EXPECTED_DIGEST" ]] || {
    echo '::error::Release tag digest differs from the attested digest'
    exit 1
  }
done <<< "$IMAGE_TAGS"
