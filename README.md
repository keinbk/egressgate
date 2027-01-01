# EgressGate

**EgressGate is a control room and a release checkpoint for a network of executors: people, agents and services.**

Picture a small office rather than one clever agent. An estimator knows how to price a job.
A buyer knows where to get quotes. A Python service can recalculate a price list in a blink.
A human decides whether a document is ready to leave. EgressGate helps them find each other,
gives each task the rules it actually needs, and keeps evidence of why something was allowed
to go out.

There are two big halves. The first is **memory with a map**: rules, skills and knowledge have
addresses, so an agent reads a topic, not the entire registry. The second is the **release
gate**: only a checked artefact leaves, with a certificate, a hash and a named recipient.
No certificate — code 4; no estimator's signature on an estimate — code 10. Every decision
leaves a trace.

Canonical definition and the "word → mechanism → test" table: [docs/CONCEPT.md](docs/CONCEPT.md).
Documentation: [keinbk.github.io/egressgate](https://keinbk.github.io/egressgate/).

[![test](https://github.com/keinbk/egressgate/actions/workflows/test.yml/badge.svg)](https://github.com/keinbk/egressgate/actions/workflows/test.yml)
[![version](https://img.shields.io/github/v/release/keinbk/egressgate?include_prereleases)](https://github.com/keinbk/egressgate/releases)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## What's new in 0.85

In plain words:

- **addresses are no longer recycled** — a retired object keeps its number;
- **a broken registry stops work** instead of silently becoming an empty one;
- **a `/32` rule can't disappear because of a topic mismatch** — it always reaches the context;
- **the recipient is fixed before checks** in both CLI and MCP;
- **`send` hands the adapter a verified copy**, not just a "sent" tick;
- **recall is measured**: you can see which relevant rules failed to appear;
- mail and price checks are scripts, not a promise;
- a participant passport covers **agent / service / human**;
- a mixed scenario runs two agents, a Python service, a companion and a human.

## Boss ↔ Companion: one conversation

EgressGate can be read as a set of commands. In daily work it is a dialogue between two roles.

**Boss** says what matters and makes the call.
**Companion** remembers, picks the route, assembles the context, checks, and will not release
without evidence.

```
Boss:      Remember: for client "A" an estimate goes out only after a signed act; margin 1.4.
Companion: Remembered. Address 10.3.0.1/16, tags estimates → estimate, kp, montage;
           MAC 02:01:03:00:01. Verified until 2027-12-21.
Boss:      Prepare the estimate from the act and send it.
Companion: Route estimate → smeta-po-aktu. Your rule and checks smeta_check,
           smeta_act_check are in the context; snapshot ctx-….
           Not yet: without a certificate the gate returns code 4. Checking…
           Checks passed, certificate issued. Without the estimator's signature — code 10.
           Signed. Released.
Boss:      Why are you sure it could be sent?
Companion: Snapshot ctx-…, certificate f1, hash …, estimator's signature p….
```

The Boss does not type an EgressGate command. He speaks in goals; the Companion holds the
address, the route, the context and the gate. If the Boss marks something important,
`remember` stores it with an address, tags, route and receipt; a hunch of the Companion's own
goes to `memory_candidate` and waits for approval.

Run the whole scene: `node tools/companion.js`. Roles, boundaries and evidence:
[docs/COMPANION.md](docs/COMPANION.md).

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

## MCP server: call it from any agent

Instead of wiring the CLI by hand, connect the MCP server and the agent gets six tools:
`certify`, `gate`, `sign`, `seal`, `identity`, `remember`.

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
sign     file, as         → signature by an identity holding sign:estimates
seal     file, to, from?  → encrypted envelope only the recipient can open
identity id               → rights, expiry, revocation state
remember title, source, … → marked important into memory: duplicate/conflict checks,
                            address, tags/route, ARP; returns a receipt
```

## DeepSeek Harness plugin

The repository ships a bundle plugin at [`plugins/dsh-egressgate`](plugins/dsh-egressgate/README.md).
It connects `tools/mcp.js` to DeepSeek Harness over stdio and gives the agent the same six
tools — `certify`, `gate`, `sign`, `seal`, `identity`, `remember` (named `mcp__egressgate__*` in MCP). The
plugin looks for a local EgressGate checkout in `EGRESSGATE_DIR`, an `egressgate` folder of
the DSH working directory, or the home directory; certificates and data are written where
EgressGate keeps them.

```bash
dsh plugin --profile web add @keinbk/dsh-egressgate                     # from npm
dsh plugin --profile web add <path>/egressgate/plugins/dsh-egressgate   # from a checkout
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

## Memory routing: first understand the task

EgressGate does not start with a ban. It starts with the question: what is this task, what
does it need, and what is already in memory? Memory — rules, skills, knowledge, documents —
grows faster than it is read. A paid agent should not reread the whole registry to understand
what is being asked: the whole registry of 218 rules is about 16 000 tokens, the topic
"network" is about 500, and "meters" about 700.

Addressable routing solves this the way a network does: a memory object has an address, a
task has a route, and a rule has a lease term. Input goes through `raw → labels → route →
port` in cheap scripts, and only then is a model called. The model gets a topic and a
snapshot of what the answer was prepared on, not the whole memory. The second part of this
document is the release gate: it answers a different question — what may leave at all, and
with which evidence.

Details, commands and formats: [docs/MEMORY-ROUTING.md](docs/MEMORY-ROUTING.md) and
[docs/ROUTING.md](docs/ROUTING.md).

![Memory routing](docs/assets/memory-routing.svg)

### Addresses: DHCP for memory

Rules, skills and documents have an address, like a node in a network. An address is issued
once and never reused; checks, certificates and reports refer to the address, not to "that
rule about estimates".

```
10.1.<group>.<number>/<mask>   rules
10.2.0.<number>/16             skills
10.3.0.<number>/8              documents, knowledge bases

the mask is importance, not network size:
  /32  permanent, never to be violated
  /24  important, checked often
  /16  ordinary
  /8   reference, may go stale
```

Next to it is the ARP registry: the address answers "where is the object", ARP answers "is
it the same object and has it changed". MAC `02:01:<type>:<number>` is identity (01 rule,
02 skill, 03 knowledge, 04 route), the content hash is the fingerprint, and the scope is
versioned specificity: widening the scope keeps the MAC and records a migration.

```
node tools/addresses.js assign --group rules --id R-131 --mask 16 --tag estimates
node tools/addresses.js map          # ADDRESS_MAP.md — a table of contents for memory
node tools/arp.js sync               # update the registry, issue MACs to new objects
node tools/arp.js check              # duplicate MACs, drift, missing objects
```

### Input cheaper than the model: raw → labels → route → port

Input passes four cheap steps. Each sees only what the previous one let through, and none
calls a model:

```
raw (prefilter)   pass or drop: extension allowlist, size, mailing signs, hash duplicate —
                  0 tokens
labels (mangle)   money, urgent, external, act, meters, network, printing…
                  a hint for priority, not a permission
route (router)    pattern → stream TCP/UDP/ICMP, skill, address, required checks
port (ports)      a channel records the skill expected there; a mismatch is a refusal, code 11
```

Input is classified by consequences, not by topic:

```
tcp   important: estimates, money, deletion, configuration. No certificate, no release
udp   reasoning, drafts. No certificate needed
icmp  "ok", "got it" — a short reply without checks
```

If every reply demanded a certificate, the check would turn into a formality and stop being
noticed. So TCP is only where the consequences are serious.

### A route is a table, not a guess

A route answers "how to run this", not "which model": stream, skill, skill address, required
checks. Routes are data (`data/routes.json`), edited without touching code. The longest match
wins: "home router" is more specific than the broad "router"; on a tie the route id decides,
so the answer does not depend on table order.

```
node tools/route.js "make an estimate from the act"
→ stream TCP · skill estimate-flow (10.2.0.1/16) · checks: check-estimate
→ order: do → certify → send

node tools/router.js explain "check the mail"   # who competed and why this route won
node tools/router.js check                      # over-broad patterns and route overlaps
node tools/route_gaps.js report --days 7        # open gaps older than a week — red
```

A broad pattern like `.*` matches everything, swallows the message and beats exact routes;
`check` rejects such a route instead of leaving it to be discovered by consequences. If no
pattern fits, that is a **gap**: a topic without a skill and required checks. The code that
looked for the route writes it down, not a person from memory; it lands in
`data/route_gaps.jsonl`. After a week an open gap is a red test: close it with a route or say
plainly that the topic is out of scope. **A wrong route is a defect:** fix the table, do not
work around the rule.

### Context: a snapshot, not the whole memory

```
node tools/context.js assemble "make an estimate from the act"
```

What goes into the context:

```
1. route: stream, skill, address, checks
2. rules on the topic — cancelled and expired leases are dropped
3. knowledge: trust=verified only, not expired, source file hash matched
4. conflicts by importance: /32 beats /24, /16, /8; the loser goes to audit
5. an immutable snapshot: what went in and with which hashes; signed and journaled
```

Doubtful material does not reach the model. A rule without a lease is quarantined. Knowledge
without `trust=verified`, a source hash or with a changed file does not enter the context.
Generated documents (`generated: true`) are not hash-checked — a tool builds them. A human
updates a hash, not a script: until then the knowledge is not used.

The snapshot is linked to a certificate (`firewall.js certify --context <id>`): you can see on
which rules and document versions the work was prepared. `exact: true` means the snapshot was
chosen by a flag; `exact: false` means the latest one was taken, and that is shown, not hidden.

### Expiry and leases: memory does not rot

Every rule has a lifetime. Renewal is a check, not a click:

```
/32                                permanent — never expires
P1 / P2 / P3                       720 / 336 / 168 hours (urgent, money, ordinary)
idle 1000+ hours                   72 hours and a line in the review list
```

The lease follows **importance, not popularity**. A rule that nobody used for a while is not
less important: an urgent rule may sit unused for months and still be the one that matters.
So silence never kills a rule — it gets a short lease and a line, "is this rule needed at
all?", and the human answers. **Expiry deletes nothing.**

A rule counts as used when it enters a context snapshot (`context.js` updates `last_used`),
so "idle" means "nobody asked for it", not "nobody renewed it by hand". Renewal verifies the
rule text is not empty and the files it references exist; otherwise the rule goes to a report
instead of being renewed silently.

A separate process on the owner's machine watches the clocks. Not a brain, a registry desk:

```
GET  /api/health    alive, how many participants
GET  /api/nonce     a string to sign (2 minutes)
POST /api/lease     a 72 h lease by signature, rights from the role
GET  /api/rules     a signed rule bundle with an expiry
POST /api/presence  work time marks (start/stop, signed request)
POST /api/relay     a message to the owner (signed request)
```

```
signature, not password   the worker signs a nonce with their own key
rights from the role      the role changed — rights change on renewal
everything expires        lease, rules and bundle all carry a deadline
revocation wins           a revoked identity cannot renew or rotate
no service — local only   keep working on your files, release nothing (code 9)
```

That is the "DHCP": address (id) → role (rights) → key (signature) → lease (term) → check
(renewal) → revocation.

### Model by complexity and one analysis for many

A paid agent pays for context, so model choice is routing too. Anycast
(`tools/anycast.js`) sends a simple task to a small model and a complex one to a large model,
and looks at hardware state: hot — pause, warm — smaller. The bus (`tools/bus.js`) delivers
one analysis to several consumers at once — registry, estimate, control — without repeated
model calls. Multicast is deduplicated, a personal message goes to one recipient, and a
broadcast does not leave without approval.

### Notes from the agent who uses it

These are the notes of an agent that works with such memory every day. They do not replace
the specification; they are about how memory routing feels in practice.

- I start a task with `route_hint`: one line gives the stream, skill, address, required checks
  and model. That is cheaper than rereading memory and more honest than guessing a skill by
  its name.
- A route is not a permission. It can be wrong, so a dangerous action still goes through
  `policy.js`, and release goes through the gate. **If a skill does not fit the task, I say so
  plainly instead of bending the task to the skill.**
- I do not hide gaps: a topic without a route lands in the journal. Once a week I check
  coverage and either close the gap with a route or say plainly that the topic is out of
  scope. That is not a report, it is a decision.
- Before an important task I collect a context snapshot and see which rules, knowledge
  versions and hashes the answer was prepared on. The snapshot is tied to the certificate; if
  a source file changed, the knowledge did not enter the context — better to learn that
  before sending, not after.
- A rule without a lease does not live in the context, but expiry deletes nothing: the rule
  goes to a human report. That is deliberate — silence must not kill an important rule.
- Routing narrows the space; it does not decide for me. I decide with checks, and the gate
  verifies that the result really passed what it refers to.
- Saving on the whole registry is not the goal. The goal is for the model to see the rules of
  its topic and be able to check in the snapshot where they came from.

## Release gate: nothing leaves without a pass

### In plain words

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

### The problem it solves

An agent looks careful, but its mistakes are in details, not in reasoning:

```
checked one file      sent another (rebuilt after the check)
checked yesterday     sent today, when the numbers are stale
wrong recipient       the letter went to the client instead of the engineer
no evidence           "I checked it" — prove it
```

All four are about **egress**, not about the model. That is why the tool is about egress.

### What it looks like in practice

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

### Release: a certificate or a refusal

```
certify   hash, checks, signature, 24 h TTL
send      compare hash and signature, then release
```

Refusals always carry a reason: 4 no certificate · 5 expired or file changed · 6 signature
mismatch · 7 approval required · 9 local-only mode · 10 estimate without the estimator.

Approvals for dangerous actions are **exact** and **single-use**.

### Evidence, not trust

```
certificate   signed by the system key, bound to the file hash
identity      signed by the system, carries rights and an expiry
estimate sig  signed by a participant with sign:estimates, over the hash
sealed box    encryption to the recipient plus the sender's signature
registry      append-only, verifies hash and certificate signature
logs          who released what, when — visible without trusting the agent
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
node tools/identity.js issue "Anna" --role engineer --rights "acts:read,acts:parse" --days 30
node tools/identity.js challenge p1a2b3          # system gives a nonce
node tools/identity.js check p1a2b3 --proof ...  # person signs it with their private key
node tools/identity.js renew p1a2b3 --days 60
node tools/identity.js revoke p1a2b3
```

```
identity is signed by the system key     tampering with rights breaks the signature
possession proven by signing a nonce     no passwords involved
expiry / revocation checked             access closes immediately on revoke
dangerous actions need danger:approve   firewall.js acl ... --as p1a2b3 → code 9 if the right is missing, code 7 if approval is still required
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

One table for the CLI contract. A code may be tool-specific; the row says where it applies.

| Code | Meaning |
|---|---|
| 0 | success |
| 2 | usage error, missing flow, or unknown recipient |
| 3 | signing/journal failure (`context`), queue fallback (`anycast`), or release not performed (`RELEASE.md`) |
| 4 | no certificate or failed checks |
| 5 | certificate expired or file changed |
| 6 | invalid signature, invalid approval, or rate limit |
| 7 | owner approval required |
| 8 | hard deny |
| 9 | local-only/service unreachable; or actor lacks `danger:approve` in `acl` |
| 10 | estimate without the estimator's signature |
| 11 | port and route disagree |

`firewall.js acl` returns **9** when the identity is invalid or has no `danger:approve`;
**7** means the identity may approve, but the action still needs the owner's approval.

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

| Tool | What it does |
|---|---|
| `tools/addresses.js` | addresses for rules, skills and documents (10.1/10.2/10.3) |
| `tools/anycast.js` | pick a model by device state: hot — wait, warm — smaller; ssh by known key only, `trust` to pin it |
| `tools/audit_danger.js` | static audit: where code deletes or runs without a guard |
| `tools/bump.js` | version, CHANGELOG, commit and tag in one step |
| `tools/bus.js` | event bus: unicast, multicast, broadcast, dedup |
| `tools/bus_echo.js` | example subscriber |
| `tools/control.js` | lease service client: status, mode, lease, rules, presence |
| `tools/control_server.js` | lease service: health, nonce, lease, rules, presence, relay |
| `tools/companion.js` | Boss ↔ Companion scene: remember → context → certificate → signature → release |
| `tools/demo.js` | short demo of the whole path |
| `tools/exec.js` | the only path for dangerous commands, with a deny list |
| `tools/firewall.js` | TCP/UDP/ICMP classification, certificates, the gate |
| `tools/identity.js` | identities: keys, lease, renewal, rotation, revocation |
| `tools/keys.js` | system key: create, show fingerprint |
| `tools/labels.js` | labels: money, urgent, external, act, meters… |
| `tools/leak_check.js` | check that no internal data leaked into the project |
| `tools/mcp.js` | MCP server: certify, gate, sign, seal, identity, remember for any agent |
| `tools/memory.js` | index over docs and code, word search |
| `tools/remember.js` | save marked important: duplicate/conflict checks, address, tags/route, ARP, receipt |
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
npm test     # 74 suites (as of 21.12.2026)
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

Early but tested: 74 test suites in the reference implementation, plus failure scenarios
(device down, model down, tampered file, expired certificate, failed subscriber).
Not a framework; a small set of tools you can read in an afternoon.

## License

MIT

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
# prints the LAN URL: http://192.168.1.10:8099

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
If `NODE_EXTRA_CA_CERTS` is already set by a corporate TLS proxy, the client combines it with
`data/tls.crt` instead of treating the variable as "certificate already configured".

### Local-only mode (deliberate default)

If the service is configured but unreachable, the worker keeps working **on its own files**
but cannot release anything outward: `send` refuses with code 9 and says why.

```
online        lease, rules and release all work
local-only    work locally, nothing leaves — fail closed for egress, fail open for work
standalone    no service configured: single-machine mode, nothing changes
```

That trade-off is intentional: refusing to release is cheaper than releasing unchecked.

## Onboarding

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
node tools/identity.js register "<code>" --name "Anna" --role engineer --days 3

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

## Roles and leases: rights live in the role, not in the person

A participant gets a **role**; the role holds the rights. Change the role once and every
member sees it. A participant is a **lease**: it expires and must be renewed — and renewal
re-reads the role.

```bash
node tools/roles.js add engineer --rights "acts:read,files,sandbox" --note "reads acts, sends files"
node tools/identity.js issue "Anna" --role engineer --days 3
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
node tools/anycast.js "parse act 216-N"        which model and why (dry choice)
node tools/anycast.js dispatch "parse act"      deliver: remote device → local model → queue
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

Also in the repository root: [README.ru.md](README.ru.md) (in Russian),
[RELEASING.md](RELEASING.md) (how a release is cut) and [SECURITY.md](SECURITY.md)
(what to do about a vulnerability).

## Operations

Keys, backups, rotation, hiring and firing a participant, incident response:
[docs/OPERATIONS.md](docs/OPERATIONS.md).
