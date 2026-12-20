# Public distribution with collaborator pull requests

> **Partially updated by
> [ADR 0014](0014-deliver-reviews-via-private-github-app-with-centralized-gh-aw-execution.md):**
> This repository remains public to serve as the centralized `gh-aw` execution
> host for public **consumer repositories** with transparent Check Run logs and
> free public Actions minutes; because public Actions logs are world-readable,
> App-dispatched execution rejects private **consumer repositories**
> fail-closed.

The repository will be public under the MIT license so its reusable workflow can
be consumed outside GitHub's private same-owner sharing restrictions. It will
restrict incoming pull requests to collaborators in its own repository, without
requiring corresponding settings or author restrictions in consumer
repositories. This separates public workflow distribution from the workflow
repository's contribution policy; workflow execution authorization remains a
separate concern.

Applicable upstream copyright and permission notices must be retained when
material is copied into this repository.
