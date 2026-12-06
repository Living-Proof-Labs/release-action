# release-action

## Scope

Calculate the next version, tag it, and create the GitHub release. Callers build and publish their own packages and images.

## Technology

Reusable GitHub Actions workflow (YAML), Node.js, and Semantic Release.

## Relationships

[Collaboration Guidelines](https://github.com/Living-Proof-Labs/collaboration-guidelines) defines the release policy. Each repository calls this workflow and uses its version, tag, and commit for downstream jobs.
