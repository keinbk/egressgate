# EgressGate

**EgressGate is infrastructure for a network of executors: people, agents and services.** It
routes work between them, connects and coordinates them, and an intelligent control loop decides
who gets what, and on which rights. A person is not an operator of the system but a participant:
they work with a companion, and together they build, use and maintain the network.

Inside are the two jobs you can see in the code and the tests. Addressable routing: every task
finds its skill, rules, knowledge and model through addresses (a DHCP-like address server for
memory), raw/mangle pre-processing, context snapshots — so a paid agent reads a topic, not the
whole memory. And a release gate: nothing leaves without a certificate saying what it is, who
checked it and until when. No certificate — code 4; an estimate also needs the estimator's
signature — code 10.

Canonical definition and the "word → mechanism → test" table: [docs/CONCEPT.md](docs/CONCEPT.md).
Документация: [keinbk.github.io/egressgate](https://keinbk.github.io/egressgate/).

[![test](https://github.com/keinbk/egressgate/actions/workflows/test.yml/badge.svg)](https://github.com/keinbk/egressgate/actions/workflows/test.yml)
[![version](https://img.shields.io/github/v/release/keinbk/egressgate?include_prereleases)](https://github.com/keinbk/egressgate/releases)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## What this is, in plain words

Think of a factory gate. To take a box out of the warehouse you need a **pass for that exact
box**: what it is, who checked it, and until when the pass is valid. The guard does not trust
your face or your word — he checks the pass and matches it to the box.

EgressGate is that gate, in a **network of executors**. An executor — agent, person or service —
writes estimates, letters, reports and hands them to people. We cannot review every line it
produces, but we can make sure that **nothing leaves without a pass**.

```
a normal agent        "I was careful, I think I checked"   → sends
an agent behind the gate  "here is a pass for a file with this hash" → and only then sends
```

## Two jobs inside: routing and release

```
routing   address server for rules, skills and knowledge (10.1 / 10.2 / 10.3, mask = importance)
          raw (prefilter) → mangle (labels) → route → port check → context snapshot
          ARP registry: MAC identity, content hash, scope migration history
          model choice by complexity (anycast): small task — small model
release   certificate-bound artefacts: hash, checks, signature, expiry, audit log
```

Routing happens in plain scripts, before any model is called. That is the point: the expensive
model gets a topic-sized context, not the whole registry. Details:
[docs/MEMORY-ROUTING.md](docs/MEMORY-ROUTING.md).

## Why it saves tokens

Numbers from a real deployment running this gate (218 rules; the repository ships no private
data — reproduce with `node tools/token_report.js "<task>"`):

```
whole rules registry   218 rules · 64 KB ≈ 16 000 tokens
one topic              network: 7 rules ≈ 500 tokens · meters: 9 ≈ 700 · estimates: 62 ≈ 4 800
triage                 prefilter + labels + route run as scripts — zero model tokens
model choice           simple task goes to an 8B model, complex to 30B
multicast              one analysis is delivered to several consumers by the bus
```

The context snapshot always records what was actually sent, so the saving is checkable.

## The problem it solves

An agent looks careful, but its mistakes are in details, not in reasoning:

```
checked one file      sent another (rebuilt after the check)
checked yesterday     sent today, when the numbers are stale
wrong recipient       the letter went to the client instead of the engineer
no evidence           "I checked it" — prove it
```

All four are about **egress**, not about the model. That is why the tool is about egress.

## What it looks like in practice

```
1. the agent produced an estimate   the file exists, nothing has left yet
2. it asks for a pass              certify: hashes the file, runs checks, signs
3. it tries to send                send: the gate compares hash and signature
4. the file was swapped            hash mismatch → refused, the result goes back to work
5. an estimate needs a signature   without sign:estimates it will not be released
```

A refusal always carries a reason, never a silent drop:

```
code 4   no pass — check it first
code 5   the pass expired or the file changed
code 6   the signature does not match — the pass is forged
code 7   the owner's approval is required
code 9   the control service is unreachable — work locally, release nothing
code 10  an estimate without the estimator's signature
code 11  the port and the route disagree — the wrong message in the wrong folder
```

## Principles

Five rules everything else rests on.

### 1. Routing: decide what the task is before doing it

Input is classified by consequences, not by topic:

```
tcp   important: estimates, money, deletion, configuration. No certificate, no release
udp   reasoning, drafts. No certificate needed
icmp  "ok", "got it" — a short reply without checks
```

A route answers "how to run this", not "which model": stream, skill, skill address, required
checks. Routes are data (`data/routes.json`), edited without touching code.

```
node tools/route.js "make an estimate from the act"
→ stream TCP · skill estimate-flow (10.2.0.1/16) · checks: check-estimate
→ order: do → certify → send

node tools/route.js check                       # over-broad patterns and route overlaps
node tools/route.js explain "check the mail"    # who competed and why this route won
```

A wrong route is a defect: fix the table, do not work around the rule. Specificity is the
length of the matched text, so a pattern like `.*` swallows every message and beats the exact
ones — `check` refuses such routes instead of letting them be discovered by consequences.

### 2. Rule validity: an expiry instead of "we remember"

Every rule has a lifetime. Renewal is a check, not a click:

```
/32                    permanent — never expires
P1 / P2 / P3           720 / 336 / 168 hours (urgent, money, ordinary)
idle 1000+ hours       72 hours and a line in the review list
```

The lease follows **importance, not popularity**. A rule that nobody used for a while is not
less important: an urgent rule may sit unused for months and still be the one that matters.
So silence never kills a rule — it gets a short lease and a review line, "is this rule needed
at all?", and the human answers. **Expiry deletes nothing.**

A rule counts as used when it enters a context snapshot (`context.js` updates `last_used`),
so "idle" means "nobody asked for it", not "nobody renewed it by hand".

Renewal verifies the rule text is not empty and the files it references exist. It does not
pass — the rule goes to a report instead of being renewed silently.

**Expiry deletes nothing.** A human decides.

### 3. Lease service: who watches the clocks

A separate process on the owner's machine. Not a brain, a registry desk:

```
GET  /api/health    alive, how many participants
GET  /api/nonce     a string to sign (2 minutes)
POST /api/lease     a 72 h lease by signature, rights from the role
GET  /api/rules     a signed rule bundle with an expiry
POST /api/presence  work time marks (start/stop, signed request)
POST /api/relay     a message to the owner (signed request)
```

How it works:

```
signature, not password   the worker signs a nonce with their own key
rights from the role      the role changed — rights change on renewal
everything expires        lease, rules and bundle all carry a deadline
revocation wins           a revoked identity cannot renew or rotate
no service — local only   keep working on your files, release nothing (code 9)
```

That is the "DHCP": id → role → key → lease → check → revocation.

### 4. Release: a certificate or a refusal

```
certify   hash, checks, signature, 24 h TTL
send      compare hash and signature, then release
```

Refusals always carry a reason: 4 no certificate · 5 expired or file changed · 6 signature
mismatch · 7 approval required · 9 local-only mode · 10 estimate without the estimator.

Approvals for dangerous actions are **exact** and **single-use**.

### 5. Evidence, not trust

```
certificate   signed by the system key, bound to the file hash
identity      signed by the system, carries rights and an expiry
estimate sig  signed by a participant with sign:estimates, over the hash
sealed box    encryption to the recipient plus the sender's signature
registry      append-only, verifies hash and certificate signature
logs          who released what, when — visible without trusting the agent
```

## What you get

```
evidence      every released file carries a signature, a hash and an expiry
tamper guard  checked one file, sent another — refused
roles/leases  rights come from a role for 72 hours and renew with a check
offline work  service down — keep working, release nothing
integrations  MCP server and LangChain / LlamaIndex adapters
```

## What this is not

```
prompt filtering    other tools do that
model calls         EgressGate decides what leaves, not what is asked
TLS out of the box  the service speaks HTTP; one command enables HTTPS for an office LAN
trust boundary      the gate runs next to the agent, with the same rights and the same
                    files: it catches mistakes, not deliberate tampering by code that
                    already runs on the machine. Against that, keys and data have to
                    belong to another user or another machine.
```

## Try it in a minute

```bash
git clone https://github.com/keinbk/egressgate && cd egressgate
node tools/walkthrough.js
```

The walkthrough runs the whole path on a real file: attachment → refusal without a pass →
certificate → release → swapped file → sealed envelope. Every step prints its exit code.

Your own documents, same walkthrough:

```bash
node tools/walkthrough.js --smeta "Estimate ....xlsx" --act "Defect act ....docx"
```

On a real estimate you see everything the gate exists for: nothing is released without a
certificate (code 4), an estimate is not released without the estimator's signature (code 10),
a file swapped after the check is caught (code 5), and the certificate carries the file name,
not the path on our machine. Everything happens in a temp directory: documents are copied,
nothing leaves the machine.

## Quick start

```bash
node tools/firewall.js classify "calculate the estimate and send it to the client"
# → TCP · consequences · money

node tools/firewall.js open "estimate for client X"
node tools/firewall.js ask f1 "labour rate for the lock?"
node tools/firewall.js send f1
# → REFUSED: no certificate (exit code 4)

node tools/firewall.js answer f1 "1200"
node tools/firewall.js certify f1 ./estimate.xlsx
node tools/firewall.js send f1
# → sent, certificate <id>, hash verified
```

Event bus:

```bash
node tools/bus.js subscribe document.parsed registry "node tools/bus_echo.js registry"
node tools/bus.js publish document.parsed --file payload.json
node tools/bus.js deliver
```

## Channels: a port decides the handler

Incoming work is typed by the channel it arrived through, not guessed from the text.

```bash
node tools/ports.js list
node tools/ports.js add telegram:voice --handler voice --route task --note "transcribe first"
node tools/ports.js dispatch mail:estimates --text "estimate for act 216-N"
```

Default channels: `mail:estimates`, `mail:acts`, `telegram:voice`, `file:drop`, `webhook:alarm`.
Dispatch runs in order: **raw prefilter → labels → flow class → handler**, and writes the
decision to `data/ports_log.jsonl`.

```
raw       type, size, newsletters, duplicate content hash — dropped before any work
labels    money / urgent / external / act / meters / network / print / warranty + object
flow      TCP / UDP / ICMP (see firewall.js)
handler   the tool that takes the item
```

Labels never block anything; they set priority and hint the route. A file that arrives twice
under different names is dropped by hash, not by name.

## Signatures: a certificate cannot be forged by hand

A certificate is a JSON file — anyone with disk access could write `verdict: "passed"`
and any hash. So certificates are signed with ed25519.

```bash
node tools/keys.js init        # once: creates data/keys (never committed)
node tools/firewall.js certify f1 ./estimate.xlsx
node tools/firewall.js send f1
```

```
certificate carries      signature + key_fingerprint
send verifies            signature against the public key
forged certificate       refused (code 6)
certificate without sig  refused when keys exist (code 6)
```

The private key stays on the machine. If a colleague needs to verify, they copy only the
public key — that is what makes sharing certificates possible without trusting the file.

## Sealed envelopes: a tunnel at the application layer

A certificate says "this file was checked". A seal says "only this person can read it".
Together they allow sending a document over any channel — mail, chat, a tunnel — without
trusting the channel.

```bash
node tools/seal.js seal out/estimate.xlsx --to p1a2b3 --from p4c5d6
node tools/seal.js info out/estimate.xlsx.sealed
node tools/seal.js open out/estimate.xlsx.sealed --as p1a2b3
```

```
encryption   x25519 + HKDF + AES-256-GCM, recipient's key from their identity
signature    sender signs header and ciphertext; a changed byte or swapped sender is refused
compression  payload is deflated when that makes it smaller (text 34 KB -> 1 KB envelope)
format       one JSON header line + raw ciphertext, no base64 overhead (20 MB -> 20 MB)
```

The person's encryption key file (`<id>.enc.key`) stays with them, like the signing key.

## Identities: who acts, with which rights, until when

Work is not always done by one person. Identities are leases: a signed record of who it is,
what role, what rights and until when.

```bash
node tools/identity.js issue "Анна" --role engineer --rights "acts:read,acts:parse" --days 30
node tools/identity.js challenge p1a2b3          # system gives a nonce
node tools/identity.js check p1a2b3 --proof ...  # person signs it with their private key
node tools/identity.js renew p1a2b3 --days 60
node tools/identity.js revoke p1a2b3
```

```
identity is signed by the system key     tampering with rights breaks the signature
possession proven by signing a nonce     no passwords involved
expiry / revocation checked             access closes immediately on revoke
dangerous actions need danger:approve   firewall.js acl ... --as p1a2b3 → code 9 if missing
```

The person's private key file stays with them and is never committed.

## Registry: only certified artifacts

`tools/registry.js` is the place where finished artifacts are recorded — and it refuses
anything without a valid certificate.

```bash
node tools/registry.js add out/estimate.xlsx --cert certs/f3.json --meta '{"kind":"estimate"}'
node tools/registry.js list --kind estimate
node tools/registry.js verify
```

```
no certificate            refused (code 4)
verdict not "passed"      refused (code 4)
certificate expired       refused (code 5)
file changed since cert   refused (code 5)
```

`verify` re-hashes every recorded file, so a file swapped after the fact shows up as broken.
The registry is append-only: records are never rewritten, only flagged.

## Exit codes

```
firewall.js  send      0 sent · 4 no certificate / failed · 5 expired or hash mismatch
             acl       0 allowed · 7 need approval
exec.js                0 done · 7 need approval · 8 never (hard deny list)
bus.js       send      2 unknown recipient
             broadcast 6 rate limit · 7 need approval
anycast.js             0 model chosen · 3 queue (device unavailable or too hot)
```

## Evidence: snapshot, signature, journal

A certificate says "this file was checked". But the work was done against rules and knowledge —
those must be showable too.

```
snapshot   data/context/ctx-*.json: route, rules with levels and hashes,
           knowledge with versions, hash of the whole context
signature  signed with the system key: any edit shows
journal    data/context/journal.jsonl: append-only chain, each entry
           references the previous entry's hash
```

```bash
node tools/snapshot_log.js verify
→ snapshots in journal: 14
→ chain is intact, no substitutions or gaps
```

The journal catches what a per-file signature cannot:

```
snapshot replaced    context hash does not match the journal entry
snapshot deleted     entry exists, file does not
journal edited       line hash does not match or prev breaks
```

**What the chain cannot catch.** Whoever edits the journal can recompute every hash from the
start — the chain stays perfectly consistent. So the head of the journal gets published:

```bash
node tools/snapshot_log.js anchor     # write the head fingerprint into ANCHORS.md
node tools/snapshot_log.js anchors    # compare the journal with what was published
→ anchors: 1
→ journal matches the published anchors
```

`ANCHORS.md` is an append-only file in the repository: each row says "at entry N the head was
this hash". Publication to git is the external point of trust: no extra server, and the date is
witnessed by a repository we do not control. After that, recomputing the whole history is
visible immediately — the anchor no longer matches.

## All tools

| инструмент | что делает |
|---|---|
| `tools/addresses.js` | addresses for rules, skills and documents (10.1/10.2/10.3) |
| `tools/anycast.js` | pick a model by device state: hot — wait, warm — smaller; ssh by known key only, `trust` to pin it |
| `tools/audit_danger.js` | static audit: where code deletes or runs without a guard |
| `tools/bump.js` | version, CHANGELOG, commit and tag in one step |
| `tools/bus.js` | event bus: unicast, multicast, broadcast, dedup |
| `tools/bus_echo.js` | example subscriber |
| `tools/control.js` | lease service client: status, mode, lease, rules, presence |
| `tools/control_server.js` | lease service: health, nonce, lease, rules, presence, relay |
| `tools/demo.js` | short demo of the whole path |
| `tools/exec.js` | the only path for dangerous commands, with a deny list |
| `tools/firewall.js` | TCP/UDP/ICMP classification, certificates, the gate |
| `tools/identity.js` | identities: keys, lease, renewal, rotation, revocation |
| `tools/keys.js` | system key: create, show fingerprint |
| `tools/labels.js` | labels: money, urgent, external, act, meters… |
| `tools/leak_check.js` | check that no internal data leaked into the project |
| `tools/mcp.js` | MCP server: certify, gate, seal, identity for any agent |
| `tools/memory.js` | index over docs and code, word search |
| `tools/ports.js` | channels: mail, telegram, file, webhook and their handlers |
| `tools/prefilter.js` | raw input checks: type, size, spam, duplicate hash |
| `tools/qos.js` | task queue: overdue → priority → due |
| `tools/rate.js` | window rate limits |
| `tools/registry.js` | artifact registry, append-only, verifies signatures |
| `tools/roles.js` | roles: rights live in the role, not in the person |
| `tools/route.js` | task route: stream, skill, address, checks; `check` and `explain` for hygiene |
| `tools/rule_leases.js` | rule leases: 72 hours, renew after checks |
| `tools/rules_audit.js` | rule registry audit: tags, short texts, duplicates, broken refs |
| `tools/seal.js` | sealed envelope: encrypt to recipient, sign as sender |
| `tools/setup_employee.js` | worker onboarding: keys, code, lease, MCP snippet |
| `tools/sign.js` | estimate signature by a participant with sign:estimates |
| `tools/start_agent.js` | launch the agent and mark work time automatically |
| `tools/tls.js` | self-signed certificate for the HTTPS service |
| `tools/walkthrough.js` | end-to-end path on a real file with exit codes |

## Guarantees enforced by code

The promises in this file are covered by tests, not by care.

```
policy       custom rules extend the built-in ones: adding your own rule cannot
             drop the built-in secret-export ban
approval     approval is a stop: open exits 7, the flow waits, certify and send
             refuse until approve-flow --as <id> --proof <base64> --comment … is given (signed by the owner key)
certificate no certificate exists without a valid signature; a failed signing
             means no certificate, an empty signature fails send (code 6)
snapshot     the context snapshot is part of the signed certificate and its own
             signature is verified; an edited snapshot gets no certificate
journal      a failed signing or journal append aborts assembly (code 3)
```

`tests/guarantees.js` — 20 checks, one per promise.

## Tests

```bash
npm test     # 789 checks in 59 suites (as of 14.12.2026)
```

Covers classification, routing, certificate lifecycle (issue / tamper / expire),
approvals, deletion guard, audit log, bus delivery, rate limiting, node leases,
receipts, passports, provenance, the office smeta chain, the adapters and the SDK.

`security`, `approvals` and `fuzz` are negative suites: they must break attempts to
bypass the gate. `tests/audit_holes.js` is the audit reproduction set — red on purpose
until the last hole (#139) is fixed, and not part of `npm test` yet.

## Design notes

- **The metaphor is a firewall, the goal is not refusal.** A rejected result is returned
  to work with a reason, never silently dropped.
- **Certificates are about evidence, not trust.** Hash + TTL + check list, so "verified"
  means "this exact file, recently".
- **Approvals are one-shot and short-lived** (15 min), so a single "yes" cannot open a
  permanent door.
- **Local-first**: works with local models and a single machine; no cloud required.

## Status

Early but tested: 31 checks in the reference implementation, plus failure scenarios
(device down, model down, tampered file, expired certificate, failed subscriber).
Not a framework; a small set of tools you can read in an afternoon.

## License

MIT

## MCP server: call it from any agent

Instead of wiring the CLI by hand, connect the MCP server and the agent gets four tools:
`certify`, `gate`, `seal`, `identity`.

```json
{
  "mcpServers": {
    "egressgate": { "command": "node", "args": ["/path/to/egressgate/tools/mcp.js"] }
  }
}
```

```
certify  file, task?      → signed certificate: hash, checks, TTL
gate     id               → release, or refuse with a reason (no certificate / expired /
                            file changed / signature mismatch)
seal     file, to, from?  → encrypted envelope only the recipient can open
identity id               → rights, expiry, revocation state
```

## Walkthrough: one document, end to end

```bash
node tools/walkthrough.js
```

A real path, not a synthetic demo: attachment arrives → raw check → work → attempt to send
without a certificate (refused) → certify → send → file swapped afterwards (refused) →
sealed envelope to the client. Every step prints its exit code.

## Framework adapters

No framework required, but if the agent already runs on one, there are thin adapters
(dependency-free, they call the CLI):

```js
// LangChain / LangGraph
const eg = require('./integrations/langchain/egressgate');
const tools = eg.asTools().map((spec) => new Tool(spec));
const handler = new eg.Callback({ task: 'client estimate' });
```

```python
# LlamaIndex
from integrations.llamaindex.egressgate import as_llamaindex_tools, certify_file_and_gate
tools = [FunctionTool.from_defaults(**spec) for spec in as_llamaindex_tools()]
ok, detail = certify_file_and_gate("out/estimate.xlsx", task="client estimate")
```

A refusal is a normal result, not an exception: the agent gets the reason and passes it on.
Details: [integrations/README.md](integrations/README.md).

### One script for the worker

Two runs and a double-clickable launcher (`setup_employee.cmd`) cover the whole onboarding:

```bash
node tools/setup_employee.js                       # creates keys, prints the code to send
node tools/setup_employee.js <id> --url http://192.168.1.10:8099   # binds keys, fetches lease
node tools/setup_employee.js --check               # what is my id, mode, lease
```

```
step 1   keys stay local, prints one code (public keys only)
step 2   adopts the id, writes the service URL, shows the identity, fetches a signed lease,
         and prints the MCP snippet to paste into the agent config
check    id, service, identity, mode, remaining lease hours
```

### Onboarding without sending a private key

The private key should never travel. Three commands, two machines:

```bash
# on the worker's machine — creates keys locally, prints one code
node tools/identity.js keygen

# on the owner's machine — registers the code, prints an id
node tools/identity.js register "<code>" --name "Анна" --role engineer --days 3

# back on the worker's machine — bind the local keys to that id
node tools/identity.js adopt <id>
node tools/control.js url http://192.168.1.10:8099
node tools/control.js lease <id>
```

```
keygen    private keys stay on the worker's machine, only public keys leave
register  the owner never sees a private key; the id is public
adopt     binds the local pending keys to the issued id
lease     the worker signs a nonce and receives a signed lease
```

## Control plane: leases over the network

On one machine leases are files. For a team they come from a small service — one process,
four endpoints, no dependencies:

```bash
node tools/control_server.js --port 8099     # on the owner's machine
echo '{"url":"http://owner-host:8099"}' > data/control.json
node tools/control.js status                 # online | local-only | standalone
node tools/control.js lease <id>             # signed lease, rights from the role
node tools/control.js rules                  # signed rule bundle with TTL
```

```
GET  /api/health   liveness and counts (not rate-limited: NAT offices stay online)
POST /api/lease    {id, proof over nonce} → signed lease, 72 h, rights from the role
GET  /api/rules    signed rule bundle, 72 h TTL (signed request; replay rejected)
POST /api/presence {id, event, at, proof over `presence:<id>:<event>:<at>`}
POST /api/relay    {id, text, at, proof over `relay:<id>:<text>:<at>`}
```

The worker's private key never leaves its machine: it signs a nonce, the service verifies
against the public key from the identity. `at` must be within 5 minutes; the same signed
request cannot be replayed.

### Same network (LAN)

No tunnel needed: the service listens on the LAN interface and the worker points at it.

```bash
# on the owner's machine
node tools/control_server.js --host 0.0.0.0 --port 8099
# prints: в локальной сети: http://192.168.1.10:8099

# on the worker's machine
node tools/control.js url http://192.168.1.10:8099
node tools/control.js lease <id>
```

Checklist for a LAN setup:

```
1. fixed address      reserve the owner's IP in the router; a moving address breaks the client
2. inbound rule       Windows Firewall must allow TCP 8099 on the private network
3. service at boot    scheduled task, not a manual console
4. client config      data/control.json with the URL (control.js url writes it)
5. health cadence     run control.js mode every couple of minutes; stale check = local-only
```

What the channel protects and what it does not:

```
signed        lease and rule bundle carry a system signature — a forged one is refused
proof         the worker signs a nonce; no password travels
not encrypted plain HTTP: content is visible on the LAN, integrity is not
```

For plain HTTP on a home LAN that is acceptable; for a shared office network put HTTPS in
front (self-signed certificate is enough for integrity of the transport) or restrict the
port by source address.

### TLS for the control plane

On a home LAN plain HTTP is fine; for an office network enable HTTPS with one command:

```bash
node tools/tls.js gen --host 192.168.1.10
node tools/control_server.js --host 0.0.0.0 --port 8099 --https
```

The client trusts exactly that certificate (`data/tls.crt`) instead of disabling verification.

### Local-only mode (deliberate default)

If the service is configured but unreachable, the worker keeps working **on its own files**
but cannot release anything outward: `send` refuses with code 9 and says why.

```
online        lease, rules and release all work
local-only    work locally, nothing leaves — fail closed for egress, fail open for work
standalone    no service configured: single-machine mode, nothing changes
```

That trade-off is intentional: refusing to release is cheaper than releasing unchecked.

## Roles and leases: rights live in the role, not in the person

A participant gets a **role**; the role holds the rights. Change the role once and every
member sees it. A participant is a **lease**: it expires and must be renewed — and renewal
re-reads the role.

```bash
node tools/roles.js add engineer --rights "acts:read,files,sandbox" --note "reads acts, sends files"
node tools/identity.js issue "Анна" --role engineer --days 3
node tools/identity.js show <id>          # role, effective rights, lease age
node tools/identity.js renew <id> --days 3
node tools/identity.js rotate <id>        # new key pair, old one stops working
node tools/roles.js set engineer --rights "acts:read,files,sandbox,acts:parse"
```

```
rights from role     changed role → new rights at the next renewal, visible immediately in show
renewal checks       role must still exist and carry rights, otherwise renewal is refused
key rotation         new ed25519 + x25519 pair; the old private key stops signing
revocation           beats rotation: a revoked lease cannot be rotated
```

Why a role and not per-person rights: at five people, rights live in one place. A person
leaves — the role stays.

## Automatic work time

Work time should not depend on remembering a command. Start the agent through the launcher:

```bash
node tools/start_agent.js -- dsh
node tools/start_agent.js -- node my-agent.js
```

It marks `start`, runs the command, marks `stop` on exit (also on Ctrl+C), and passes the
command's exit code through. In standalone mode or when the service is down it simply runs
the agent — tracking never blocks work.

## Estimate signatures and work time

A certificate says the file was checked; a signature says **who** checked it, and only a
participant with `sign:estimates` can sign an estimate.

```bash
node tools/sign.js sign out/estimate.xlsx --as p1a2b3   # needs sign:estimates
node tools/sign.js verify out/estimate.xlsx
node tools/firewall.js send <flow>                      # estimate without signature → code 10
```

```
signature covers   file hash, author, role, time
tampering          file changed → signature no longer valid, gate refuses
gate rule          a flow whose task looks like an estimate requires a valid signature
```

Work time is tracked by the agent itself:

```bash
node tools/control.js presence start
node tools/control.js presence stop
```

The service appends to `data/presence.jsonl`; only participants with `track:time` may
report. Hours are the sum of start/stop pairs.

## Approvals: exact, single-use, time-boxed

A dangerous action needs the owner's answer:

```bash
node tools/firewall.js acl "rm -rf out/tmp"          # code 7: ask the owner
node tools/identity.js challenge <owner-id>          # sign the string approve:<cmd>:<ts>
node tools/firewall.js approve "rm -rf out/tmp" --as <owner-id> --proof <base64> --ts <ms or ISO> --comment "clean build dir"
node tools/firewall.js acl "rm -rf out/tmp"          # code 0: allowed, once, 15 min
```

The approval signs the command and its time (ts); the `approvals.json` file is also
sealed by the system key, so editing `used`/`ts` does not work. Under the 14.12.2026
concept the owner's key sits with the agent, so this is a barrier against mistakes,
not against deliberate substitution by the agent itself (see `SECURITY.md`).

```
exact match    an approval never extends to a wider command
single use     used once, marked "used", the next identical call needs a new answer
wildcard       only when the approved command explicitly ends with *
expiry         15 minutes, after that the answer is stale
```

## Stability

Data formats are frozen as **v1**: see [docs/FORMATS.md](docs/FORMATS.md). Fields may be
added; removing a field or changing its type and meaning is breaking and requires v2.
`tests/formats.js` fails when a format drifts.

Before 1.0 the command-line interface may still change.

## Anycast: choosing the executor and delivering the work

Anycast is not only "which model"; it delivers the task or queues it honestly.

```
node tools/anycast.js "разбери акт 216-Н"        which model and why (dry choice)
node tools/anycast.js dispatch "разбери акт"      deliver: remote device → local model → queue
node tools/anycast.js drain                       retry queued jobs (three attempts, then review)
node tools/anycast.js status                      what is waiting, delivered, failed
```

When every executor is busy or hot, the job goes to `data/anycast_queue.jsonl` and an
`anycast.задача` event is published on the bus, so another agent can pick it up. Queued
work is never silently dropped: after three failed attempts it is marked for review.

## Documentation

Start at [docs/README.md](docs/README.md): a one-table index with "which question does
this document answer". The short version:

```
docs/architecture.md   what the parts are and why the gate looks like this
docs/CHANNELS.md       what leaves the machine, through which channel, with what proof
docs/ROUTING.md        which destination wins; task classes, routing, collisions
docs/FORMATS.md        what is written into journals and certificates (v1, frozen)
docs/OPERATIONS.md     run it day to day: service, keys, rotation, logs
docs/DEMO.md           five-minute demo: watch the gate refuse, then allow
```

Also in the repository root: [README.ru.md](README.ru.md) (по-русски),
[RELEASING.md](RELEASING.md) (how a release is cut) and [SECURITY.md](SECURITY.md)
(what to do about a vulnerability).

## Operations

Keys, backups, rotation, hiring and firing a participant, incident response:
[docs/OPERATIONS.md](docs/OPERATIONS.md).

