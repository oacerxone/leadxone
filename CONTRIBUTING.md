# Contributing to Leadxone

Thank you for helping. For a larger change, please open an issue first, so that we can agree on the direction.

## Set up

```bash
npm run setup       # install and build
npm run dev         # server with reload, and the interface at http://127.0.0.1:5173
npm run typecheck
npm test
```

Development uses its own data folder, `~/.leadxone-dev`, so your real contacts are never touched.

## Where things are

| Folder | Contents |
|---|---|
| `src/server/services` | Business logic, the only code besides the engine that touches the database |
| `src/server/engine` | Workflow engine, scheduler and background work |
| `src/server/routes` | HTTP API with permissions and input checks |
| `src/server/providers` | Mail providers and Meta |
| `src/shared` | Definitions used by the server and the interface |
| `src/cli` | Command line and MCP server |
| `web` | Interface |
| `collector` | Public script that receives forms |
| `templates` | Industry templates |

## Rules that must hold

1. Every workspace query filters on `workspace_id`. Service functions take the workspace first.
2. Only `services/` and `engine/` touch the database. The command line and the MCP server use the HTTP API.
3. Everything that sends email calls `assertSendable()` immediately before the provider. There is no second way out.
4. Routes that approve, publish, spend, reveal or change security settings use the scope `human`. They are never opened to access keys.
5. Schema changes are new entries at the end of `migrations.ts`. A shipped entry is never edited.
6. Incoming email, form data and advertising text are untrusted. Clean them before display, and mark them as data before a model sees them.
7. Industry behaviour belongs in `templates/*.json`.
8. A figure needs a `basis`: `measured`, `estimated` or `unavailable`.
9. Tests use temporary folders, the practice account and local servers. They never call a live provider.

## Common changes

**A workflow step.** Add the definition to `src/shared/nodes.ts` and the executor to `src/server/engine/nodes.ts`. The form, the checks and the MCP documentation follow from the definition. A test fails if one exists without the other.

**A mail provider.** Implement `EmailAdapter` in `src/server/providers/email.ts` and register it in `adapterFor`.

## Pull requests

Keep each pull request to one topic, add a test for changed behaviour, and run `npm run typecheck` and `npm test` first. By contributing you agree that your work is published under the [MIT license](LICENSE).

On exFAT drives, macOS writes `._*` files next to every file. File patterns should ignore them.
