# Docker Build

Build (and optionally push) OCI images with Docker Buildx. Supports multi-arch builds and GitHub Actions cache (`type=gha`).

The pinned Docker helper actions use the runner-provided Node.js 24 runtime.
Updating their SHAs does not patch the runner's bundled Node.js or CA store.
The build action retains `digest` and `imageid` outputs, single-platform `load`,
the OCI layout exporter, and GHA cache forwarding. Build-record artifact uploads
introduced after build-push v5 are disabled to preserve the existing artifact
set; platform evidence uploads and the build summary remain enabled.

## Usage

### Build only (no push)

```yaml
steps:
  - uses: actions/checkout@v4

  - name: Build image (no push)
    uses: dsx-ai-factory/dsx-github-actions/.github/actions/docker-build@main
    with:
      image: ghcr.io/myorg/myapp
      tags: |
        sha-${{ github.sha }}
      push: "false"
```

### Build + push (with registry login)

```yaml
steps:
  - uses: actions/checkout@v4

  - name: Build and push
    uses: dsx-ai-factory/dsx-github-actions/.github/actions/docker-build@main
    with:
      image: nvcr.io/myorg/myapp
      tags: |
        latest
        sha-${{ github.sha }}
      push: "true"
      registry: nvcr.io
      username: ${{ secrets.NVCR_USERNAME }}
      password: ${{ secrets.NVCR_TOKEN }}
```

### Build + security scan gate + push

```yaml
steps:
  - uses: actions/checkout@v4

  - name: Build, scan, and push
    uses: dsx-ai-factory/dsx-github-actions/.github/actions/docker-build@main
    with:
      image: nvcr.io/myorg/myapp
      tags: |
        latest
        sha-${{ github.sha }}
      security-scan-enabled: "true"
      security-scan-fail-on-critical: "true" # set to "false" to allow criticals without failing
      push: "true"
      registry: nvcr.io
      username: ${{ secrets.NVCR_USERNAME }}
      password: ${{ secrets.NVCR_TOKEN }}
```

### Configure scan exceptions

Set `security-scan-config` to a Grype YAML config file in the caller checkout.
Relative paths resolve from the caller working directory. After symlinks are
resolved, the file must be inside `GITHUB_WORKSPACE`. It must be a single YAML
document whose only top-level key is `ignore`; settings such as `db` or `registry`
are rejected, so a config cannot change where Grype gets its data or how it
authenticates. The action installs `yq` when the runner lacks it, copies the file,
and mounts it read-only for every platform scan. Missing, unreadable, misplaced,
or invalid files fail the scan. An empty input uses Grype defaults.

```yaml
- uses: dsx-ai-factory/dsx-github-actions/.github/actions/docker-build@<commit-sha>
  with:
    image: ghcr.io/myorg/myapp
    security-scan-enabled: "true"
    security-scan-config: .github/grype.yaml
```

A caller can scope an accepted exception to one vulnerability, package version,
and binary:

```yaml
# .github/grype.yaml
ignore:
  - vulnerability: GO-2026-6612
    package:
      name: golang.org/x/net
      version: v0.58.0
      location: /opt/spire/plugins/dsx-dpu-node-attestor-server
    reason: DPF v26.8.0 dependency, pending upstream fix.
```

Grype retains suppressed findings in each JSON report's `ignoredMatches` array.
The Critical gate applies to remaining findings. Callers own exception review
and removal. Only the selected config file is mounted, so paths to other local
files in the config are unavailable inside the scanner.

The reusable build workflow exposes this input as `security_scan_config`.

### Prepare signed publication, with or without vulnerability scanning

SBOM generation and vulnerability scanning are independent. Set
`prepare-attestation: "true"` on the composite action (or `prepare_attestation: true`
on the build workflow) to produce per-platform SPDX SBOMs. With `push: true`, this
publishes **only a run-unique candidate**, not the requested release tags. Then call
`attest-image.yml` to sign and verify all subjects before promoting those tags.

The separate workflow keeps OIDC permissions out of existing build-only callers.
Call it only on trusted publication events, and pin both workflows to the same
reviewed commit. For example, the following jobs belong in a trusted release workflow:

```yaml
jobs:
  build:
    uses: dsx-ai-factory/dsx-github-actions/.github/workflows/docker-build.yml@<commit-sha>
    permissions:
      contents: read
      packages: write
    with:
      image: ghcr.io/myorg/myapp
      tags: sha-${{ github.sha }}
      platforms: linux/amd64,linux/arm64 # linux/amd64 alone uses the same flow
      registry: ghcr.io
      push: true
      prepare_attestation: true
      security_scan_enabled: false # true adds a scan gate before candidate push
    secrets:
      REGISTRY_USERNAME: ${{ github.actor }}
      REGISTRY_PASSWORD: ${{ secrets.GITHUB_TOKEN }}

  attest-and-publish:
    needs: build # include your smoke-test jobs here when applicable
    uses: dsx-ai-factory/dsx-github-actions/.github/workflows/attest-image.yml@<commit-sha>
    permissions:
      contents: read
      packages: write
      id-token: write
      attestations: write
    with:
      image: ghcr.io/myorg/myapp
      digest: ${{ needs.build.outputs.digest }}
      platforms: linux/amd64,linux/arm64
      sbom_artifact_id: ${{ needs.build.outputs.sbom_artifact_id }}
      tags: ${{ needs.build.outputs.tags }}
      registry: ghcr.io
    secrets:
      REGISTRY_USERNAME: ${{ github.actor }}
      REGISTRY_PASSWORD: ${{ secrets.GITHUB_TOKEN }}
```

For a composite-action caller, expose `digest`, `tags`, and `sbom-artifact-id` as
job outputs, then call the same attestation workflow from a dependent job.
`push: false` still generates local evidence but does not upload a candidate to
the registry; the signing workflow requires the candidate to be present.

| Scan | Prepare attestation | Build action behavior |
| --- | --- | --- |
| Off | Off | Existing Buildx build/push behavior |
| On | Off | SBOM + scan all requested platforms, then publish requested tags |
| Off | On | SBOM all requested platforms, then push candidate only |
| On | On | SBOM + scan all requested platforms, then push candidate only |

The attestation workflow validates the registry's runtime platform set against the
build evidence. It signs an SPDX SBOM for each platform manifest, and provenance
for the root plus each distinct platform digest. This also handles a plain
single-platform manifest and a single-platform index containing BuildKit metadata.
It fetches the signed evidence from the registry and checks the signer workflow,
source ref/commit, subject digest, and expected SBOM contents. Every matrix job must
succeed before release tags are promoted, without rebuilding or changing the root
digest. A failure can leave a candidate and partial attestations, but will not
promote release tags. Registry tag updates are not an atomic transaction.

Leave the attestation workflow's `tags` empty to sign/verify only, keeping a
project-specific promotion policy (for example, CDS smoke tests and version gates).
Callers remain responsible for release-event restrictions and concurrency ordering
of mutable tags such as `latest`. Signing does not imply vulnerability scanning or
application/runtime testing; those gates must be explicitly enabled or supplied.

GitHub's signing action limits each SPDX predicate to 16 MiB. When preparing
attestations, oversized reports get shorter document-local file IDs and matching
references in a distinct document namespace. No packages, files, checksums,
licenses, or relationships are removed. The evidence artifact also retains
`*.spdx.original.json` and `*.spdx-id-map.json` for comparison and reversal.
Smaller reports stay byte-for-byte unchanged. A report that still exceeds the
limit fails before candidate publication; scan-only callers are unchanged.

The signed path requires GitHub artifact-attestation access for the caller repo,
registry support for the OCI attestations written by `actions/attest`, and a Linux
runner with Docker, Bash, jq, and a `gh` CLI supporting `--bundle-from-oci`.
GHCR is the initial integration target; other registries require their own E2E
verification. Existing non-attested registry publication is unchanged.

Consumers can verify each platform by its manifest digest:

```bash
# Provenance: run for the root digest and each platform digest.
gh attestation verify oci://ghcr.io/myorg/myapp@sha256:<digest> \
  --repo myorg/myrepo --source-ref refs/heads/main --source-digest <source-commit> \
  --signer-workflow dsx-ai-factory/dsx-github-actions/.github/workflows/attest-image.yml \
  --signer-digest <shared-workflow-commit> --bundle-from-oci \
  --predicate-type https://slsa.dev/provenance/v1

# SBOM: run for each platform manifest digest, not the multi-platform index.
gh attestation verify oci://ghcr.io/myorg/myapp@sha256:<platform-digest> \
  --repo myorg/myrepo --source-ref refs/heads/main --source-digest <source-commit> \
  --signer-workflow dsx-ai-factory/dsx-github-actions/.github/workflows/attest-image.yml \
  --signer-digest <shared-workflow-commit> --bundle-from-oci \
  --predicate-type https://spdx.dev/Document/v2.3
```

Use the actual release source ref, commit, and reviewed workflow commit rather than
copying the example's `main` policy for a tag-based release. With
`attestation_store: github`, omit `--bundle-from-oci`: the attestations are in
GitHub's store, not the registry.

`attest-image.yml` also takes:

| Input | Purpose |
| --- | --- |
| `environment` | GitHub environment every job runs in. A secret mapped explicitly, such as `REGISTRY_PASSWORD: ${{ secrets.NGC_TOKEN }}`, resolves in that environment, so it can hold the credentials. |
| `registry_username` | A registry username that is not a secret, such as NGC's `$oauthtoken`. |
| `attestation_store` | `github` keeps attestations in GitHub's store, for registries without the OCI referrers API. |
| `subject_name` | Name the attestations record instead of `image`, with `attestation_store: github`. For an image in a private registry, a public name keeps the private path out of attestations anyone can read once the repository is public. Verification matches by digest, not name. |
| `promote_image` | A second repository, on any registry, that `tags` may also name. On a different registry other than `ghcr.io`, it needs `PROMOTE_REGISTRY_USERNAME` and `PROMOTE_REGISTRY_PASSWORD`. On the same registry, the source credentials must be able to write it: Docker holds one credential per registry. |
| `immutable_tags` | Refuse any tag in `tags` that already points at another digest, checked in both repositories before the first tag is written. A tag already at this digest passes, so re-running failed jobs finishes an interrupted release. Use it for release tags, not for moving tags such as `latest`. The check and the write are separate registry calls, so every run that can publish a tag must share one concurrency group keyed on that tag, with `cancel-in-progress: false`. For a release triggered by pushing the tag, `group: release-${{ github.ref }}` does this. Runs whose tag sets can overlap, such as one publishing `v1` and `1.0` and another `1.0` and `release-1`, must share one group, or a lock that covers every tag they publish. Groups apply within one repository; writers in different repositories need a lock of their own. |

The workflow outputs `platform_digests`, a JSON object mapping each platform,
such as `linux/amd64`, to the manifest digest it verified against the registry.
Read one with `fromJSON(needs.<job>.outputs.platform_digests)['linux/amd64']`.

On `ghcr.io`, `REGISTRY_USERNAME` and `REGISTRY_PASSWORD` default to the
workflow's own credentials. Attestations do not travel with a copy to
`promote_image`; verify the copy against GitHub's store, without
`--bundle-from-oci`.

## Inputs

| Input | Description | Required | Default |
| --- | --- | --- | --- |
| `image` | Image repository without tag (e.g. `nvcr.io/org/app` or `ghcr.io/org/app`) | Yes | |
| `tags` | Tags (comma or newline separated). Each item may be a tag (`latest`) or a full ref (`ghcr.io/org/app:latest`). If empty, defaults to `sha-<shortsha>`. | No | `""` |
| `context` | Build context | No | `.` |
| `dockerfile` | Path to Dockerfile | No | `Dockerfile` |
| `platforms` | Target platforms | No | `linux/amd64,linux/arm64` |
| `push` | Whether to push | No | `false` |
| `anonymous-build` | Exclude existing registry credentials and defer publication login until after building | No | `false` |
| `load` | Load a single-platform image into Docker for local tests; cannot be combined with scanning, attestation preparation, or anonymous publication | No | `false` |
| `registry` | Registry host for login (`nvcr.io`, `ghcr.io`). Empty means Docker Hub. | No | `""` |
| `username` | Registry username (used when `push: "true"`) | No | `""` |
| `password` | Registry password/token (used when `push: "true"`) | No | `""` |
| `cache` | Enable GitHub Actions cache (`type=gha`) | No | `true` |
| `cache-scope` | Cache scope (defaults to sanitized `image`) | No | `""` |
| `build-args` | Build args (one per line, `KEY=VALUE`) | No | `""` |
| `labels` | OCI labels (one per line, `key=value`) | No | `""` |
| `target` | Target stage | No | `""` |
| `buildkit-config` | BuildKit config path, or empty for Docker defaults | No | `/etc/buildkit/buildkitd.toml` |
| `provenance` | Provenance setting (empty uses docker default) | No | `""` |
| `sbom` | SBOM setting (empty uses docker default) | No | `""` |
| `security-scan-enabled` | If `true`, build once to OCI, scan every requested Linux platform, then optionally publish the same digest | No | `false` |
| `security-scan-fail-on-critical` | If `true`, fail when Critical vulnerabilities are found | No | `true` |
| `security-scan-config` | Path to a Grype config file inside the caller workspace that contains only `ignore` rules, used when scanning is enabled | No | `""` |
| `prepare-attestation` | Generate SBOMs independently of scanning; when pushing, publish only a candidate for `attest-image.yml` | No | `false` |

## Outputs

| Output | Description |
| --- | --- |
| `digest` | Image digest reported by `docker/build-push-action` |
| `imageid` | Local image ID for smoke tests when `load: "true"` |
| `tags` | Normalized fully qualified image refs used for the build |
| `sbom-artifact-id` | Same-run artifact ID containing per-platform SBOMs and digest mapping |
| `candidate` | Run-unique candidate reference when preparing attestations (pushed only with `push: true`) |

## Notes

- With `anonymous-build: "true"`, BuildKit uses an isolated Docker configuration without registry credentials or credential helpers. Docker proxy settings remain available as build arguments. Existing registry logins remain available for publication and are excluded from the build. When pushing, the action builds all platforms to OCI, then logs in with the supplied push credentials and publishes with Skopeo. With `push: "false"`, anonymous builds can use `load: "true"` for single-platform local tests.

  ```yaml
  - uses: ./.github/actions/docker-build
    with:
      image: nvcr.io/example/team/service
      tags: 1.2.3-rc.1
      platforms: linux/amd64,linux/arm64
      push: "true"
      anonymous-build: "true"
      registry: nvcr.io
      username: $oauthtoken
      password: ${{ secrets.NGC_PUSH_KEY }}
  ```

- If `push: "true"` but `username/password` are not provided, this action assumes you have already logged in earlier in the job.
- Scanned publication resolves Docker `credHelpers` / `credsStore` on the host (or reads inline credentials). Only the destination registry's credentials are passed to Skopeo through a temporary `0600` authfile, which is removed on exit; host credential helpers must be available in `PATH`.
- When `security-scan-enabled: "true"`, Buildx exports all requested platforms once to `$RUNNER_TEMP/docker-build-scan.XXXXXX/candidate` (an OCI layout, not the Docker daemon or a registry). Allow enough runner disk space for all platforms and scanner extraction.
- `scripts/sbom-oci.sh` catalogs each platform with Syft; the separate `scripts/scan-oci.sh` scans those SBOMs with Grype only when scanning is enabled. These tools inspect files; they do not execute the target image. Reports and SPDX SBOMs for each platform are uploaded as a workflow artifact, including on scan failure.
- The separate **Publish OCI artifact** step runs only after any enabled scanning succeeds and `push: "true"`. Skopeo copies the original index, images, and attestations with `--all --preserve-digests`; there is no second build. It targets only a candidate when `prepare-attestation` is enabled, otherwise the requested tags. Disabling scanning, attestation preparation, and anonymous build retains the existing direct Buildx push path.
- Setting `security-scan-fail-on-critical: "false"` permits Critical findings, but scanner errors, missing platforms, and digest mismatches still fail the action and prevent publication.
- The scan path requires a Linux runner with Bash, jq, and Docker. Syft, Grype, and Skopeo run in digest-pinned containers configured in `action.yml`; no Python or host installation of these tools is needed. The bundled script is resolved through `$GITHUB_ACTION_PATH`, so callers do not need it in their own checkout.
