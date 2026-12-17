# release-action

## Scope

Calculate the next version, tag it, and create the GitHub release. Callers
build and publish their own packages and images.

## Technology

Reusable GitHub Actions workflows (YAML), Node.js, and Semantic Release.

## Caller usage

Pin the latest published version tag from
[the releases page](https://github.com/Living-Proof-Labs/release-action/releases)
when calling the reusable workflows from a consumer repository:

```yaml
jobs:
  verify:
    uses: ./.github/workflows/verify.yml
  release:
    needs: verify
    if: github.ref == 'refs/heads/main'
    permissions:
      contents: write
    uses: Living-Proof-Labs/release-action/.github/workflows/semantic-release.yml@vX.Y.Z
```

- [publish workflow](.github/workflows/semantic-release.yml): tags `main` and
  creates a draft or published GitHub release.
- [candidate workflow](.github/workflows/semantic-release-candidate.yml):
  read-only build version and candidate forecast for pull requests and `main`.
- [Semantic Release action](.github/actions/semantic-release/action.yml):
  composite action invoked by both reusable workflows.
- [publish draft release action](.github/actions/publish-draft-release/action.yml):
  uploads verified assets to a draft release, publishes it, and checks
  anonymous public downloads.
- [verification gate action](.github/actions/verification-gate/action.yml):
  validates required job results and allowed per-event skips for
  `Repository verification gate`.

Both reusable workflows run inside the shared `livingproof` development
container with `options: --user root`, so callers do not need extra container
or user options. Callers invoking `.github/actions/semantic-release` directly
inside a container job must run with `options: --user root` (or provide Node
`>=24.10.0` and preinstalled `node_modules`).

Python PR wheels use versions such as `1.7.0.dev89+gha.49213648637.1`:
`89` is the workflow run number, `49213648637` is the workflow run ID,
and `1` is the attempt. These are CI artifacts, not PyPI releases. Stable
release versions have no development or local label.

## Development

Requires Node `>=24.10.0` and Task `3.54.0` (both provided by the shared
`ghcr.io/living-proof-labs/livingproof:<version>-development` image):

```bash
task setup
task verify
```

## Relationships

[Collaboration Guidelines](https://github.com/Living-Proof-Labs/collaboration-guidelines)
defines the release policy. Each repository calls this workflow and uses its
version, tag, and commit for downstream jobs.

Extracted from `Living-Proof-Labs/collaboration-guidelines` commit
`d8192d8af6d671de422b9ea2ae0105ab43bf877f`.
