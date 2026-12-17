# Contributing

Assay is built on Foundry. The Foundry contribution guide and definition of done
apply here too.

## Local checks

```sh
mise install
mise run install
mise run typecheck
mise run test
mise run build

npm run test:fixtures   # golden fixture payload, telemetry and event trace
npm run docs-check      # links, anchors and documentation JSON/YAML examples
```

`mise run check` runs typecheck, the full test suite, build and `docs-check`.
Test layers, fixture updates and opt-in live checks are described in
[docs/testing.md](docs/testing.md).

Add tests for behaviour changes and update the relevant docs or issues. Keep
issues and documentation free of credentials, machine-specific paths and
customer or repository names.

## Releases

Use Conventional Commit PR titles (`feat:`, `fix:`, `docs:`, `chore:`, ...):
[Release Please](https://github.com/googleapis/release-please) generates the
changelog, version bump and release PR from them. See
[docs/release.md](docs/release.md).

## Scope

Open an issue before a large feature. Small fixes and documentation changes can
go straight to a pull request. Security issues go through `SECURITY.md`, not the
public issue tracker.
