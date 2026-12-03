# Chappie

Use ChatGPT to work through [Oh My Pi (OMP)](https://github.com/can1357/oh-my-pi): edit local files, run commands, call agent extensions, exchange files and images, and move between sessions on one or more devices.

This is the maintained [hypn4/chappie](https://github.com/hypn4/chappie) fork of
[zetaloop/chappie](https://github.com/zetaloop/chappie), published as
`@hypn4/chappie`. It targets native OMP, MCP 2.0, and recoverable Chat-only operations.
The original MIT license and attribution are retained.

## Setup

The broker requires Bun 1.4.4 or newer. The repository, standalone broker,
build, tests, package installation, and CI all use Bun.

Use OMP 18.4.8 or later in the 18.x line, or 19.4.1 or later in the 19.x line.
Install the extension:

```sh
omp plugin install @hypn4/chappie
```

Omitting the version selects npm's `latest` tag. Install once with the command
above, then update an existing OMP installation in place with
`omp plugin upgrade @hypn4/chappie`; `omp plugin list` shows the resolved
version. Pin the same released version in the plugin and broker command for
reproducible installations. Uncommitted branch changes are not part of npm latest.

Remove the upstream package or stop loading the source extension before enabling
this package; both register the same `chappie/chatgpt` provider. Updating the
broker does not update the OMP plugin: keep both on the same version.

Run the broker through [otunnel](https://github.com/zetaloop/otunnel). Use
`otunnel profiles list` to find the active profile; it is typically
`~/.config/tunnel-client/chappie.yaml`.

Run the standalone broker with [Bun](https://bun.sh/docs/pm/bunx).
It works with unmodified OMP; it does not require `omp --chappie` or an OMP fork.

```yaml
mcp:
  commands:
    - channel: main
      command: bun x --package @hypn4/chappie@latest chappie-omp
```

`bunx` is Bun's alias for `bun x`; prefer `bun x` in shared configuration
so the same command works on macOS, Linux, and Windows. `--package` selects
the package that provides `chappie-omp`. The first run may download
dependencies; later runs use Bun's package cache. This command does not install
the OMP plugin for you.

Make sure `bun` is on otunnel's `PATH`. If necessary, use Bun's actual
absolute path rather than a `$HOME` or `%USERPROFILE%` placeholder. This
avoids relying on shell expansion or the plugin's internal install path.

Start the tunnel with the updated profile:

```sh
otunnel run --profile chappie
```

Add the tunnel as a developer-mode app in ChatGPT, then start the agent in a project:

```sh
omp --model chappie/chatgpt
```

Call `sessions` or `init` from ChatGPT to connect to the agent session. When using
a custom `CHAPPIE_HOME` or `CHAPPIE_STORE_ID`, launch otunnel and OMP with matching
values so the local broker and extension select the same Chappie store and socket.

## Modern-only contract

This branch is a breaking update from RC.9. The server only accepts MCP `2026-07-28`: it opens with `server/discover` and request-scoped metadata, and rejects legacy `initialize` with `-32022`. A tunnel/client that sends only the old handshake must be upgraded before deployment. Refresh the ChatGPT plugin tool/event catalog after deployment; an active old session is not hot-patched.

Native `read`, `bash`, `edit`, and `write` are no longer duplicated as MCP tools. Discover their active OMP definitions with `tools({ names: [...] })` and invoke them through `call` or `start_call`, both of which require a JSON `calls` array. Only the ChatGPT file boundary retains a direct `transfer` tool. Native argument names, hashline anchors, validation and execution belong to OMP. The standalone Pi host, input aliases and Base64 alternative are not supported. Preserve timestamped state and operation receipts; never discard receipts to force a retry.

OMP host packages remain optional peers because the standalone MCP broker runs in a different process and does not require an inference host installation. OMP profiles and its `PI_CONFIG_DIR` / `PI_CODING_AGENT_DIR` settings continue to govern native OMP data. Chappie's broker storage is selected independently through `CHAPPIE_HOME` and its store manifest.

## Chappie storage

Chappie stores its own data under `~/.chappie` by default. Set `CHAPPIE_HOME`
to an absolute directory or a path starting with `~/` to choose another home.
On first use, Chappie atomically creates `manifest.json` with a UUID v7 default
store. Later starts reuse that identity. `CHAPPIE_STORE_ID` can select another
UUID v7 already registered in the manifest; it does not create or register a store.
Invalid manifests and unregistered selections fail without changing the identity.

| Path under the Chappie home | Contents |
|---|---|
| `manifest.json` | Schema version, default store ID and registered store IDs |
| `stores/<storeId>/chappie.json` | Broker and extension configuration |
| `stores/<storeId>/chappie.state.json` | Conversation bindings, operation receipts and result references |
| `stores/<storeId>/chappie.results/` | Conversation-owned response snapshots and protection metadata |
| `stores/<storeId>/chappie.uncertain/` | Cold operation receipts and replay protection |
| `stores/<storeId>/chappie.sock` | Local Unix socket; Windows uses a named pipe derived from the store path |
| `project-catalog.json` | Stable project UUIDs and their cwd aliases |
| `projects/<projectId>/sessions/<sessionId>.json` | Portable public history snapshots |

The broker acquires an exclusive writer lock before loading its selected store
and keeps it until shutdown has flushed pending writes. A second broker cannot
open that store concurrently. Native OMP transcripts, artifacts and configuration
remain in OMP's own directories.

The runtime accepts only `schemaVersion: 1` state with result references. It
does not read an old Chappie store from `.omp`, fall back to OMP profile paths,
or convert inline result bodies at startup. An existing installation needs a
separate, one-time offline conversion of a verified backup before selecting the
new store. Preserve bindings, operation/execution identities, result bodies,
unread protection and replay receipts during that conversion. See the
[storage contract](docs/tools.md#storage-selection-and-upgrades).

### Common project history

The OMP extension also publishes bounded snapshots of the current branch's
visible messages, tool text and summaries. The project catalog associates a
stable UUID with explicit cwd aliases; `CHAPPIE_PROJECT_ID` lets the extension
reuse that project identity for another working-directory alias. Agent names
are recorded in `source.agent` as provenance and do not determine storage paths.

Default saved-history budgets are 16 MiB per session, 128 MiB per project and
512 MiB across the Chappie home. Quota pressure reclaims eligible finished
histories oldest first. Active/current history remains protected while its
owner is alive or cannot be confirmed dead. Coverage fields report omitted
entries and whether the newest entry is retained; native originals remain
available according to OMP's own retention. A history publication failure is
reported without stopping native work.

`CommonHistoryStore` can list projects and sessions and read these JSON snapshots
without importing OMP or starting the broker. This shared format does not add
execution adapters for other agents or automatic synchronization between devices.
See [common project history](docs/tools.md#common-project-history) for ownership,
coverage and reader APIs.

## Development

Install dependencies and run the repository checks:

```sh
bun install
bun run check
bun run build
```

For a local OMP checkout, point the otunnel profile at the built broker:

```yaml
mcp:
  commands:
    - channel: main
      command: bun /absolute/path/to/chappie/dist/src/cli.omp.js
```

Then load the source extension directly:

```sh
omp --no-extensions -e /absolute/path/to/chappie/src/index.omp.ts --model chappie/chatgpt
```

Restart otunnel after changing its broker command, then use `sessions` or
`init` from ChatGPT to verify that the OMP session is visible.
After changing tool schemas, refresh the plugin connection in ChatGPT and test
in a new conversation. Restarting the broker alone does not refresh cached tools.

The local broker and extension must select the same Chappie store. Its Unix
socket is `stores/<storeId>/chappie.sock` under `CHAPPIE_HOME`; Windows derives
the named-pipe identity from the resolved store path. OMP is the accepted native
IPC execution host.

`bun run check` runs formatting, type checks, and the Bun test suite.
`bun run test:omp` builds the package and checks a temporary native OMP session
without model inference. The development verification baseline is OMP 19.4.1;
CI selects it from the exact `package.json` pins and checks the installed packages
with `bun scripts/omp-version.mjs`. The Ubuntu runtime and clean package consumer
checks cover normal and forced operation recovery. CI does not cover Windows
or run a separate check at the minimum supported peer version.

GitHub Actions publishes releases to npm using OIDC and the committed
`publishConfig.tag`; routine releases do not require an npm login.
See [publishing](docs/publishing.md) for the release process.

For consistent reviews and work across Chat sessions, start with [AGENTS.md](AGENTS.md), the [quality standard](docs/quality.md), and the repository's `chappie-quality` Skill. [Architecture](docs/architecture.md) preserves design reasons; Beads stores the current task checkpoint. `bun run quality:evidence run -- bun run check` records local proof and `bun run quality:evidence inspect <report.json>` checks its freshness. Generated evidence stays in ignored `.quality/`, outside the published package.

## Usage

Chappie exposes a small session bridge rather than copying native tool schemas. `init` discovers the complete compact tool/Skill catalog; read relevant `skill://` workflows and request only the needed live definitions with `tools(names)`. Prefer task-specific OMP native/MCP capabilities. `call` runs a native batch, while `start_call` retains long-operation status and results. Oversized responses from any core tool are atomically saved and returned as `resultId`; `get_operation(resultId, offset)` reads lossless pages without repeating native execution. The final response budget counts UTF-8 bytes after formatting, not just individual descriptions.

Lossless paging preserves the response received by Chappie, not output already
trimmed by OMP's native artifact limits. See [result retention boundaries](docs/tools.md#bounded-result-continuation).

Chappie is Chat-only and does not advertise MCP Events or Tasks. Detached work is durable rather than proactive: `start_call` returns an operation ID, `get_operation` recovers its status/result, and later Chappie interactions also surface pending deliveries. ChatGPT cannot be woken by the broker after the current Chat turn ends.

Ordinary `call` returns fast results inline. When native waiting exceeds the 25-second application budget, it yields a recoverable `operationId` without cancelling the accepted batch. Read that operation with `get_operation`; use `cancel_operation` to stop it explicitly. Prefer `start_call` from the outset for known long work. Neither a progress notice nor a heartbeat guarantees that ChatGPT will keep a request or conversation open.

`chat` reports progress without ending the native turn by default; `mode: "message"` sends an intentional assistant turn. Batch/work feedback keeps the current Chat controller responsible for the remaining requested scope. `history` reads native progress, and `transfer` moves files between connected environments. See the [tool guide](docs/tools.md) for session selection, durable operation lifetime, recovery, and file transfer.

## Configuration

`chappie.json` lives in the selected Chappie store, normally
`~/.chappie/stores/<storeId>/chappie.json`. Read `manifest.json` for the default
store ID, or use the registered ID selected by `CHAPPIE_STORE_ID`.

Local-only use needs no network settings. For sessions on another device,
configure mutual TLS with a private CA and a separate certificate/key per
device. The server certificate must cover the broker's hostname. Certificate
paths are relative to that Chappie store directory; absolute paths are also accepted.

Broker:

```json
{
  "listen": true,
  "listenHost": "192.168.1.10",
  "tls": { "ca": "ca.pem", "cert": "broker.pem", "key": "broker-key.pem" }
}
```

Remote agent:

```json
{
  "connect": "broker.local",
  "tls": { "ca": "ca.pem", "cert": "client.pem", "key": "client-key.pem" }
}
```

Replace the address and hostname with the broker's actual values. TCP defaults
to port `24274` and a loopback listener unless `listenHost` is set. A numeric
`listen` or `connect` host with `:port` selects another port. Only the broker
runs otunnel. Authenticated devices share local-agent privileges; use a CA
trusted only for those devices. Never distribute the CA's private key.

Existing plaintext `listen`/`connect` configurations must add `tls` on both
sides. Plaintext fallback is deliberately not supported. Local Unix sockets
and Windows named pipes do not require certificates.

Set `ask` to `false` to disable webpage questions.

Local content-free diagnostic tracing is enabled by default. Set `diagnostics`
to `false` to disable it. Recording is bounded to two 1 MiB files and does not
contain native arguments or message bodies. See [diagnostic boundaries](docs/tools.md#bounded-local-diagnostics-and-long-sessions).

Set `cooldown` to the participation cooldown in seconds. The default is `10`;
`0` disables observer reuse for closely spaced initializations.

OMP users can set `localTools` to `true` to register the opt-in
`sessions`, `remote_tools`, `remote_call`, `remote_chat`, and
`history` collaboration tools. They are active only while the OMP session is
using a non-Chappie model; selecting the Chappie provider keeps ChatGPT-driven
execution isolated. The broker also requires `localTools=true` before it will
relay `remote_call` or `remote_chat`; remote deployments therefore enable
it on both the source OMP side and the broker side. `remote_call` and
`remote_chat` require a stable `operationId`; reuse it only when retrying
the same remote operation so the broker can prevent duplicate native execution.
The default is `false`.

Closely spaced initializations from the same ChatGPT conversation receive guidance to observe through `history` without repeating exports or the completion response. See [participation](docs/tools.md#participation).
