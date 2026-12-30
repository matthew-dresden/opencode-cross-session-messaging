# Changelog

## [1.7.0] - 2026-12-30

### Added

- the dispatch listener and the automerge plane's release emission (AzDO #3249) (#43)

### Maintenance

- correct the custody prose to the srs model of record - the repo-level pair feeds the dispatch mint (#44)
- pin every action to a commit SHA and align the verdict gate's required checks (AzDO #3114) (#39)
- port the never-skip gate redesign (pull_request-only, kit pin 9971afac) (#37)
- bind the kit pin - advance to fc6b650 and add the gate-pin binding test (zai #33 adjudication follow-up) (#34)
- the kit caller grants its nested jobs' contents:read request (AzDO #2961) (#32)
- v1.6.0 (#28)

## [1.6.0] - 2026-12-14

### Maintenance

- the release flow rides the shared kit's reusable workflow (AzDO #2962) (#31)
- the disarm mutation rides gh's typed field (-F), not the raw field (-f) (#30)
- the automerge arms only on a verdict marker attesting the current head (AzDO #3115) (#29)
- the caller rides pull_request - pull_request_target is platform-blocked (#27)

## [1.5.0] - 2026-12-13

### Maintenance

- add the release kit verdict gate caller (AzDO #2979) (#25)

## [1.4.0] - 2026-12-13

### Added

- a pre-push secret scan scoped to the pushed range (AzDO 2982) (#23)

## [1.3.1] - 2026-12-09

### Fixed

- scrub registered relay tokens from the plugin log, plugin-built errors, tool output and relay server output (#21)

## [1.3.0] - 2026-12-06

### Maintenance

- add actionlint and a gitleaks scan, CODEOWNERS and a verdict-gate PR template (#19)

## [1.2.1] - 2026-11-29

## [1.2.0] - 2026-11-29

### Added

- the stale-token recovery and the one-shot ?token= consumption (#16)

### Documentation

- the translation parity pass (four tools, connect_relay, the security model) (#15)

### Maintenance

- bump actions/setup-node from 4 to 7 (#10)
- bump actions/create-github-app-token from 2 to 3 (#12)

## [1.1.0] - 2026-11-28

### Maintenance

- add dependabot auto-merge workflow and version-update config (#9)

## [1.0.1] - 2026-11-25

### Fixed

- the v1.0.1 security remediation (shared-token auth, loopback-default bind, allowlist + https enforcement, preview privacy default-off, 0600 writes) (#7)

## [1.0.0] - 2026-10-16

### Breaking Changes

- port to the opencode v2 plugin API (dual-shape) (#3)

### Added

- port to the opencode v2 plugin API (dual-shape) (#3)

## [0.2.22] - 2026-10-16

### Maintenance

- fork bootstrap (license, provenance, pipeline) (#1)
