<!-- SPDX-License-Identifier: Apache-2.0 -->
# Agent instructions

<!-- renovate: guidelines -->
[collaboration-guidelines v10.0.46](https://github.com/Living-Proof-Labs/collaboration-guidelines/blob/v10.0.46/AGENTS.md)
applies, with its procedures, to every change in this repository.

Local additions:

- This repository hosts the reusable Living Proof Labs Semantic Release
  workflows and composite action.
- Keep the caller interface, version formats, permissions, and main or
  pull-request guards intact; callers build and publish their own artifacts.
- Original repository content is Apache-2.0.
- Use `task setup` and `task verify` locally and in continuous integration.
- Substantive changes stay in a draft pull request until independent review.
- Do not enable new registry/security permissions or alter organization settings.
