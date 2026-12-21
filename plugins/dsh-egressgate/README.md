# @keinbk/dsh-egressgate

DeepSeek Harness bundle that connects the local [EgressGate](../../README.md) MCP server
(`tools/mcp.js`) and exposes its release-gate tools to the agent.

## Requirements

- DeepSeek Harness with the shipped `@deepseek-ai/dsh-mcp-client` package.
- A local EgressGate checkout that contains `tools/mcp.js` (Node.js >= 18 is enough for
  EgressGate; DSH supplies its own Node runtime).

The plugin looks for the checkout in this order:

1. `EGRESSGATE_DIR` environment variable;
2. `egressgate` folder in the DSH working directory;
3. the DSH working directory itself;
4. `egressgate` folder in the user home directory.

If none contains `tools/mcp.js`, the MCP row fails with a clear error. Start DSH with
`EGRESSGATE_DIR` set to the checkout, or keep the checkout in one of the folders above.

## Install

From npm:

```
dsh plugin --profile web add @keinbk/dsh-egressgate
```

From a local checkout of this repository:

```
dsh plugin --profile web add C:\path\to\egressgate\plugins\dsh-egressgate
```

Start a new session (or restart DSH) so the tools become available.

## Tools

| Tool | Arguments | What it does |
|---|---|---|
| `mcp__egressgate__certify` | `file`, optional `task` | Checks the file and issues a signed certificate with a TTL. |
| `mcp__egressgate__gate` | `id` | Releases the artifact if the certificate is valid; refuses with a code and reason otherwise. |
| `mcp__egressgate__sign` | `file`, `as` | Signs the file with an identity holding `sign:estimates` (needed for client estimates, otherwise `gate` returns code 10). |
| `mcp__egressgate__seal` | `file`, `to`, optional `from` | Creates an encrypted envelope only the recipient can open. |
| `mcp__egressgate__identity` | `id` | Shows rights, expiry and revocation state of an identity. |
| `mcp__egressgate__remember` | `title`, `source`, optional `text`, `tags`, `by`, `valid_until` | Saves marked important into memory: duplicate/conflict checks, address, tags/route, ARP; returns a receipt. |

Typical estimate flow: `certify` → `sign` → `gate` (if `gate` first returns code 10, run
`sign` and call `gate` again).

## Data and side effects

Each tool call runs the local EgressGate CLI from the found checkout. Certificates,
signatures and identity data are written into that checkout's `data/` and `certs/`
folders by default; `EGRESSGATE_DATA` and `EGRESSGATE_CERTS` override the locations.
Nothing is sent over the network by the plugin; only EgressGate's own commands may submit
a signature to a configured control service. Turning the plugin off removes the tools and
does not change EgressGate files or data.

## License

MIT — see [LICENSE](../../LICENSE).
