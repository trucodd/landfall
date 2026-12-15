# Forge Hello World

This project contains a Forge app written in Javascript that displays `Hello World!` in a Jira command palette. 

See [developer.atlassian.com/platform/forge/](https://developer.atlassian.com/platform/forge) for documentation and tutorials explaining Forge.

## Requirements

See [Set up Forge](https://developer.atlassian.com/platform/forge/set-up-forge/) for instructions to get set up.

## Quick start

- Modify your app frontend by editing the `src/frontend/index.jsx` file.

- Build and deploy your app by running:
```
forge deploy
```

- Install your app in an Atlassian site by running:
```
forge install
```

- Develop your app by running `forge tunnel` to proxy invocations locally:
```
forge tunnel
```

### Notes
- Use the `forge deploy` command when you want to persist code changes.
- Use the `forge install` command when you want to install the app on a new site.
- Once the app is installed on a site, the site picks up the new app changes you deploy without needing to rerun the install command.

## Phase 2 - Forge SQL audit ledger

Phase 2 adds the durable ledger that later phases write to:

- `manifest.yml` declares a `sql` module (`landfall-ledger-db`, `engine: mysql`)
  and an hourly `scheduledTrigger` that applies schema migrations. Adding SQL
  to an already-installed app is a **major version upgrade**: admins must
  consent when the new version is installed, and Forge applies pending DDL on
  the next hourly migration run.
- `sql/ledger.sql` is the readable DDL source of truth. The same statements are
  registered as ordered, idempotent `migrationRunner` operations in
  `src/resolvers/ledger-schema.js`. They create `lf_runs`, `lf_ledger_events`,
  `lf_compensations` and their indexes.
- `src/resolvers/ledger.js` is the write path: `startRun`,
  `appendLedgerEvent`, `updateRun` and `getLedger`. Every value is bound as a
  SQL parameter, and each logical operation's outcome is cached in Forge KVS
  under an HMAC-SHA256 idempotency key, so a retry replays instead of
  double-writing.

### Verify P2-1 and P2-2

1. `forge lint`, then `forge deploy --non-interactive -e development`.
2. Upgrade the installed app (`forge install --non-interactive --upgrade ...`)
   and accept the major-version/admin-consent prompt.
3. Wait for the hourly migration run (or check the Developer Console schema
   viewer). The three tables and two indexes should exist.
4. Open the Landfall Mission Control panel on a Jira issue and click
   **Run ledger self-test** twice. The Developer Console logs show
   `replayed: false` then `replayed: true`.
5. In the schema viewer, `lf_runs` has one `lfl-synthetic-1` row and
   `lf_ledger_events` has exactly three rows for it. The second click did not
   add rows - that is the idempotency proof.

Dependencies `@forge/sql` and `@forge/kvs` were installed with npm. No new
scopes were needed: `storage:app` was already present, and there are still no
remotes or egress rules (zero egress).

## Support

See [Get help](https://developer.atlassian.com/platform/forge/get-help/) for how to get help and provide feedback.
