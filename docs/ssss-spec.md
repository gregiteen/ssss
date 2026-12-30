# SSSS — Structured Semantic Syntax System

**Specification v0.9**

> This is the canonical, vendor-neutral specification for SSSS. It is the ground
> truth on which all SSSS implementations are built. It is intended to be vendored
> byte-for-byte into any repository that implements SSSS.
>
> Status: **Stable for 0.9**. The format, type registry, and conformance contract
> are settled for this version; until v1.0 a later version MAY still introduce
> breaking changes.
>
> Revision: 2026-09-24. Editorial alignment with the 0.9 reference kernel
> (`@gregiteen/ssss-cli`). This revision documents behavior that already ships:
> the verified-principal model, the real stage order, the canonical event
> record, and symbolic error codes. It changes no wire format. Every example
> document in this file is validated by the conformance suite (§12).
>
> Implementation-specific detail (routes, services, storage backends, deployment)
> does **not** belong in this document — it belongs in each implementation's own
> `SKILL.md`. This file describes *what SSSS is*, never *how one product wires it up*.

---

## 1. Abstract

SSSS — the Structured Semantic Syntax System — is a **database-free, Markdown-first
schema and mutation contract for AI agent state**.

Every unit of agent-relevant state — a memory, a skill, a conversation, a workflow
run, an assistant definition, a runtime task — is a plain Markdown file with YAML
frontmatter. There is no relational database of record, no binary format, and no
proprietary container. A relational store MAY exist, but only as a *disposable
projection* rebuildable from the Markdown.

SSSS additionally defines the **Operation Contract**: a single, validated, idempotent
envelope through which all agent-generated mutations must flow. This makes
AI-generated state changes deterministic, replayable, conflict-safe, and auditable.

Its semantic runtime turns the same canonical files into a deterministic searchable
graph, while multilingual embedding and render adapters localize presentation without
mutating symbolic control fields or private operational data.

Any tool, IDE, agent framework, daemon, or CLI that can read Markdown can
interoperate with an SSSS vault. The only thing that distinguishes a memory engine,
a chat runtime, and a workflow orchestrator is *which primitive types they read and
write* — the underlying file format and mutation contract are identical.

---

## 2. Conformance Terminology

The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHALL**, **SHALL NOT**,
**SHOULD**, **SHOULD NOT**, **RECOMMENDED**, **MAY**, and **OPTIONAL** in this
document are to be interpreted as described in RFC 2119.

Defined terms used throughout:

| Term | Meaning |
|------|---------|
| **Host** | A system that implements SSSS — stores SSSS files and/or processes the Operation Contract. |
| **Vault** | The version-controlled directory tree of SSSS files. The source of truth. |
| **VFS** | Virtual File System — the addressable namespace of paths within a vault. |
| **Primitive** | A defined `type` of SSSS file or contract structure (see §5). |
| **Document primitive** | A primitive that exists as an addressable Markdown file. |
| **Contract primitive** | A primitive that exists only as a protocol structure (envelope, lease, event). |
| **Projection** | A derived, disposable representation of vault state (e.g. an SQL table, a search index). Never source-of-truth. |
| **Agent** | Any human or AI actor issuing operations. |
| **Envelope** | A JSON command submitted to the Operation Contract: `operation`, `patch`, `event`, or `delete` (§6). |
| **Kernel** | The component that runs the §6.3 pipeline. It owns stage order and semantics; storage is delegated to adapters. |
| **Adapter** | A host-supplied implementation of one storage or policy contract: VFS, event store, idempotency store, lease store, authorizer, projections, or resource coordinator (§6.7). |
| **Verified principal** | The authenticated identity a host attaches to an envelope *outside* the envelope body (§6.6). Never taken from client-supplied fields. |
| **Capability** | A permission string of the form `<scope>:<action>` held by a principal and required by a primitive (§6.6). |
| **Qualified type** | A primitive identity prefixed by its registry namespace: `ssss:assistant` for core, `<ext>:<type>` for an extension (§5.6). |
| **Portability class** | `structural`, `tenant_private`, or `resource_bound`: whether a document may leave the workspace (§5.5). |
| **Bundle** | A `.ucw` package of vault files plus a manifest (§16). |
| **Commit point** | The moment a mutation becomes durable: the canonical event is appended to the event log (§6.3). |

A host is **conformant** if it satisfies every MUST in this document and passes the
conformance fixtures of §12.

---

## 3. Design Principles

| Principle | Rule |
|-----------|------|
| **No database of record** | Product-meaningful state MUST live in Markdown files, not in a relational database. A database MAY hold projections only. |
| **Markdown is law** | Every state primitive exists as a `.md` file (document primitives) or as a JSON envelope over the contract (contract primitives). |
| **Semantic frontmatter** | Every SSSS file MUST carry YAML frontmatter with a `type` field that identifies how engines interpret it. |
| **One mutation contract** | All agent-generated mutations MUST flow through the Operation Contract (§6). Direct, unvalidated writes by agents are forbidden. |
| **Deterministic validation** | Every mutation MUST be validated against the primitive's schema before commit. Validation MUST be deterministic — same input, same verdict. |
| **Idempotent by key** | Every operation carries an idempotency key. Replays MUST NOT double-apply. |
| **Append-only history** | The event log is immutable, and so are the records in append-type documents. Neither is ever updated or deleted. |
| **Disposable indexes** | Derived indexes and projections are ephemeral caches, fully rebuildable from the vault. They may be deleted at any time. |
| **Git-versioned** | The vault is version-controlled. History is provenance. |
| **Portable** | A vault is interpretable by any Markdown-capable tool. No host is privileged. |

---

## 4. The SSSS File

### 4.1 Anatomy

A document primitive is a UTF-8 Markdown file with two regions:

```text
---
type: <primitive-type>
<frontmatter fields...>
---

<Markdown body>
```

1. **Frontmatter** — a YAML block delimited by a leading `---` line and a closing
   `---` line. It MUST be the first content in the file. It is machine-readable
   structured data.
2. **Body** — everything after the closing `---`. It is human-readable Markdown
   prose, and for append-type primitives (§5.3) it carries the ordered records.

A Markdown file with no frontmatter, or with frontmatter that omits `type`, is **not
an SSSS file** — it is an ordinary Markdown file (e.g. a `README`) and is out of SSSS
scope. Where a context *requires* an SSSS file — a write through the Operation
Contract (§6) to an SSSS path — a missing or unrecognized `type` MUST be rejected.

### 4.2 Universal Frontmatter Fields

Every SSSS document primitive MUST include:

| Field | Type | Description |
|-------|------|-------------|
| `type` | string | The primitive type. MUST match an entry in the Type Registry (§5). |
| `title` | string | Human-readable title of the document. |
| `description` | string | One-sentence summary of the document's purpose. |
| `timestamp` | string | ISO 8601 timestamp of last modification. |

For OKF-compatible discovery, SSSS document primitives SHOULD also include:

| Field | Type | Description |
|-------|------|-------------|
| `resource` | string | Canonical URI for the underlying asset, when the primitive describes one. |
| `tags` | array | Array of string tags for categorization and routing. |
| `aliases` | array | Array of alternative names for this concept, used for wiki autolinking. |

For stable semantic identity and graph projection, documents SHOULD also include:

| Field | Type | Description |
|-------|------|-------------|
| `semantic_id` | string | Stable concept identity that survives file moves and localized presentation. |
| `relations` | array | Explicit semantic edges to other vault-relative document paths or semantic ids. |
| `language` | string | BCP-47 tag of the authored natural-language surface, when known (e.g. `ja`, `es-MX`). |

`resource`, `tags`, and `aliases` serve both OKF discovery and the semantic layer.
These fields are recommendations, not new universal requirements. Earlier drafts
called the last field `locale`; a host SHOULD read `locale` as a fallback when
`language` is absent, and MUST write `language`.

Every primitive type defines its own additional REQUIRED and OPTIONAL fields
(§5.4). The four universal fields above are REQUIRED **in addition to** each
type's own list. To maintain forward compatibility and allow agents scratchpad
space, hosts MUST NOT reject documents containing unknown frontmatter keys.
Unknown fields MUST be preserved.

Directory index files (`index.md`, §4.3) are the one exemption. They carry no
frontmatter and are not validated as primitives.

### 4.3 Linking & Progressive Disclosure

SSSS adopts the OKF standards for hyperlinking and directory indices:

1. **Absolute Bundle-Relative Links**: Links to other primitives SHOULD be absolute paths starting from the vault root (e.g., `[Customer Assistant](/assistants/support.md)`).
2. **The `# Citations` Section**: If a primitive's body makes claims sourced from other primitives or external data, it SHOULD include a `# Citations` heading at the bottom with numbered reference links.
3. **Index Files (`index.md`)**: A host MAY generate `index.md` files in directories to provide progressive disclosure of the vault's contents. These files contain no frontmatter and exist solely to serve as a table of contents for agents traversing the VFS.

### 4.4 Canonical Filenames

Document primitives that have a fixed role in a directory use an **uppercase
canonical filename** that signals the primitive at a glance:

| Filename | Primitive |
|----------|-----------|
| `SKILL.md` | `skill` |
| `ASSISTANT.md` | `assistant` |
| `WORKFLOW.md` | `workflow` |
| `MODEL.md` | `model` |
| `CONVERSATION.md` | `conversation` |
| `RUN.md` | `run` |
| `ROLE.md` | `security_role` (canonically `roles/<role>/ROLE.md`) |

Free-standing primitives (e.g. `memory`, `task`) instead use a `kebab-case` slug
filename matching their `slug` field. Governed `primitive` definitions live at
`primitives/<namespace>/<id>.md`. The frontmatter `type` is always
authoritative; the filename is a convention, not a substitute for validation.

### 4.5 The Frontmatter Subset

Frontmatter is YAML, but a conformant host is only required to accept the subset
below. A document that stays inside it round-trips identically through every
conformant parser. The reference parser is dependency-free and implements
exactly this subset.

- **Scalars**: strings (bare, `"double"`, or `'single'` quoted), integers,
  decimals, `true`/`false`, and `null`/`~`. ISO 8601 timestamps are read as
  **strings**, not native dates, so they round-trip byte-for-byte.
- **Inline arrays**: `[a, b, "c d"]`.
- **Block arrays**: `- item` lines.
- **Nested maps**: indented `key: value` blocks.
- **Arrays of maps**: `- key: value` entries whose further keys are indented
  under the first. A map entry may itself hold an inline array.
- **Folded strings**: `>` and `>-` block scalars.

Anchors, aliases, tags, and multi-document streams are outside the subset.
Flow maps (`{a: 1}`) and JSON-style inline values (`[{"a": 1}]`) are also
outside it, but the reference parser reads them because other tools write them
(for example Total Recall's JSON-shaped metadata). A host MAY accept any of
these but MUST NOT require them, and authors SHOULD NOT use them in documents
that leave the host.

Where the reference parser reads a form YAML 1.2 also defines, it follows YAML:
keys may contain `-`, `.` and `@`; a `:` only splits a key when whitespace or
end of line follows, so `context:universal` is a value; plain and quoted
scalars may wrap onto indented continuation lines; a trailing ` # comment` on
an unquoted value is dropped; and a block list may sit at its key's indent.
Two deliberate deviations keep values lossless: an integer with a leading zero
(`07885`) stays a **string**, since it is a code and not a number, and
timestamps stay strings, as above.

---

## 5. Primitive Type Registry

SSSS defines two families of primitive: **document primitives** (addressable files)
and **contract primitives** (protocol structures). A host need not implement every
primitive — it implements the subset its product requires — but any primitive it
*does* implement MUST conform to the schema below.

### 5.1 Document Primitives

| `type` | Family | Portability | Purpose |
|--------|--------|-------------|---------|
| `memory` | knowledge | structural | A single unit of agent knowledge (rule, pattern, fact, preference). |
| `skill` | capability | structural | A skill package manifest. |
| `asset` | capability | structural | A text-encoded code, vector, or binary asset payload or pointer. |
| `resource` | capability | resource_bound | An external infrastructure, cloud asset, domain, database, or API dependency. |
| `rule` | governance | structural | A workspace-scoped behavior rule applied to assistants/agents. |
| `role` | governance | structural | A security role definition for role-based access control (RBAC). |
| `security_role` | governance | structural | A security role definition for role-based access control (RBAC). Legacy alias of `role`. |
| `task` | work | tenant_private | A unit of submitted work — one step or many. The universal work primitive. |
| `assistant` | actor | structural | The definition of an AI assistant/persona. |
| `workflow` | work | structural | A reusable **task template**: a defined procedure. Firing a workflow submits a `task`. |
| `trigger` | work | structural | A standalone schedule or event-driven trigger that fires a workflow. |
| `model` | catalog | structural | The definition of an inference model (deprecated). |
| `thread` | transcript | tenant_private | An append-only chat transcript. |
| `conversation` | transcript | tenant_private | An append-only chat transcript. Legacy alias of `thread`. |
| `run` | transcript | tenant_private | An append-only workflow execution record. |
| `conflict` | meta | tenant_private | A record of two contradicting primitives, blocking promotion (deprecated). |
| `page` | capability | structural | A VFS-native sandboxed custom workspace page (deprecated). |
| `migration` | meta | structural | An SSSS schema migration state record. |
| `release` | meta | structural | An SSSS system schema version release record (deprecated). |
| `primitive` | meta | structural | A governed, versioned definition for a namespaced SSSS primitive. |

The **Portability** column is the primitive's default portability class (§5.5); a host
resolves it from `registry/core.json`. The canonical machine-readable registry conforms to the
JSON Schema (Draft 2020-12) published in `schemas/core-registry.schema.json`. Extension registries
assign their own primitives a class — notably `resource_bound` for things like domains and phone numbers.

### 5.2 Contract Primitives

| `type` | Purpose |
|--------|---------|
| `operation` | A full atomic file write (create or full replace) — see §6. |
| `patch` | A partial merge into an existing file — see §6. |
| `event` | An append-only immutable log entry — see §6, §8. |
| `delete` | A tombstoning removal of a replace-type file — see §6. |
| `lease` | A file-level write lock — see §7. |

### 5.3 Append-Type vs. Replace-Type Documents

Document primitives are either:

- **Replace-type** — the whole file represents current state; a write replaces it
  entirely (`memory`, `skill`, `rule`, `security_role`, `task`, `assistant`,
  `workflow`, `model`, `conflict`, `page`, `migration`, `release`, `primitive`).
- **Append-type** — the file is an ordered, append-only log; writes add records to
  the body and MUST NOT rewrite prior records (`thread`, `conversation`, `run`).

Append-type documents MUST be mutated only by appending. A host MUST reject an
operation that would rewrite or remove existing records of an append-type document.

### 5.4 Per-Type Schemas

Each schema lists the type's REQUIRED fields. These are in addition to the
universal fields of §4.2 (`type`, `title`, `description`, `timestamp`), which
every example carries. All other fields are OPTIONAL. Examples are minimal, and
each one passes the reference validator (§12).

#### `memory`

The knowledge primitive. Categories: `invariants`, `patterns`, `anti-patterns`,
`preferences`, `decisions`, `concepts`, `facts`, `lore`.

REQUIRED: `type`, `slug`, `category`, `title`, `status`, `schema_version`.

Knowledge-graph fields, REQUIRED when `schema_version: 2`: `confidence` (0..1),
`importance` (1..5), `modality` (`must|must_not|should|should_not|descriptive|preference`),
`subject`, `predicate`, `object`, `sentiment_polarity`
(`directive_must|directive_must_not|descriptive|preference`).

The `subject`/`predicate`/`object` triple SHOULD use stable, language-neutral
concept identifiers (not localized prose), so the triple is a semantic anchor
independent of the document's authoring language — see §11.

```markdown
---
type: memory
slug: prefer-atomic-writes
category: patterns
title: "Always write files atomically (write-then-rename)"
description: "Write to a temporary file, then rename it over the target."
timestamp: 2026-05-16T14:00:00Z
status: active
schema_version: 2
confidence: 0.92
importance: 4
modality: must
subject: agent
predicate: use_atomic_write
object: file_system
sentiment_polarity: directive_must
---

Write to a temporary file, then `rename()` to the target. `rename()` is atomic on
POSIX filesystems; direct writes risk partial-file corruption on crash.
```

Memory nodes in the `invariants` category additionally carry `priority: absolute`
and `immutable: true`. The full `priority` enum is `absolute|high|normal|low`;
`priority` is OPTIONAL on non-invariant categories (defaults to `normal`).

#### `skill`

A capability package manifest. SSSS skill manifests are compatible with the open
Agent Skills standard: the minimal REQUIRED frontmatter is `name` and `description`.
The `type: skill` discriminator is REQUIRED for SSSS-managed manifests so the
registry can route them.

REQUIRED: `type`, `name`, `description`.

```markdown
---
type: skill
name: deploy
title: "Deploy"
description: >-
  Deploy services with zero downtime. Use when the user mentions deploy,
  release, ship, or production push.
timestamp: 2026-05-16T14:00:00Z
---

# Deploy
...
```

#### `asset`

A text-encoded asset payload: source code, vector graphics, or base64-encoded binary content, or pointer metadata for large files.

REQUIRED: `type`, `name`, `mime_type`, `encoding` (`base64|utf-8|none`).
OPTIONAL: `slug`, `description`, `hash`, `size_bytes`, `storage_uri`, `resource_ref`.

```markdown
---
type: asset
name: "logo-icon"
title: "Brand Logo Icon"
description: "A 1x1 pixel PNG icon encoded in base64."
timestamp: 2026-05-16T14:00:00Z
mime_type: "image/png"
encoding: "base64"
---

iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==
```

A file too large to carry in the vault is stored as a **pointer**: `encoding: none`
and an empty body. A pointer REQUIRES `storage_uri`, the URI of the stored object,
and `x_portability` set to `resource_bound` or `tenant_private` (§5.5), so a
template or sale export never ships the seller's storage location: the exporter
replaces `storage_uri` with `REQUIREMENT` and the buyer binds their own copy at
provision. `resource_ref`, when present, is the vault path of the `resource`
document (bucket, object store) that holds the object. `hash` (`sha256:<hex>`) and
`size_bytes` pin the object's content and survive export, so the buyer can verify
the file they supply.

```markdown
---
type: asset
name: "training-video"
title: "Onboarding Video"
description: "Staff onboarding video, stored in object storage."
timestamp: 2026-09-28T00:00:00Z
mime_type: "video/mp4"
encoding: "none"
storage_uri: "s3://media-bucket/training/onboarding.mp4"
resource_ref: "resources/media-bucket.md"
hash: "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
size_bytes: 734003200
x_portability: resource_bound
---
```

#### `resource`

An external infrastructure, cloud asset, domain, database, or API dependency bound to the workspace. Carries `portability: resource_bound`.

REQUIRED: `type`, `name`, `kind`, `status` (`bound|unbound|pending|error`).

```markdown
---
type: resource
name: "Primary Database"
title: "Primary Database"
description: "Application production PostgreSQL database."
timestamp: 2026-05-16T14:00:00Z
kind: postgres
status: bound
binds:
  host: "db.internal.net"
  port: 5432
  database: "app_prod"
---

Production PostgreSQL database connection.
```

#### `task`

A unit of submitted work — the universal work primitive. A `task` MAY be ad-hoc or
instantiated from a `workflow` template; either way it executes as a `run`.

REQUIRED: `type`, `priority` (integer), `category`, `status`
(`pending|in_progress|done|failed`). A task instantiated from a template carries an
OPTIONAL `workflow_id` referencing it.

Runtime-created tasks SHOULD additionally carry `workflow_path`, `trigger_id`,
`trigger_type`, `trigger_event_id`, `scheduled_for`, and `dedupe_key`. These fields
make the task reconstructible from the workflow definition plus the trigger event
and prevent duplicate daemon ticks from creating duplicate work (§11.8).

```markdown
---
type: task
title: "Research the payments API"
description: "Research the payments API and write a reference skill."
timestamp: 2026-05-16T08:00:00Z
priority: 85
category: skill-engineering
status: pending
workflow_id: "research-skill"
trigger_id: "manual"
scheduled_for: 2026-05-16T08:00:00Z
dedupe_key: "runtime:abc123"
---

## Objective
Research the payments API and write a reference skill.
```

#### `assistant`

The definition of an AI assistant.

REQUIRED: `type`, `name`.

```markdown
---
type: assistant
name: "Support Bot"
title: "Support Bot"
description: "Front-line customer support assistant."
timestamp: 2026-05-16T14:00:00Z
model: "example/large-model"
---

## Instructions
You are a helpful support assistant.
```

#### `workflow`

A reusable **task template** — a defined multi-step procedure plus triggers. A
workflow is not executed directly: when a trigger fires (or it is invoked), the host
**submits a `task`** from the template, and that task executes as a `run`. Workflow
and task are one work model — the workflow is the reusable definition, the task is
the submitted instance.

REQUIRED: `type`, `name`. `triggers` (array) is OPTIONAL — a workflow with no
triggers is valid and may be invoked manually or by another workflow.

When present, `triggers[]` is the canonical schedule source. OS cron, hosted
schedulers, queues, and daemon timers are wake-up mechanisms only; they MUST NOT
become the record of what the workflow schedule means. A trigger entry SHOULD
include:

| Field | Description |
|-------|-------------|
| `type` | `manual`, `cron`, `interval`, `event`, `webhook`, `file_change`, or `condition`. |
| `id` / `trigger_id` | Stable trigger identity within the workflow. |
| `cron` / `interval` / `event_type` | Type-specific selector. |
| `timezone` | Required for wall-clock schedules; UTC is implied if omitted. |
| `misfire_policy` | `skip`, `run_once`, or `catch_up`; default `run_once`. |
| `concurrency` | `allow_parallel`, `skip_if_running`, `enqueue`, or `replace`; default `skip_if_running`. |

```markdown
---
type: workflow
name: "Daily Digest"
title: "Daily Digest"
description: "Sends a daily summary email."
timestamp: 2026-05-16T14:00:00Z
triggers:
  - type: cron
    id: daily-0800
    cron: "0 8 * * *"
    timezone: "America/Denver"
    misfire_policy: run_once
    concurrency: skip_if_running
isActive: true
---

## Steps
1. Gather unread messages.
2. Summarize.
3. Send digest.
```

#### `trigger`

A standalone schedule or event-driven trigger that fires a task from a workflow template.

REQUIRED: `type`, `name`, `source` (`cron|interval|webhook|event|file_change|condition|manual`), `status` (`active|paused|disabled`).

```markdown
---
type: trigger
name: "Daily Sync"
title: "Daily Sync Trigger"
description: "Fires the daily synchronization workflow at 08:00 UTC."
timestamp: 2026-05-16T14:00:00Z
source: cron
status: active
cron: "0 8 * * *"
target_workflow: "workflows/sync.md"
---

Triggers daily synchronization.
```

#### `rule`

A workspace-scoped behavior rule that constrains how assistants/agents act.
Distinct from `memory` (which is agent-private knowledge): a `rule` is workspace
governance, authored deliberately.

REQUIRED: `type`, `name`. OPTIONAL: `description`, `scope`.

```markdown
---
type: rule
name: "No external links in replies"
title: "No external links in replies"
description: "Customer-facing replies must not contain outbound URLs."
timestamp: 2026-05-16T14:00:00Z
scope: support
---

Outbound links are stripped from any assistant reply on a support thread.
```

#### `security_role`

A named set of capabilities used for role-based access control (RBAC). It maps
a role name to the capabilities an agent or user holding that role is granted
within the workspace.

REQUIRED: `type`, `name`, `permissions` (array). OPTIONAL: `description`.

```markdown
---
type: security_role
name: "support-agent"
title: "Support agent"
description: "Can write assistants and events, nothing else."
timestamp: 2026-05-16T14:00:00Z
permissions:
  - "ssss:assistant:*"
  - "write:event"
---

Maintains support assistants and records support events.
```

`permissions` holds capability strings (§6.6). A capability names a scope and an
action; `*` in the action position grants every action on that scope, and `*:*`
grants everything. A `security_role` is one way for a host to derive a
principal's capabilities. The kernel only ever sees the resulting capability
list, never the role name.

#### `role`

A named set of capabilities used for role-based access control (RBAC). Canonical form of `security_role`.

REQUIRED: `type`, `name`, `permissions` (array). OPTIONAL: `description`.

```markdown
---
type: role
name: "support-agent"
title: "Support agent"
description: "Can write assistants and events, nothing else."
timestamp: 2026-05-16T14:00:00Z
permissions:
  - "ssss:assistant:*"
  - "write:event"
---

Maintains support assistants and records support events.
```

#### `model`

The definition of an inference model. Deprecated: inert catalog primitive; modern hosts configure models through provider runtime settings.

REQUIRED: `type`, `model_id`, `provider`.

```markdown
---
type: model
title: "Example Large Model"
description: "A general-purpose long-context model."
timestamp: 2026-05-16T14:00:00Z
model_id: "example/large-model"
provider: example
display_name: "Example Large Model"
---

## Capabilities
Long-context reasoning, tool use, vision.
```

#### `conversation`

An append-only chat transcript. Append-type.

REQUIRED: `type`, `thread_id`. Typical fields: `workspace_id`, `user_id`, `status`,
`turn_count`, `created_at`.

```markdown
---
type: conversation
title: "Greeting"
description: "A two-turn support conversation."
timestamp: 2026-05-16T14:00:05Z
thread_id: "7f3a2b1c-5d6e-4f70-8a91-b2c3d4e5f607"
workspace_id: "ws-acme"
user_id: "user-42"
status: active
created_at: 2026-05-16T14:00:00Z
---

### turn 1 — user — 2026-05-16T14:00:00Z
Hello.

### turn 2 — assistant — 2026-05-16T14:00:05Z
Hi — how can I help?
```

#### `thread`

An append-only chat transcript. Append-type. Canonical form of `conversation`.

REQUIRED: `type`, `thread_id`. Typical fields: `workspace_id`, `user_id`, `status`,
`turn_count`, `created_at`.

```markdown
---
type: thread
title: "Support Thread"
description: "A two-turn customer support thread."
timestamp: 2026-05-16T14:00:05Z
thread_id: "7f3a2b1c-5d6e-4f70-8a91-b2c3d4e5f607"
workspace_id: "ws-acme"
user_id: "user-42"
status: active
created_at: 2026-05-16T14:00:00Z
---

### turn 1 — user — 2026-05-16T14:00:00Z
Hello.

### turn 2 — assistant — 2026-05-16T14:00:05Z
Hi — how can I help?
```

#### `run`

An append-only workflow execution record. Append-type.

REQUIRED: `type`, `run_id`, `workflow_id`. Typical fields: `workspace_id`, `status`,
`task_id`, `task_path`, `step_count`, `started_at`.

`status` SHOULD be one of: `queued`, `claimed`, `running`, `waiting_for_human`,
`succeeded`, `failed`, `canceled`, `retrying`, `dead_letter`.

```markdown
---
type: run
title: "Daily Digest run 2026-05-16"
description: "Execution record for the 08:00 daily digest."
timestamp: 2026-05-16T08:00:01Z
run_id: "run-001"
workflow_id: "daily-digest"
task_path: "tasks/daily-digest/daily-0800-20260516T080000Z.md"
status: queued
started_at: 2026-05-16T08:00:00Z
---

### step 1 — gather — 2026-05-16T08:00:01Z — ok
Collected 12 messages.
```

#### `conflict`

A record of two contradicting primitives. Blocks promotion until resolved. Deprecated: inert meta primitive; memory collision handling is managed by host memory kernels.

REQUIRED: `type`, `conflict_id`, `status` (`pending|resolved`), `new_slug`,
`existing_slug`, `detected_at`.

```markdown
---
type: conflict
title: "HTML vs plaintext email"
description: "A new memory contradicts an existing one about email format."
timestamp: 2026-05-16T18:30:00Z
conflict_id: conflict-2026-05-16-001
status: pending
new_slug: use-html-email
existing_slug: use-plaintext-email
detected_at: 2026-05-16T18:30:00Z
---
```

#### `page`

A VFS-native sandboxed custom workspace page. Deprecated: inert sandbox primitive with iframe assumptions; superseded by asset and modern UI primitives.

REQUIRED: `type`, `slug`, `name`, `sandbox_entry`.

```markdown
---
type: page
title: "Leads Dashboard"
description: "A sandboxed dashboard of inbound leads."
timestamp: 2026-05-16T14:00:00Z
slug: "leads-portal"
name: "Leads Dashboard"
icon: "users"
layout: "split-chat"
sandbox_entry: "index.html"
---
```

#### `migration`

An SSSS schema migration record.

REQUIRED: `type`, `migration_id`, `from_version`, `to_version`, `status`, `description`.

```markdown
---
type: migration
title: "Add vector_embedding field"
timestamp: 2026-05-16T14:00:00Z
migration_id: "mig-v2-to-v3"
from_version: 2
to_version: 3
status: pending
description: "Add vector_embedding field"
---
```

#### `release`

An SSSS system schema version release. Deprecated: inert meta primitive; release tracking is managed by bundle and package manifests.

REQUIRED: `type`, `release_id`, `version`, `schema_version`, `summary`, `released_at`.

```markdown
---
type: release
title: "Release 3.1.0"
description: "Adds proposal and migration file types."
timestamp: 2026-05-16T12:00:00Z
release_id: "rel-3.1.0"
version: "3.1.0"
schema_version: 3
summary: "Added proposal and migration file types"
released_at: 2026-05-16T12:00:00Z
---
```

#### `primitive`

A governed definition for a namespaced primitive that can be authored in any human
language without changing the core registry. REQUIRED: `type`, `primitive_id`,
`namespace`, `version`, `name`, `mutation`, `portability`, `scopes`, and `fields`.
Stable primitive, field, enum, capability, and action identifiers are symbolic and
language-independent. Labels and descriptions are multilingual presentation data.

The definition is validated against a meta-schema on write:

| Field | Rule |
|-------|------|
| `primitive_id` | Qualified (`<namespace>:<id>`), prefix equal to `namespace`. A host MAY derive it from `namespace` + `name` so an author never types one. |
| `namespace` | Lowercase, `[a-z][a-z0-9_-]{0,63}`. |
| `version` | Positive integer. `revision`, if present, is a positive integer. |
| `mutation` | `replace` or `append` (§5.3). |
| `portability` | A §5.5 class. |
| `scopes` | Non-empty unique subset of `system`, `account`, `workspace`, `user`. |
| `fields[]` | Each has a unique symbolic `id`, a non-empty `name` in any language, and a `kind`: `string`, `text`, `number`, `integer`, `boolean`, `datetime`, `date`, `enum` (with unique `values`), `object`, `array`, `reference`, `secret_reference`, or `resource_reference`. |
| `capabilities` | Optional map of action → list of capability strings. |
| `aliases` | Optional list of unique safe identifiers that resolve to this primitive. |

```markdown
---
type: primitive
title: "Booking"
description: "A customer booking, authored in Japanese."
timestamp: 2026-05-16T14:00:00Z
primitive_id: "acme:booking"
namespace: acme
version: 1
name: "顧客予約"
language: ja
mutation: replace
portability: tenant_private
scopes: [workspace]
fields:
  - id: reservation_date
    name: "予約日"
    kind: datetime
    required: true
  - id: status
    name: "状態"
    kind: enum
    values: [pending, confirmed]
capabilities:
  create: ["acme.booking:create"]
---
```

### 5.5 Portability Classification

A workspace is not one undifferentiated blob. Some of it is the **reusable business
model** (the workflows, assistants, pages, and rules that make the business run); some is
the operator's **private operational data** (customer transcripts, runtime work); and some
is **bound to a real external resource** (a domain, a phone number, a mailbox). Selling,
templating, and backing up a workspace each need a different slice. SSSS makes that slice
declarable instead of ad-hoc.

Every **document** primitive declares one **portability class** in its registry entry.
(Contract primitives — `operation`/`patch`/`event`/`lease` — are protocol envelopes, not
stored documents, and have no portability class.)

| Class | Meaning | May appear in template/sale? |
|-------|---------|------------------------------|
| `structural` | The reusable business model — carries no operator- or customer-specific data. | ✅ verbatim |
| `tenant_private` | The operator's private operational data (customers, transcripts, runtime work). | ❌ never — backup only, encrypted at rest |
| `resource_bound` | Requires a real external resource bound at provision time. | ⚠️ as a **requirement declaration** only — the seller's resource value is stripped |

A file MAY override its type's default with an `x_portability` frontmatter field. A host
MUST honor the **most restrictive** of (type default, instance override), ordered
`structural` < `resource_bound` < `tenant_private`. A file may make itself more private
than its type, never less. An unrecognized override value is ignored.

An **export profile** is simply a filter over portability classes:

- **`backup`** — all three classes. `tenant_private` MUST be encrypted at rest.
- **`template`** / **`sale`** — `structural` verbatim; `resource_bound` reduced to a
  requirement declaration; `tenant_private` **dropped entirely**.

A requirement declaration is produced mechanically. The type's registry entry MUST
declare `resource.binds`, the list of fields that hold the bound value. Each of
those fields is replaced with the literal string `REQUIREMENT`, and the file is
marked `x_portability: resource_bound`. An exporter MUST fail rather than emit a
`resource_bound` file whose type declares no `resource.binds`, because it cannot
know which fields to strip.

A host MUST reject a `template`/`sale` export that would emit a `tenant_private` primitive.
This single rule is what lets an operator sell a proven business model without ever
shipping a customer's data — the data is `tenant_private` by classification, so it
physically cannot enter a sale bundle.

### 5.6 Registries, Qualified Identities & Extensions

The type registry is data: `registry/core.json` defines the core primitives, and an
**extension registry** adds a namespace of its own. Every primitive has a
**qualified identity**: `ssss:<type>` for core types and `<registry>:<type>` for an
extension's. A document MAY declare either the bare or the qualified name in
`type`. Hosts resolve both, and canonical events always record the qualified one
(§8.2).

A registry entry declares the rules that validation (§9) enforces:

| Key | Effect |
|-----|--------|
| `required_fields` | Fields that MUST be present and non-empty. |
| `required_when` | `{ "<field>==<value>": [fields] }`: fields required only when the condition holds. |
| `enums` | Allowed values per field. Array values are checked element by element. |
| `patterns` | A Unicode regular expression each value of the field MUST match. |
| `immutable_fields` | Fields a `patch` MUST NOT change. |
| `references` | Fields holding vault paths, with `allowed_types`, `disallowed_types`, `allowed_portability`, `must_exist`, and an optional `hash_field` pinning the target's content hash. |
| `append_only` | `true` makes the type append-type (§5.3). |
| `portability` | The default class (§5.5). |
| `capabilities` | Per-action capability requirements (§6.6). |
| `lease_required` | `true` makes every write to the type require a lease (§7). |
| `resource.binds` | Fields stripped to a requirement declaration on sale export (§5.5). |

Composition rules:

- An extension MUST NOT redefine or shadow a core type, a sibling extension's type,
  or an existing alias. A collision is a load-time error, not a runtime preference.
- An extension MAY declare `requires: { "<extension>": "<semver range>" }`. A host
  MUST refuse to load an extension whose dependencies are missing or out of range.
- A host MAY pin a composed registry set with an **integrity lock**: a SHA-256 over
  the canonical composition. A lock that no longer matches is drift, and a host
  SHOULD refuse to start on it.
- Extension registry files MUST be regular files. A host MUST refuse symlinked
  registry files.

---

## 6. The Operation Contract

All agent-generated mutations to a vault MUST flow through the Operation Contract.
An agent MUST NOT write vault files directly.

### 6.1 The Envelope

An envelope is a JSON object:

```jsonc
{
  "type": "operation",             // "operation" | "patch" | "event" | "delete" (§6.2)
  "workspace_id": "ws-acme",       // the vault/workspace scope
  "idempotency_key": "b3c1…",      // §6.4
  "path": "assistants/bot/ASSISTANT.md", // vault-relative, no leading "/", no "." or ".." segments
  "content": "---\ntype: …",       // operation: full document; event: JSON payload string
  "patches": { },                  // patch only
  "expected_before_hash": "sha256:…", // OPTIONAL — asserts target content hash before mutation (§6.1)
  "primitive_type": "assistant",   // OPTIONAL — asserts the target's type
  "operation_id": "uuid",          // OPTIONAL — client-chosen; generated if absent
  "lease_id": "uuid",              // OPTIONAL — §7
  "dry_run": false,                // OPTIONAL — validate and authorize without committing
  "intent": "human description"    // OPTIONAL — audit annotation, not interpreted
}
```

The envelope carries **no identity**. Who is acting is supplied by the host as a
verified principal, next to the envelope and never inside it (§6.6). A kernel
MUST ignore any identity-bearing field a client places in the envelope, including
the pre-0.9 `actor` object.

A client or bundle provisioner MAY include `expected_before_hash` on an
`operation` or `patch` envelope to assert that the target document has not been
modified locally since the intended baseline was read. For a new document creation,
`expected_before_hash` is `null`. For an update, it is the `sha256:...` digest of
the baseline content. If the target document's current hash diverges from
`expected_before_hash` (and its content is not already equal to the intended write),
the kernel rejects the mutation with `version_conflict`.

A `path` MUST be rejected with `invalid_request` if it is empty, absolute, contains
a backslash or NUL, or has an empty, `.`, or `..` segment. A host MUST also refuse
to follow a symbolic link out of the vault.

### 6.2 Envelope Types

| `type` | Semantics | Required fields beyond `type`, `workspace_id`, `idempotency_key`, `path` |
|--------|-----------|------------|
| `operation` | Create a document, or fully replace an existing one. | `content` (string) |
| `patch` | Merge into an existing document's frontmatter and/or body. | `patches` (object) |
| `event` | Append an immutable entry to the event log (§8). Never touches a document. | none; `content`, if present, MUST be a JSON string |
| `delete` | Remove a replace-type document. | none |

**`operation`** — `content` is the complete document. An `operation` MUST NOT
change the `type` of an existing document; changing type is a migration
(§5.4 `migration`). Writing a directory `index.md` (§4.3) is permitted and is
not validated as a primitive.

**`patch`** — keys of `patches` are merged shallowly into the frontmatter: a
supplied key replaces that key's whole value, and absent keys are untouched. The
reserved key `__body__` replaces the Markdown body of a replace-type document, or
is appended to the body of an append-type document (§5.3). A `patch` MUST NOT
change `type` or any of the type's `immutable_fields`. The merged document is
validated as a whole before commit.

**`event`** — the parsed `content` becomes the event's `payload` (§8.2). The target
`path` is recorded as the event's `subject` and need not exist.

**`delete`** — the host removes the document and records the deletion as an event,
so history is never lost. A `delete` targeting an append-type document MUST be
rejected with `validation_failed`. A `delete` of a path that does not exist MUST be
rejected with `not_found`, unless it is an idempotent replay of an earlier delete
with the same key, in which case the original result is returned (§6.4). `delete`
is the only envelope that removes vault state. Export and provision (§16, §17)
never delete.

### 6.3 The Processing Pipeline

A host MUST process every envelope through these stages, in this order. A failure
at any stage before the commit point aborts the envelope with nothing committed.
Kernels MUST NOT reorder or skip stages. Adapters (§6.7) implement mechanics only.

| # | Stage | On failure |
|---|-------|------------|
| 1 | **Envelope & identity** — known `type`, required fields present and well-typed (§6.2); a principal with an `id` and `kind` is attached. Nothing is read before this passes, so an anonymous caller learns nothing about the vault. | `invalid_request`, `unauthorized` |
| 2 | **Idempotency** — look up (`workspace_id`, `idempotency_key`). Same request hash: return the stored response with `replay: true` and stop. Different hash: stop (§6.4). | `idempotency_conflict` |
| 3 | **Read current state & base-version check** — load the target, if any, and its version. An unsafe path fails here with `invalid_request`. If `expected_before_hash` is specified: if the target is absent and `expected_before_hash !== null`, or if the target exists and its hash does not match `expected_before_hash` (and its content differs from the intended write), reject with `version_conflict`. | `invalid_request`, `version_conflict`, or `internal_error` for unreadable stored state |
| 4 | **Content validation** — resolve the primitive and validate the resulting document (§9). Enforce type immutability, `immutable_fields`, patch/delete target existence, and append-only rules. | `not_found`, `validation_failed` |
| 5 | **Authorization** — the verified principal must be complete (§6.6), scoped to `workspace_id`, and hold every capability the primitive and action require. | `unauthorized`, `forbidden` |
| 6 | **Lease** — if the primitive is `lease_required` or the host requires a lease for this path, verify it (§7). | `lease_conflict` |
| 7 | **Resource prepare** — if the host coordinates an external resource (a domain, a phone number), reserve it. | `internal_error` |
| 8 | **Dry-run exit** — if `dry_run`, release anything prepared in stage 7 and return success with `committed_at: null`. | — |
| 9 | **Commit** — under the path's commit intent (below), write the document with a compare-and-swap on the version read in stage 3 (create-if-absent for a new document), or remove it for `delete`. `event` envelopes write nothing here. | `version_conflict`, `internal_error` |
| 10 | **Event append — the commit point.** Append the canonical event (§8.2). If the append fails, undo stage 9 and release stage 7. | `internal_error` |
| 11 | **Resource finalize** — complete the external effect. A failure here MUST NOT undo the commit. The host reconciles and the response carries a warning. | warning only |
| 12 | **Projections** — dispatch the event to projections (§10). A failure is a warning, never a rollback. | warning only |
| 13 | **Record idempotency** — store the response under the key (§6.4). | warning only |

**The commit point.** A mutation is committed exactly when its canonical event is
durably appended. Before that, every failure leaves no trace in the vault. After
it, nothing may undo the mutation, because the append-only log (§8) already says it
happened. Work after the commit point is compensated forward, never rolled back.

**Commit intents.** A process can die between stage 9 and stage 10, leaving the
vault ahead of the log. A host whose vault outlives the process MUST therefore,
before stage 9, durably record a *commit intent* for the path and hold the path's
commit lock until stage 10 ends. The intent names the `event_id` the commit will
append, the prior content (or its absence), and a digest of the intended content.
Durably means the intent, then the stage-9 write, then the stage-10 append each
reach stable storage before the next begins.

An intent whose lock is free belongs to a writer that died. Before the next commit
on that path, and before a kernel's first operation, the host resolves it:

| The log holds the intent's `event_id` | The document now | Outcome |
|---|---|---|
| yes | anything | `committed` — the commit stands |
| no | has the intended digest (absent, for `delete`) | `rolled_back` — the prior content is restored |
| no | has the prior digest (absent, if it had none) | `discarded` — stage 9 never landed |
| no | anything else | `conflict` — written outside the kernel; the intent is kept aside and reported |

An intent whose writer is alive is never resolved. A writer that read uncommitted
state fails its stage-9 compare-and-swap after the rollback and retries on the real
state, so nothing is ever committed on top of a write that did not commit. The
reference `FileSystemVfs` supplies a journal under the reserved `.ssss-intents/`
directory; `kernel.recover()` runs resolution on demand.

**Resource lifecycle.** If a host coordinates external resources, every successful
`prepare` MUST be followed by exactly one `finalize` or `reconcile`. `reconcile`
receives the phase it runs in (`dry_run`, `commit`, or `finalize`), so the host
can tell a released reservation from a compensation after a committed intent.

**Concurrency.** Two envelopes racing on one path are serialized by the stage-9
compare-and-swap. The loser either finds a winner with the same key and returns
that winner's result as a replay, or fails with `version_conflict`. Two `event`
envelopes with the same key are serialized by the event store's uniqueness on
`event_id` (§8.1).

### 6.4 Idempotency

Every envelope carries an `idempotency_key`, scoped to its `workspace_id`.

- The **request hash** is SHA-256 over the canonical JSON (keys sorted
  recursively, no insignificant whitespace) of `type`, `workspace_id`,
  `idempotency_key`, `path`, `primitive_type`, `content`, `patches`, and the
  verified principal's `id`. `dry_run`, `lease_id`, `operation_id`, and `intent`
  are excluded, so retrying with a fresh lease is still the same request.
- Only **successful commits** are recorded. A failed or dry-run envelope records
  nothing, so it may be retried under the same key after the cause is fixed.
- A recorded key replays: the same request hash returns the original response with
  `replay: true` and changes nothing. A different request hash under the same key
  fails with `idempotency_conflict`.
- Because the principal is part of the hash, a key replayed by a *different*
  principal is a conflict, never a disclosure of another principal's result.
- **The event log is the durable record.** Every committed envelope's event
  carries its `idempotency_key` and `request_hash` (§8.2), written at the commit
  point, so it survives anything the commit survives. The idempotency store is a
  cache of full responses in front of it. When the store has no record, a kernel
  MUST look the key up in the log if its event store supports that lookup
  (§6.7): the first event under the key decides. A matching hash replays a
  response rebuilt from the event, identical to the original except that
  post-commit warnings (stages 11–13) are absent; any other hash, including a
  missing one, is `idempotency_conflict`.
- **Retention.** A host whose event store answers key lookups MAY expire store
  records; the reference `FileIdempotencyStore` keeps them 24 hours by default.
  A host whose event store cannot answer them MUST retain records indefinitely.
- An `unchanged` response (an `operation` identical to the stored document)
  commits nothing and appends no event, so only the store holds it.

Keys are opaque strings. Use a random UUID for ad-hoc requests. Use a
deterministic derivation where retries must converge, as with runtime-created work
(§11.8) and bundle import (§17). A committed key is never reusable for a different
request, so a derivation MUST cover everything that distinguishes one intended
request from another: the reference bundle import derives its key from the
workspace, the target path, and the file's content digest.

### 6.5 The Response & Error Codes

```jsonc
{
  "success": true,
  "type": "operation",
  "operation_id": "uuid",
  "path": "assistants/bot/ASSISTANT.md",
  "committed_at": "2026-05-16T14:00:00Z", // null for dry_run and failures
  "dry_run": false,
  "event_id": "uuid",                     // the canonical event (§8.2); absent unless committed
  "replay": true,                         // present only on an idempotent replay
  "validation": {
    "valid": true,
    "type": "ssss:assistant",             // resolved qualified type (§5.6)
    "errors": [],
    "warnings": []                        // e.g. a projection or finalize failure
  }
}
```

A failed response has `success: false`, `committed_at: null`, `validation.valid:
false`, the `repair` block of §9, and an `error` object:

```jsonc
{ "success": false, "error": { "code": "validation_failed", "message": "name: Missing required field 'name'." }, "…": "…" }
```

`error.code` is exactly one of the symbolic codes below. Clients MUST branch on
`error.code`, never on message text. A host MAY use any transport. If it uses HTTP,
it MUST use these statuses, `201` for a commit, and `200` for a replay or dry run:

| Code | HTTP | Meaning |
|------|------|---------|
| `invalid_request` | 400 | Malformed envelope, non-JSON event content, or an unsafe path. |
| `unauthorized` | 401 | No valid verified principal reached the kernel. |
| `forbidden` | 403 | The principal is not scoped to the workspace or lacks a required capability. |
| `not_found` | 404 | The `patch` or `delete` target does not exist. |
| `lease_conflict` | 409 | A required lease is missing, mismatched, or expired. |
| `version_conflict` | 409 | The document changed between read and commit, and no same-key winner exists. |
| `idempotency_conflict` | 409 | The key was already used for a different request. |
| `validation_failed` | 422 | The document fails §9, or the envelope would change a type, an immutable field, or an append-only document. |
| `internal_error` | 500 | Unreadable stored state, a failed resource prepare, or a failed commit. Nothing was committed. |

### 6.6 Identity & Authorization

Authorization acts on a **verified principal** that the host attaches *outside* the
envelope, after authenticating the caller:

```jsonc
{
  "id": "user-42",                      // stable, recorded on every event
  "kind": "human",                      // "human" | "agent" | "service" | "system"
  "workspaceIds": ["ws-acme"],          // workspaces this principal may act in
  "capabilities": ["ssss:assistant:*"], // §6.6 capability strings
  "authentication": { "provider": "oidc", "assurance": "verified" }
}
```

- A host that exposes the Operation Contract to untrusted callers MUST derive the
  principal from its own authentication, never from the request body. This is why
  the envelope carries no identity (§6.1).
- A missing or malformed principal MUST be denied as `unauthorized`. There is no
  default principal and no anonymous write.
- A non-`system` principal MUST list the envelope's `workspace_id` in
  `workspaceIds`.
- The required capabilities are the primitive's registry `capabilities[<action>]`,
  or `<qualified_type>:<action>` if none are declared. The action is one of
  `create`, `replace`, `patch`, `append`, `event`, or `delete`. It is derived from
  the envelope and the target's existence, never supplied by the client. `event`
  envelopes require `write:event`.
- A granted capability covers a required one if it is equal, if it is `*:*`, or if
  it ends in `:*` and the required capability starts with everything before that
  `*`. So `ssss:*` covers every core primitive and `ssss:assistant:*` covers every
  action on assistants.
- A granted capability string MAY include an optional path selector separated by `@`:
  `<capability>@<glob>` (for example, `ssss:rule:*@rules/marketing/**` or
  `*:*@capabilities/messaging/**`). When a selector is present, the capability grants
  permission only when the envelope's target path matches the glob pattern. When omitted,
  the capability applies workspace-wide.
- A `system` principal bypasses capability checks. It exists for trusted internal
  callers such as import (§17). A host MUST NOT grant `system` to anything a remote
  caller controls.
- A host MAY layer **policy floors** (extra capabilities per primitive and action),
  **step-up** (a minimum `authentication.assurance`), and **human confirmation**
  (a `human` principal plus an explicit confirmation) on top of this. These only
  ever add requirements.

**Pre-0.9 role compatibility.** Hosts that still accept the pre-0.9 envelope field
`actor.role` MUST convert it to a principal before stage 5. `system` becomes a
`system` principal, `admin` receives `*:*`, and any other role receives the
`permissions` of its `security_role` document at `roles/<role>/ROLE.md`, with
`write:<type>` and `*:<type>` expanded to `<qualified_type>:*`, and `write:*`
expanded to `*:*`. A missing role still MUST be denied, never promoted.

### 6.7 Adapter Contracts

A kernel owns the stages above. A host supplies the mechanics through adapters,
each with a shared contract test in the conformance suite (§12):

| Adapter | Contract |
|---------|----------|
| **VFS** | `read(path) → {bytes, version, hash} \| null`; `writeAtomic(path, bytes, {version \| ifAbsent})` and `remove(path, {version})`, both compare-and-swap, failing with a version conflict and never a partial write. Rejects unsafe paths and symlink traversal. A VFS whose state outlives the process SHOULD provide `intentJournal()`, its co-located intent journal. |
| **Event store** | `append(event) → committedEvent` durably and in order, rejecting a duplicate `event_id` across every writer. Assigns the workspace chain fields and returns the stored record (§8.2). `replay({cursor, workspaceId})` iterates in append order. SHOULD provide `findByIdempotencyKey(workspaceId, key) → event \| null`, the first event recorded under the key, across every writer and every rotated segment (§6.4). |
| **Intent journal** | `run(path, intent, commit, {resolve})` holds the path's commit lock across `commit`, first passing any leftover intent for the path to `resolve`, and removes the intent afterward unless `commit` asks to keep it; `recover(resolve)` resolves every intent whose writer is gone and reports live ones as `in_flight` (§6.3). |
| **Idempotency store** | `get(workspace, key)`; `put(workspace, key, record)`, which rejects a second `put` for the same key across every writer. |
| **Lease store** | `acquire`, `verify`, `renew`, `release` per §7, with at most one live lease per target across every writer. |
| **Authorizer** | `authorize({principal, workspaceId, definition, action}) → {allowed, reason}`, per §6.6. Fails closed. |
| **Projection coordinator** | `dispatch(event)`, `replay(id, {rebuild})`, `detectDrift(id, hash)` per §10. |
| **Resource coordinator** | Optional `prepare`, `finalize`, `reconcile`, per the §6.3 resource lifecycle. |

"Across every writer" means across threads, processes, and hosts sharing the same
storage, not just within one instance.

### 6.8 HTTP/JSON Wire Protocol & Subprocess Bridge

To enable portable, cross-language interoperation across diverse runtimes (Node.js, Python,
Ruby, Go, Rust), SSSS defines a normative HTTP/JSON wire transport contract and a standard
subprocess bridge. A host or engine that exposes SSSS over a network MUST conform to this
wire contract.

#### Endpoint & HTTP Headers

- **Endpoint**: `POST /v1/operations` (hosts MAY also route `POST /` to this handler for convenience).
- **Request Content-Type**: `application/json`.
- **Response Content-Type**: `application/json`.
- **Authentication**: When remote authentication is required, the client MUST present
  a bearer token via the `Authorization: Bearer <token>` HTTP header. The host verifies
  the token and resolves it out-of-band to a verified principal (§6.6). The envelope body
  itself carries no secret credentials.
- **Health check**: A host exposing the HTTP interface SHOULD expose `GET /health`, returning
  HTTP 200 with `{ "ok": true, "version": "<version>" }`.

#### Request and Response Wire Contract

- **Request Body**: An Operation Contract envelope (§6.1, §6.2) as a JSON object:
  ```json
  {
    "type": "operation",
    "idempotency_key": "00000000-0000-0000-0000-000000000001",
    "path": "assistants/support-bot.md",
    "workspace_id": "ws-main",
    "content": "---\ntype: assistant\nname: Support Bot\ntitle: Support Bot\ndescription: Customer support assistant\ntimestamp: 2026-07-02T00:00:00Z\n---\nHelp customers.\n"
  }
  ```
  A request MAY wrap the envelope in an `envelope` property, but MUST NOT contain
  a client-supplied `principal` at either level. The HTTP host MUST reject such
  requests and resolve the principal from trusted authentication independently.
  Remote callers MUST NOT receive system identity. The reference CLI requires
  explicit `--trusted-local` mode, accepts loopback clients only, and is not a
  multi-tenant authentication service. A bearer token alone does not establish
  a scoped principal. Programmatic network hosts supply an authentication callback.
- **Response Body**: The kernel response object (§6.5) serialized as JSON:
  - On commit: `201 Created` with `{ "success": true, "type": "operation", ... }`.
  - On idempotent replay or dry run: `200 OK` with `{ "success": true, "replay": true, ... }`.
  - On error: status mapped from `ERROR_STATUS` (§6.5) with `{ "success": false, "error": { "code": "...", "message": "..." } }`.

#### Subprocess Bridge Contract (`ssss bridge`)

For local process orchestration without opening network ports (for example, Python hosts
integrating SSSS as a subprocess), the reference CLI provides `ssss bridge`:

- Reads JSON from standard input (`stdin`). Supports:
  1. A single JSON request object.
  2. A JSON array of requests (`[...]`).
  3. Newline-delimited JSON (`NDJSON`), with one request per line when running with `--stream`.
- Writes JSON response objects to standard output (`stdout`) matching the wire contract shape.
- Enforces the same wire-boundary prohibition on caller-supplied `principal` fields as the HTTP transport (§6.8): requests containing `principal` on either the outer wrapper or the inner envelope fail closed with `invalid_request`. Passing `--no-legacy-wildcard` disables unverified `system` and `admin` role wildcards so only explicitly provisioned least-privilege vault roles are accepted.
- Does not alter envelope semantics, schema validation, or error status mappings.

---

## 7. Leases — Concurrency Control

A **lease** is a time-bound write claim on one `(workspace_id, target)` pair. It
lets an agent do long work (such as a workflow run, §11.8) without another agent
writing the same path underneath it.

A lease record carries `lease_id`, `workspace_id`, `target`, `principal_id`,
`operation_id`, `issued_at`, and `expires_at`.

- **acquire** — grants a lease if no live lease exists on the target; otherwise it
  fails. At most one live lease MAY exist per target, across every writer.
- **verify** — succeeds only if a live lease exists and its `lease_id`,
  `principal_id`, and `operation_id` all match the caller. A lease is bound to the
  principal and the unit of work that took it. Presenting someone else's
  `lease_id` is not enough. An envelope that writes under a lease therefore
  carries both `lease_id` and the `operation_id` the lease was acquired with.
- **renew** — extends `expires_at` for the verified holder.
- **release** — deletes the lease for the verified holder.
- An expired lease is treated as absent. A host SHOULD reclaim expired leases.

Whether a write *requires* a lease is decided by the primitive's `lease_required`
flag or by host policy. Unleased writes are otherwise protected by the stage-9
compare-and-swap (§6.3). Leases are coordination, not security. Authorization
(§6.6) is the security boundary.

---

## 8. The Event Log

The event log is an **append-only, immutable** record. It is two things at once: a
flat physical *log*, and a relational *event graph* layered on top of it.

### 8.1 The Log

- Every committed envelope appends exactly one canonical event (§6.3 stage 10). The
  event *is* the audit record. There is no separate audit write.
- An entry, once written, MUST NOT be updated or deleted.
- `event_id` is unique within the log, across every writer. For `event` envelopes,
  a kernel SHOULD derive `event_id` deterministically from (`workspace_id`,
  `idempotency_key`). The reference uses UUIDv5 over their JSON array. That way,
  concurrent duplicates of one event collide on the uniqueness check instead of
  both landing. Other envelopes get their `event_id` before stage 9, so a commit
  intent (§6.3) can name the event that decides it.
- The log is also the durable idempotency record (§6.4): the first event recorded
  under an `idempotency_key` decides every later request with that key.
- Order is append order within a log.
- The event log is the canonical history of *what happened*; the vault is the
  canonical state of *what is true now*. Both are source-of-truth; projections are
  not.

### 8.2 The Event Record

An event is a typed record, **not** a document primitive. There is no `EVENT.md`;
events exist only in the log.

| Field | Description |
|-------|-------------|
| `event_id` | Unique identity (§8.1). |
| `event_type` | The kind of event. Kernel mutations use `ssss.mutation`. |
| `schema_version` | Record format version. Writers use `2`. Readers also accept `1`. |
| `timestamp` | ISO 8601 commit time. |
| `workspace_id` | The workspace. |
| `primitive_id`, `primitive_version` | The qualified type (§5.6) and its version. `ssss:event` for `event` envelopes. |
| `action` | `create`, `replace`, `patch`, `append`, `event`, or `delete`. |
| `subject` | The vault path the event is about. |
| `principal` | The verified principal (§6.6) that caused it. |
| `operation_id`, `idempotency_key`, `request_hash` | Ties the event to its envelope (§6.4). |
| `correlation_id` | Groups every event of one logical flow ("saga"). Defaults to `operation_id`. |
| `causation_id` | The `event_id` that directly caused this one, or `null`. |
| `before_hash`, `after_hash` | Content hashes of the target before and after, so the log alone can detect vault drift. |
| `changed_fields` | For `patch`, the sorted keys that were patched. |
| `resource_status` | `prepared` if a resource coordinator took part (§6.3), else `null`. |
| `payload` | The event-type-specific body (for `event` envelopes, the parsed `content`). |
| `seq` | Version 2. Positive safe integer. Starts at `1` and increases by one for each version 2 event in the workspace. |
| `prev_hash` | Version 2. SHA-256 over the full canonical JSON of the previous version 2 event in the workspace. The first version 2 event uses `null`. |
| `event_hash` | Version 2. SHA-256 over the canonical JSON of this event with only `event_hash` omitted. |
| `signature` | Optional in version 2. An object with `alg`, `key_id`, and `value`. |

#### 8.2.1 Chain and signatures

The store MUST assign the sequence and hashes at the append commit point under
the same serialization boundary as event ID uniqueness. The chain continues
across closed segments and the live log. A workspace may begin with version 1
records. They remain readable and outside the chain. Once a workspace commits
its first version 2 event, later records MUST use version 2.

Canonical JSON uses UTF-8 with no insignificant whitespace. Sort object keys
recursively by their UTF-16 code units, including numeric-looking keys. Keep
array element order and use ECMAScript JSON serialization for keys and scalar
values. All chain hashes use 64 lowercase hexadecimal digits. The previous
event's full record includes its `event_hash` and any `signature`.

For `alg: "Ed25519"`, the signature `value` is the unpadded base64url encoding
of the Ed25519 signature. Sign the canonical event with `event_hash` and
`signature.value` omitted. This covers the algorithm and key ID alongside the
record fields. The host supplies the key. The reference stores accept
`{ signing: { keyId, privateKey } }` in their constructor options. The engine
accepts the same key configuration as `eventSigning`. The private key is a
Node ML-DSA-87 or legacy Ed25519 private `KeyObject`. For post-quantum
authentication, use `alg: "ML-DSA-87"` (NIST FIPS 204), with a 4627-byte
signature encoded as canonical unpadded base64url and the same canonical
signed fields. The algorithm is bound into the signature; verifiers MUST
match the resolved public key type to the declared algorithm. Hosts requiring
post-quantum authentication MUST authorize only ML-DSA-87 keys for new
events; legacy Ed25519 history is not retroactively quantum secure. Native
ML-DSA requires Node.js 24.6 or later. No algorithm fallback is performed.
For external custody, the reference stores and engine additionally accept
`{ keyId, publicKey, signBytes }` in place of a private key. The public key
MUST be independently trusted. `signBytes(bytes, {keyId, alg, workspaceId, seq})`
may return a Promise of raw signature bytes; the store checks the exact
canonical input, signature length, key type and cryptographic validity before
append. No private key is passed through this interface. Failed signing does
not advance the chain. Memory appends serialize and file appends hold the
workspace lock during signing; hosts must bound provider latency and avoid
recursive signing or lock acquisition. The adapter is not a sandbox or an
authorization service. The host owns authorization, isolation, key lifecycle,
and durable provider audit. `externalEventSigningVersion` is 1 in the events
module for compatible consumers. Hosts may use the exported `withEventHostLock`
for a separate owner-controlled local lock spanning an audit verification,
append and checkpoint acknowledgement. This lock MUST NOT be the event
store append lock. It is not distributed consensus or rollback protection;
independent durable witness state and compare-and-set acknowledgement are
required to detect a truncated or unacknowledged history.

The reference stores accept `requirePostQuantum: true` and the engine accepts
`requirePostQuantumEvents: true` to reject missing or classical signing keys.
`verify`, `merkleRoot` and `compareEventReplicas` accept
`requirePostQuantum: true`, exposed by `--require-post-quantum` in the CLI.
This strict verification profile requires an independently trusted resolver
and rejects every v1 record, unsigned v2 record and non-ML-DSA-87 signature.
A checkpoint cannot exempt a classical record under this profile. An empty
chain has zero authenticated events, not evidence of historical integrity.
For mixed-history migration, `postQuantumEventResolver(resolveKey)`
may be given `{legacyCheckpoint}` from independently trusted storage. The
caller MUST also verify that exact checkpoint against the source chain;
classical signatures are permitted only in its workspace through its sequence.
Unsigned v1 history is not authenticated by the migration resolver or by a
v2 checkpoint. Migration verification is not strict whole-history verification. All consumers and
replica writers must enforce the same host policy; older clients are not
prevented from writing by a local constructor option alone.

#### 8.2.2 Verification and roots

`ssss events verify <vault>` scans source records in replay order. It checks
version, sequence, previous hash, event hash, and signature shape and reports
the first break with its workspace, cursor, and, for JSONL, file and line. A
break exits with status 1. Use `--workspace <id>` to restrict the scan. By
default the scan covers all workspaces in sorted ID order and checks each
chain independently. Both reference stores expose `verify({ workspaceId,
resolveKey })`. A host may resolve an ML-DSA-87 or legacy Ed25519 public `KeyObject` with
`resolveKey(keyId, workspaceId, alg, seq)`. The CLI accepts repeated
`--public-key <key-id>=<public-pem-file>` bindings. With a resolver or CLI
public keys, every version 2 record must contain a signature that verifies
with its public key. An unsigned version 2 record fails with
`signature_required`. A leading version 1 prefix remains readable. Without
keys, verification checks the chain and the shape of any signature present.
The report includes both the signed record count and the verified signature
count.

`ssss events root <vault> --from <bound> --to <bound>` verifies the selected
workspace from its start, then reports a Merkle root and leaf count. It uses
the `default` workspace unless `--workspace <id>` is supplied. Use positive
sequence numbers for an inclusive interval, or ISO dates or timestamps for
the half-open interval `[from, to)`. Dates denote midnight UTC. Timestamps
must include an offset or `Z` and may include up to three fractional second
digits. The bounds use the same interval type. Only version 2 records in
append order enter the tree. Both reference stores expose
`merkleRoot({ workspaceId, from, to, resolveKey })`.

Apply the SHA-256 tree in [RFC 9162 §2.1.1](https://www.rfc-editor.org/rfc/rfc9162.html#section-2.1.1)
to the raw 32-byte `event_hash` values. Hash a leaf as
`SHA-256(0x00 || event_hash_bytes)` and an interior node as
`SHA-256(0x01 || left || right)`. Split at the largest power of two smaller
than the number of leaves. The empty root is SHA-256 of the empty byte
string. A broken chain produces no root. Both CLI commands accept
`--event-log-dir <dir>` to override `<vault>/.events`.

To detect truncation of a valid suffix or divergence from an observed chain,
retain the successful workspace-specific report's `checkpoint` (`workspace_id`,
`seq`, `hash`) in independent trusted storage. The hash is SHA-256 of the full
canonical version 2 record, including its event hash and signature if present.
Pass this checkpoint as `expectedCheckpoint` to either reference store's
`verify` or `merkleRoot`, with the same explicit workspace ID, or use
`--workspace <id> --checkpoint <json-file>` on the CLI. A valid extension returns
its newer checkpoint. A shorter chain fails with `checkpoint_missing`; a
conflicting record at the pinned sequence fails with `checkpoint_mismatch`.
A failed check returns no Merkle root. A legacy-only or empty history has no
checkpoint (`null`). This does not authenticate a legacy prefix or an untrusted
checkpoint, detect forks after the pinned sequence, or implement consensus or
replication. Retain the pin outside the replica being verified.

#### 8.2.3 Read-only replica comparison

The reference implementation exports `compareEventReplicas(left, right,
{ workspaceId, resolveKey, expectedCheckpoint })` from its events module.
The CLI exposes the same operation as `ssss events compare <vault>
--workspace <id> --peer-vault <dir>`. Both stores are verified for the
explicit workspace, optionally against a trusted checkpoint and public keys.
Equal heads yield `equal`. A verified shorter chain that is a prefix of the
longer chain yields `left_behind` or `right_behind` with a missing event count.
Conflicting histories yield `diverged`, never a winner selected by length or
timestamp. Corruption yields `invalid`; a legacy prefix yields
`legacy_unanchored` because version 2 genesis does not commit to legacy
records. A changed longer snapshot during prefix verification yields
`changed_during_comparison`. The CLI exits nonzero for these four unsafe
relations. The report contains both observed verification reports and does
not expose event payloads.

Comparison describes independently observed snapshots, not an atomic
cross-host view. Hosts MUST revalidate the relevant checkpoints under their
own coordination before applying any transfer. The comparison does not
authenticate a peer, transmit records, elect a writer, or authorize replay.
No logs are modified by comparison; conflicting histories require a separate,
explicit resolution policy.

#### 8.2.4 Resumable signed archive replication (reference API)

The events module exports `exportEventBatch(store, { workspaceId, after,
limit, resolveKey })` and `verifyEventBatch(batch, { workspaceId, after,
resolveKey })`. An explicit null receiver checkpoint represents genesis.
The exporter verifies the source, selects up to the requested positive
integer record count (default 100), preserves the sealed records, and
rechecks its source snapshot. The batch carries `workspace_id`, `after`,
`end`, `events`, and an advisory `more` flag. Every transferred record
must be v2, contiguous, hash-valid and signed by a key accepted by the
host-supplied workspace-aware public-key resolver. The receiver checks
the batch against its independently trusted local head, not a peer's claim.
Legacy prefixes, stale anchors and conflicting histories fail closed.

A dedicated `JsonlEventStore(root, { replicaOnly: true })` supports
`appendReplicaBatch(batch, { workspaceId, resolveKey })`. The receiver
verifies its existing chain under its append lock, validates the entire
batch and duplicate IDs before appending, preserves original record hashes
and signatures, and flushes each record using the normal append path.
The batch is not a single atomic transaction: after an interruption,
verify the durable local head and request the remaining suffix. An incomplete
or damaged record must be diagnosed rather than silently discarded.
Replica-only mode rejects ordinary append calls on that instance; the host
must dedicate and protect its mirror directory from other writers.

These APIs replicate an event archive, not materialized application state.
They do not authenticate or encrypt network connections, authorize access
to payloads, resolve competing writers, or establish global freshness.
Hosts must enforce workspace access, independently trusted keys/checkpoints,
transport limits and confidentiality, and explicit writer coordination.
Do not use the mirror as a live application vault without a separately
validated state-reconstruction protocol.

#### 8.2.5 Authenticated HTTPS archive pull (reference adapter)

The package exports `./replica-http` with `createReplicaHttpsServer` and
`fetchReplicaBatch`. A host supplies TLS credentials, an authentication
callback, workspace-specific source routing and a trusted signing-key
resolver. The read-only endpoint is `POST /v1/replica/batch` with JSON
`{workspace_id, after, limit}`. The server requires an independently
authenticated non-system principal with verified or stronger assurance,
the exact `ssss:replica:read` capability, and explicit membership in the
requested workspace. Authorization precedes source access. Responses
contain the signed batch described above, with caching disabled.
No remote import or application mutation endpoint is exposed.

TLS 1.3 with the hybrid `X25519MLKEM768` key agreement group is required on
both endpoints. Classical-only groups and TLS 1.2 are not permitted. A runtime
without that group cannot use this adapter. The client validates certificates
and hostnames, rejects non-HTTPS URLs and does not follow redirects. Hybrid
key agreement protects session confidentiality against future quantum attacks.
TLS handshake signatures are restricted to ML-DSA-87 (`mldsa87`). Hosts
MUST provision an independently trusted post-quantum certificate chain;
handshake algorithm restriction alone is not evidence of deployed PKI trust. Hosts control certificate
and signing-key trust independently. Record counts, request bytes, response
bytes and transport timeouts are configurable; the default maximums are 100
records, 16 KiB request, 4 MiB response, and 30 seconds. An individual record
that exceeds the response budget cannot be split and requires a larger
explicit budget. Authentication and workspace routing callbacks are trusted
host responsibilities and must enforce their own execution limits.
The client verifies the returned signed batch before exposing it to the caller.
The caller imports it only into an isolated replica store, and after an
interrupted request resumes from its last verified durable checkpoint.
Authentication failures, malformed requests and conflicts do not reveal
underlying source error details. This reference pull protocol does not
provide peer discovery, global freshness guarantees or multi-writer consensus.

#### 8.2.6 Read-only document recovery (reference API)

The package exports `./state-recovery`. The event log records content hashes,
not the document bytes needed to recover a vault. `buildRecoveryPlan` requires
a workspace ID, trusted observed checkpoint, workspace-aware signing-key
resolver, event store and explicit trusted baseline manifest (path and SHA-256
hash immediately before v2 genesis). An empty baseline is appropriate only
for a known empty initial workspace. The reference implementation verifies
the signed history and its stable head, rejects legacy prefixes and duplicate
event identities, and checks every document mutation's before-hash against
the reconstructed state. The result is a sorted path/hash manifest with the
verified head and a deterministic state hash. Standalone event envelopes do
not mutate document state. Unknown document mutations, unsafe paths and
portable filename collisions are rejected.

`resolveRecoveryContents` takes a trusted recovery plan and host-supplied
content resolver. Every final document must be available as bytes matching its
expected hash; otherwise the entire resolution fails. The plan hash detects
accidental changes, not malicious replacement of a trusted plan. Hosts must
protect the baseline, plan and content source and enforce their own access
policy. These APIs never modify a vault or execute external side effects.
They cannot recover missing bytes from hashes, account for unlogged writes,
or establish completeness beyond the trusted baseline and verified history.

#### 8.2.7 Durable recovery snapshots (reference API)

The package exports `./recovery-store` with `FileRecoveryStore(root,
{workspaceId, encryptionKey})`. The host supplies a dedicated, owner-controlled private
storage directory outside live vaults. The store keeps separate workspace
namespaces for blobs and snapshot manifests. Content is addressed by its
SHA-256 byte hash, deduplicated within the workspace, and checked again
when read. Existing objects are never overwritten. Publication uses an
exclusive link to a flushed temporary file, followed by directory sync;
the host must use a filesystem supporting these operations. A crash may
leave an unreferenced blob or temporary file, but the manifest is published
only after all its referenced content has been verified and stored.

`capture(plan, {resolveContent})` accepts a trusted recovery plan from
Section 8.2.6 and returns the workspace, checkpoint, state hash and document
count. `restore(stateHash)` requires an independently trusted snapshot
hash, checks the manifest and every referenced blob, and returns recovered
document bytes without writing to a vault. Identical snapshots are
idempotent; damaged objects or workspace mismatches fail closed.

The reference store requires a 32-byte recovery key by default. Objects use
AES-256-GCM with independent random 96-bit nonces, workspace/kind/hash-bound
AAD, HKDF-SHA256 purpose-separated keys and HMAC-SHA256 object names. Legacy
plaintext mode requires explicit `allowPlaintext: true`. `wrapRecoveryKey`
and `unwrapRecoveryKey` use an independently authenticated ML-KEM-1024 key,
HKDF-SHA256 with the SHA-256 digest of the canonical envelope transcript as
info, and AES-256-GCM. The full transcript is also authenticated as AAD.
Hosts own key provisioning, authorization, backup retention and independent
snapshot-hash protection. `restoreToDirectory` restores verified bytes to an
isolated new directory, not a live vault. The store captures only the
documents in its supplied verified plan; it does not automatically
capture every historical version, restore an application, or schedule
backups. Do not expose the storage directory to untrusted writers.

### 8.3 The Event Graph

Events relate to **non-adjacent** events: a feedback event refers to the completion
it rated, an investigation to the feedback that triggered it, a fix to the
investigation. These references form a causal **graph** over the flat log.

The graph is preserved without violating append-only because **edges point backward
only**: a new event records its `causation_id` parent; an existing event is never
mutated to record a child. The forward view (an event's children, a full saga tree)
is reconstructed by scanning — so the **event graph is a derived artifact** (§10),
disposable and rebuildable. Relationships are canonical (backward `event_id`
references stored in the log); the graph index is only a cache.

A **session** is not a separate primitive — it is a named, `correlation_id`-scoped
slice of the event graph: the saga tree of one coherent unit of work.

---

## 9. Validation & Repair

Validation is **deterministic**: identical input always yields an identical verdict.
It is a pure function of the document and the composed registry (§5.6).

A document is valid if and only if:

1. Its frontmatter parses (§4.5) to an object.
2. `type` resolves, bare or qualified, to a primitive in the registry.
3. Every universal field (§4.2) and every `required_fields` entry is present and
   non-empty. `null`, `""`, and `[]` count as empty.
4. Every `required_when` condition that holds has its fields present and non-empty.
5. Every present field with an `enums` entry takes allowed values only.
6. Every present field with a `patterns` entry matches it.
7. Every `references` field names a safe vault path to an existing document (unless
   `must_exist: false`) of an allowed type and portability. If a `hash_field` is
   declared, it equals the target's current content hash.
8. A `primitive` document also satisfies the §5.4 `primitive` meta-schema.

On top of the document rules, stage 4 (§6.3) rejects an envelope that would change
a document's `type`, change an `immutable_fields` value, rewrite an append-type
document, or delete one.

Hosts MUST NOT reject a document because of unknown frontmatter keys. Unknown keys
MUST be preserved to support agent scratchpads and forward compatibility with OKF
extensions.

On failure, the host MUST return structured **repair feedback** so an agent can
self-correct without guesswork:

```jsonc
{
  "repair": {
    "field_errors": [
      { "field": "name", "issue": "Missing required field 'name'." }
    ]
  }
}
```

A host MAY also emit non-blocking `warnings` (deprecated fields, low-confidence
content, a failed projection). Warnings MUST NOT block a commit.

---

## 10. Derived Artifacts

Hosts MAY maintain derived artifacts for performance: search indexes, embedding
indexes, graph indexes, the **event-graph index** (the forward/causal view of the
event log — see §8.3), routing logs, and relational **projections** of vault data.

All derived artifacts are **disposable**:

- They MUST be fully rebuildable from the vault alone.
- They MUST NOT be treated as source-of-truth for product meaning.
- Deleting them MUST NOT lose information — only force a rebuild.

A host that maintains projections MUST provide a means to (a) rebuild a projection
from a vault scan, and (b) detect and repair drift between a projection and the
vault.

### 10.1 Projection Manifest

A host SHOULD maintain a `MANIFEST.json` (or equivalent) in the derived-artifacts
directory declaring each projection as disposable and recording provenance:

```jsonc
{
  "type": "projection-manifest",
  "generated_at": "2026-05-30T06:35:00Z",
  "vault_hash": "sha256:abc123...",       // content hash of the vault at build time
  "projections": [
    { "file": "graph-index.jsonl",    "disposable": true },
    { "file": "memory-layers.jsonl",  "disposable": true },
    { "file": "embeddings.json",      "disposable": true }
  ],
  "rebuild_command": "<host-defined rebuild command>"
}
```

The `vault_hash` field enables **staleness detection**: if the current vault hash
differs from the manifest's hash, the projections are stale and SHOULD be rebuilt.
This supports **incremental compilation** — a host MAY skip recompilation when the
hash matches, avoiding redundant I/O on unchanged vaults.

---

## 11. The Semantic Layer

SSSS operates as two layers with deliberately opposite requirements. A conformant
host MUST keep them separate.

### 11.1 The Two Layers

**The deterministic layer** — the file format (§4), type registry (§5), Operation
Contract (§6), leases (§7), event log (§8), and validation (§9). It is exact and
reproducible: identical input yields an identical verdict. It is language-independent
*by construction*: its control vocabulary — every frontmatter **key** and every
enumerated **value** (`type`, `modality`, `status`, the primitive type names, …) —
consists of **stable symbolic identifiers**, never localized words. They are never
translated, exactly as a JSON key or an HTTP method is never translated. Only
natural-language *content* (§11.2) carries language. A host MUST NOT make this layer
fuzzy.

**The semantic layer** — retrieval, routing, deduplication, conflict detection, and
memory surfacing. It operates on **meaning**, not on shared surface tokens. This is
where natural-language content lives, and where SSSS becomes genuinely
language-independent. A host MUST NOT make this layer depend on lexical token overlap
alone.

### 11.2 Language Independence

Natural-language fields — `title`, `description`, document bodies, feedback comments —
MAY be authored in ANY language. The semantic layer MUST treat documents by meaning,
so a node authored in one language remains retrievable, routable, and
conflict-checkable against a query or node in any other. Implementations SHOULD use a
multilingual embedding model so that all languages share a single vector space.

### 11.3 The Embedding Index

The semantic layer is backed by an **embedding index** — a derived artifact (§10):
disposable, never source-of-truth, fully rebuildable from the vault.

- It MUST record the `embedding_model` and vector `dim` that produced it. Embeddings
  are not comparable across models; a model change REQUIRES a full reindex.
- A host MUST maintain exactly **one canonical embedding implementation**. Parallel
  or duplicate embedding systems (e.g. one in JSON format and another in JSONL)
  create consistency risks where a node is indexed in one but not the other.
- Retrieval SHOULD be **hybrid**: an exact/lexical pass (strong for slugs,
  identifiers, and code) fused with a dense semantic pass (strong for meaning and
  cross-lingual matches).

### 11.4 Provenance

So that outcomes can be attributed to their causes, append-type records (conversation
turns, run steps) SHOULD capture **provenance**: the set of primitives that produced
the record — e.g. the assistant, model, skills, and memory nodes in play. Provenance
is what lets a quality signal on an outcome propagate back to the primitives
responsible for it.

### 11.5 The `feedback` Block

Any document primitive MAY carry an OPTIONAL `feedback` frontmatter block — a
derived, language-neutral rollup of feedback signal:

```yaml
feedback:
  score: 0.82                      # 0..1, normalized
  positive: 14
  negative: 3
  samples: 17
  last_feedback: 2026-05-16T09:00:00Z
```

- Raw feedback MUST be recorded as `type: event` entries in the append-only event
  log (§8) — never written as raw events directly into a document's frontmatter.
- The `feedback` block is a **rollup** of those events, recomputed periodically — the
  same derived-cache pattern as `confidence`. It lives in the canonical file but is a
  deliberately-lagged projection of the log.
- The block MUST be language-neutral structured signal (scores, counts, polarity),
  never prose. Free-text feedback lives in the event payload and the embedding index.

### 11.6 Feedback as an Enhancement Layer

A host MAY use feedback to adjust `confidence`, routing weight, and to trigger
investigation of low-scored outcomes. Feedback is strictly an **enhancement** layer:
a host MUST remain fully functional with feedback collection disabled, and the
semantic layer MUST degrade gracefully to its other signals (access frequency, decay,
embedding similarity).

### 11.7 The `language_convention` Primitive

Because the control vocabulary is symbolic and never translated (§11.1), a workspace
that wishes to *present* itself in a given human language does so with data, not by
translating keys. The `language_convention` primitive (a `structural`, extension-owned
type) records a workspace's presentation conventions: its default
language/locale, formality, date and currency formatting, and terminology preferences.

It is `structural` and therefore travels in `template`/`sale` bundles (§5.5): a sold
business carries its voice and locale conventions, but never the operator's private
content. A host applies a `language_convention` as a **presentation overlay** at the
semantic/rendering layer; it MUST NOT alter the deterministic layer's symbolic keys or
enumerated values.

### 11.8 Workflow Runtime & Daemon Contract

SSSS defines the source of truth for workflow runtime behavior, but it does not
mandate one resident process manager. A host MAY use OS cron, systemd timers,
serverless schedules, webhooks, message queues, browser alarms, or an always-on
daemon to wake the runtime. Those systems are **wake-up mechanisms** only. They MUST
NOT become the canonical schedule, queue, or task history.

The canonical runtime sources are:

| Concern | Source of truth |
|---------|-----------------|
| Schedule and trigger meaning | `workflow` frontmatter `triggers[]`. |
| Submitted work | `task` documents. |
| Execution transcript | append-only `run` documents. |
| What happened | append-only event log (§8). |
| Claim/concurrency safety | leases (§7) plus deterministic idempotency keys (§6.4). |
| Dashboards, task queues, cursors | projections (§10), rebuildable from the vault and event log. |

A conformant daemon loop is:

1. **Scan** active `workflow` primitives whose `triggers[]` might fire.
2. **Evaluate** the trigger against wall-clock time, incoming event, webhook, file
   change, condition, or explicit manual invocation.
3. **Append** a `workflow_triggered` event via an `event` envelope.
4. **Instantiate** one `task` via an `operation` envelope.
5. **Claim** the task using a time-bound lease before execution.
6. **Create or append** a `run` record for execution steps.
7. **Patch** task status to `done` or `failed`, or to `pending` with retry metadata.
8. **Rebuild** derived task queues, run timelines, graph indexes, or UI projections
   as needed.

Every step that mutates vault state MUST use the Operation Contract (§6). A daemon
MUST NOT write task, run, cursor, or workflow files directly.

#### Trigger Types

Core trigger types are:

| Type | Fires when |
|------|------------|
| `manual` | A human, agent, or another workflow invokes it. |
| `cron` | A wall-clock cron expression reaches a scheduled instant. |
| `interval` | A fixed duration elapses after the previous scheduled instant. |
| `event` | A matching event-log entry appears. |
| `webhook` | A verified external request arrives. |
| `file_change` | A matching vault path is created, patched, or deleted. |
| `condition` | A host-defined predicate over vault/projection state becomes true. |

An `event` trigger selects canonical events (§8) with two optional fields on the
`trigger` primitive, evaluated as a pure function of the trigger and the event:

- `event_subject` is a glob over the event `subject`. `*` matches within one `/`
  segment and `**` matches across segments.
- `event_match` maps dotted event paths (for example `principal.kind`) to a literal
  or an array of allowed literals. Every entry MUST hold.

A trigger with neither field matches nothing. An event nobody matches is only
recorded. Work an event causes MUST carry the event's `event_id` as `causation_id`,
and its idempotency basis uses `event_id` in place of `scheduled_for`, so a replayed
event creates no second task and two events at the same instant create two.

An `assistant` MAY declare `owns`, a list of subject globs it is responsible for.
The owner of a subject is the assistant whose claim has the longest literal prefix.
Equal best claims are a conflict that a host MUST surface rather than resolve
silently. Ownership says who is responsible; a lease (§7) says who is acting now.

Trigger entries SHOULD use the fields documented in §5.4 `workflow`. Hosts MAY add
type-specific `x_` fields, but MUST preserve unknown fields when rewriting the
workflow document (§4.2).

#### Idempotency & Duplicate Daemons

The idempotency basis for runtime-created work is:

```text
workspace_id + workflow_id + trigger_id + scheduled_for
workspace_id + workflow_id + trigger_id + event_id        (event-driven work)
```

Two daemon ticks evaluating the same trigger for the same scheduled instant MUST
produce the same task idempotency key. Replaying the same envelope MUST NOT create a
second task. This rule is what lets an SSSS host run multiple scheduler processes
without a scheduler database becoming the source of truth.

For `event`, `webhook`, and `file_change` triggers, `scheduled_for` SHOULD be the
canonical event timestamp or the host's normalized receipt timestamp, and the task
SHOULD also record `trigger_event_id` when one exists.

#### Concurrency, Misfires & Retries

`misfire_policy` determines what happens when a daemon wakes after one or more missed
schedule instants:

| Policy | Meaning |
|--------|---------|
| `skip` | Do not create work for missed instants. |
| `run_once` | Create one task for the most recent missed instant. |
| `catch_up` | Create one task per missed instant, each with its own idempotency key. |

`concurrency` determines what happens when a trigger fires while earlier work from
the same workflow/trigger is still active:

| Policy | Meaning |
|--------|---------|
| `allow_parallel` | Create the new task regardless of active runs. |
| `skip_if_running` | Do not create a new task while a prior run is active. |
| `enqueue` | Create a pending task, but allow a worker to claim it only after prior work finishes. |
| `replace` | Cancel or fail the previous task/run before creating the replacement. |

Retries MUST be represented on the `task` and/or `run` (`attempts`,
`next_attempt_at`, `status: retrying`) and by events. A dead-letter outcome SHOULD be
represented as `status: failed` on the task and `status: dead_letter` on the final
run, plus an event explaining the terminal failure.

#### Runtime Helpers

The reference package exposes `@gregiteen/ssss-cli/runtime`, including deterministic helpers
for planning a workflow trigger into a `workflow_triggered` event envelope and a
task `operation` envelope. Hosts MAY implement their own daemon, but SHOULD pass the
runtime conformance checks to prove the same source-of-truth and idempotency rules.

### 11.9 Multilingual Semantic Runtime Contract

The semantic layer is a **derived projection** over validated vault documents. It
MUST be deterministic for the same vault bytes, registry set, adapter identity, and projection
options. It MUST NOT become a second source of truth.

Each projected record SHOULD expose a stable identity, source path and content hash,
primitive type, portability class, surface text, normalized search tokens, and graph
edges. Identity is resolved from `semantic_id`, then `resource`, then the source path.
Edges are derived from explicit `relations`, wiki links, and Markdown links. Hosts MAY
add embeddings or richer ranking, but the exact lexical/graph projection MUST remain
available as a dependency-free interoperability baseline.

The safe default projection contains only `structural` documents. It MUST exclude
`tenant_private` and `resource_bound` documents unless the caller explicitly enables
private indexing in an authorized context. Language selection MUST NOT widen scope or
implicitly disclose conversations, runs, tasks, credentials, customer data, or bound
resource values.

A host MAY inject a multilingual embedding adapter. Every enriched record MUST carry
the embedding model identity and vector dimension. Search SHOULD report lexical and
semantic evidence separately before computing a hybrid score.

A host MAY inject an LLM render adapter at presentation time. The render request MUST
carry an invariant-control block. Rendering MAY change natural-language title,
description, body, formatting, dates, and units, but MUST NOT change primitive IDs,
field IDs, enum codes, actions, permissions, paths, versions, hashes, or relations.
Canonical documents are authored once in any language; SSSS 0.9 neither requires nor
materializes translation documents or localized vault trees.

---

## 12. Conformance

Conformance is defined by a shared set of **fixtures** — canonical
request/response pairs for the Operation Contract. A host is conformant if, for
every fixture, it produces the expected response and status code.

Fixtures are distributed as a JSON document carrying:

- `operation_types` — the envelope-type schemas.
- `idempotency` — TTL and replay behavior.
- `validation_rules` — envelope and content rules.
- `runtime_contract` — trigger vocabulary and daemon idempotency rules (§11.8).
- registry-extension checks — schema shape, regex validity, symlink rejection, and
  core/sibling collision rejection.
- multilingual semantic checks — deterministic indexing, privacy defaults, graph
  edges, embedding provenance, cross-language retrieval, and invariant rendering
  (§11.9).
- `fixtures[]` — each with a `request`, an `expected_response`, and an
  OPTIONAL `expected_http_status`.
- `error_codes` — the canonical code table.

The conformance fixture set is the shared test contract between all SSSS
implementations. A host MUST NOT claim SSSS conformance without passing the current
fixture set, including each fixture's `expected_http_status` if it speaks HTTP
(§6.5). Beyond the fixtures:

- Hosts implementing workflow daemons SHOULD run the runtime checks exposed by
  `@gregiteen/ssss-cli/runtime` (§11.8).
- Hosts exposing semantic search or runtime rendering MUST pass the §11.9 checks.
- Hosts supplying their own adapters (§6.7) MUST pass the shared adapter
  contracts: VFS, event store, idempotency store, and lease store, including
  their multi-process races.
- Kernel implementations MUST pass the resource-lifecycle, error-code,
  append-only, capability, and frontmatter-subset checks.

The reference suite also checks **this document**: every example document in it
must validate, §5.1 must list every core primitive with its registry portability,
and the §6.5 table must match the reference error codes. A spec edit that breaks
an example fails the build, just like a code change would.

---

## 13. Naming Conventions

| Thing | Convention | Example |
|-------|-----------|---------|
| Memory / task slug | `kebab-case`, unique, matches filename | `prefer-atomic-writes` |
| Memory category | lowercase, matches directory | `patterns` |
| Skill name | `kebab-case`, matches directory | `deploy` |
| Canonical filename | `UPPERCASE.md` | `ASSISTANT.md` |
| VFS path | relative, no leading `/`, `/`-separated | `assistants/bot/ASSISTANT.md` |
| Conflict ID | `conflict-YYYY-MM-DD-NNN` | `conflict-2026-05-16-001` |
| Idempotency key | Opaque string; random UUID for ad-hoc requests, deterministic derivation for runtime work (§6.4, §11.8) | `runtime-run-3f9a…` |
| Timestamp | ISO 8601, `Z` suffix (UTC) | `2026-05-16T14:03:00Z` |

Slugs and names MAY contain non-ASCII Unicode letters so that non-Latin scripts are
first-class; they remain lowercase and hyphen-separated. A host MAY instead use an
opaque ID as the slug and keep the human-readable label in `title` / `name`.

---

## 14. Spec Versioning

This document is versioned independently of any host and of the conformance
fixture set.

- The spec version is stated in the document header (currently **v0.9**).
- Breaking changes to the file format, the type registry, or the Operation
  Contract increment the spec version.
- Until **v1.0**, any version MAY introduce breaking changes.
- A host SHOULD declare which spec version it targets.

---

## 15. Schema Evolution

SSSS is **self-describing and self-mutable**. The type registry (§5), the field
schemas, and the contract rules are themselves SSSS-governed data — not a frozen
external artifact. The protocol can evolve. But evolution is **governed**, never
ad-hoc, so the deterministic layer (§11.1) stays exact at every moment.

### 15.1 Plain-Language Proposals

A change to SSSS is proposed in **plain natural language**, in any language — e.g.
*"add an optional `priority` field to the task primitive."* A proposal is an ordinary
SSSS work item (a `task`); authoring one does NOT require writing formal schema
syntax by hand.

The host interprets the proposal **semantically** (§11), so a proposal written in any
language is understood identically. The plain-language text is the *authoring
interface* — it is not itself the schema.

### 15.2 The Governed Path

A proposal becomes part of SSSS only through a fixed pipeline:

1. **Interpret** — the plain-language proposal is resolved into a formal schema delta.
2. **Validate** — the delta is checked against the current spec for consistency
   (no contradiction; no existing REQUIRED field removed without a migration).
3. **Review** — acceptance is gated by human/admin approval and/or eval gates.
4. **Version** — on acceptance the spec version (§14) is incremented.
5. **Migrate** — a migration is recorded so existing vault data conforms to the new
   version.

### 15.3 Mutability Without Fuzziness

At any instant the *active* schema is a single, fixed, exact, versioned artifact —
validation never becomes fuzzy. Mutability happens **between** versions, through the
gate of §15.2. SSSS is therefore a *sequence of exact schemas*, not a fluid one. The
plain-language interface lowers the authoring barrier; the governed path preserves
the determinism the contract layer depends on.

---

## 16. The `.ucw` Bundle Format

A **bundle** is a single transportable file that packages a portion of a vault — its
files plus a manifest describing what they are and what they need to run. A bundle is
how an SSSS business or template is **backed up, shared, sold, and re-provisioned**. The
canonical container is `package.ucw.json` (a "universal containerized workspace"); a host
MAY additionally wrap it in a `.ucw` archive (the JSON plus any binary branding assets),
but the JSON document is the normative artifact and is self-contained.

A bundle is produced by an **export** (§17) under one of the export profiles of §5.5
(`backup | template | sale`). The profile a bundle was built under is recorded in its
manifest and governs which portability classes (§5.5) its files may contain. A conformant
exporter MUST NOT emit a `tenant_private` file into a `template` or `sale` bundle.

### 16.1 Structure

A bundle is a JSON object with three top-level members:

```jsonc
{
  "manifest": { /* §16.2 — what this bundle is and needs */ },
  "branding": { /* OPTIONAL — binary assets, base64 (logo, favicon, colors, fonts) */ },
  "files":    [ /* §16.4 — the SSSS files, in deterministic path order */ ]
}
```

`files` MUST be sorted by `path` (§16.3 order) so that two exports of the same vault state
are identical and content-hashable (§16.3, `provenance.content_hash`). The normative JSON Schema
(Draft 2020-12) for `.ucw` bundle containers is published in `schemas/bundle.schema.json` and
exportable via the CLI command `ssss schema bundle`.

### 16.2 The Manifest

The manifest is the bundle's contract. It declares the bundle's identity, the SSSS version
and extensions a host needs to consume it, the export profile, an inventory of what is
inside, the resources it must bind at provision time, and provenance.

| Field | Required | Meaning |
|-------|----------|---------|
| `name` | yes | Human name of the bundle. |
| `description` | yes | One-line summary. |
| `version` | yes | The bundle's own semver, independent of the spec. |
| `exported_at` | yes | ISO-8601 timestamp of export. |
| `ssss_core_version` | yes | The `registry/core.json` `spec_version` the bundle targets (e.g. `"0.9"`). A host MUST refuse a bundle whose core version it does not support. |
| `required_extensions` | yes | Array of extension registry ids the files rely on (e.g. `["acme"]`). Empty array if the bundle uses only core primitives. A host MUST refuse a bundle naming an extension it has not loaded. |
| `export_profile` | yes | `backup` \| `template` \| `sale` — the §5.5 profile this bundle was built under. Determines the allowed portability classes. |
| `primitive_inventory` | yes | Map of primitive `type` → count, over every file in the bundle (replaces the legacy hard-coded `categories`; it is registry-driven, so extension types appear automatically). |
| `provisioning` | yes | Array of provisioning steps (§17.2) — the ordered, declarative plan for binding this bundle into a live workspace. Empty for a pure `backup` that is restored in place. |
| `parameters` | no | Array of parameter definitions (§16.5) the importer must resolve (e.g. business name, domain). |
| `source_workspace_id` | no | Origin workspace; OMITTED or nulled in `template`/`sale` profiles (it is operator-identifying). |
| `dependencies` | no | `{ primitives, extensions, migrations, integrity }`: the sorted primitive types and extension ids the files use, the `migration` ids they carry, and `integrity: { content_hash, ssss_core_version }`. If present, `integrity.content_hash` MUST equal `provenance.content_hash`. |
| `file_count` | yes | Length of `files`; a cheap integrity check. |
| `provenance` | yes | `{ content_hash, exporter, signature? }` (§16.3). |

`primitive_inventory` supersedes the legacy fixed `categories` object and `provisioning`
supersedes its `capabilities` booleans: both are now open and registry-driven rather than a
closed enum, so a bundle full of extension primitives inventories and provisions them
without a spec change.

### 16.3 Provenance & Integrity

`provenance` makes a bundle verifiable and attributable:

- `content_hash` — `sha256:` followed by the lowercase hex SHA-256 of the UTF-8 bytes of
  the **canonical file serialization**, defined as:
  1. Take each file as `{ "path": …, "content": … }`, in that key order, dropping any
     other member (such as a cached `frontmatter`).
  2. Sort by `path`, comparing strings by UTF-16 code units. This equals byte order
     for ASCII paths.
  3. Serialize the array as JSON with no insignificant whitespace, escaping strings
     exactly as ECMAScript `JSON.stringify` does: `"`, `\`, and control characters
     are escaped, and all other characters, including non-ASCII, are emitted
     literally.

  An importer MUST recompute it and reject a bundle whose files do not match. This is
  what makes a bundle tamper-evident and what a marketplace lists against.
- `exporter` — an identifier for the tool/host that produced the bundle (`"@gregiteen/ssss-cli@0.9.3"`).
- `signature` — OPTIONAL detached signature over `content_hash` for a sold bundle, so a
  buyer can verify authorship. Unsigned bundles are valid; signing is a marketplace concern.

### 16.4 Files

Each entry of `files` is `{ path, content }`, where `content` is the full SSSS file text
(frontmatter + body, §4). A host MAY also carry a parsed `frontmatter` object for
convenience, but `content` is normative — on import the host re-parses `content`, so a
divergent cached `frontmatter` is ignored. Every file's resolved portability class (§5.5,
honoring `x_portability`) MUST be permitted by `export_profile`.

### 16.5 Parameters

`parameters` are the values an importer must supply to turn a template into a running
instance — the difference between "a festival in a box" and "*this* festival." The schema is
adopted verbatim from the legacy `WorkspaceTemplateVariableDefinition`:

| Field | Meaning |
|-------|---------|
| `key` | Stable identifier, referenced by provisioning steps and link rewriting. |
| `label` | Human prompt. |
| `type` | Value type (`string`, `boolean`, `surfaces`, …). |
| `scope` | Where the value applies (`workspace`, `automation`, `data`, …). |
| `source` | Who supplies it: `user` \| `llm` \| `graph` \| `system`. |
| `required` | Whether provisioning may proceed without it. |
| `defaultValue`, `options`, `dependsOn` | Optional default, enumerated choices, and dependency keys. |

A `sale`/`template` bundle declares its `resource_bound` requirements (§5.5) as `parameters`
of `source: user` or `source: system` — e.g. the phone number, domain, and mailbox a buyer
must bind. This is how the standard guarantees a sold business says exactly what real-world
resources it needs without shipping the seller's own.

#### 16.5.1 Frontmatter Parameter Binding (`x_bind`)

Values bind exclusively through **frontmatter**, never through free-text string substitution in Markdown body text. A template document declares frontmatter parameter bindings using the reserved `x_bind` mapping:

```yaml
x_bind:
  channel_id: support_channel_id
  notify_email: primary_admin_email
```

During `provisionBundle` (§17.1):
1. For each `field: parameter_key` entry in `x_bind`, the provisioner resolves the value from the supplied `parameters` dictionary, or the parameter's `defaultValue` if omitted.
2. If a parameter is `required: true` and has no supplied value or default, provisioning fails with `unresolved`.
3. The resolved value MUST match the parameter's declared `type` (`string`, `boolean`, `number`, etc.).
4. The target frontmatter field is assigned the resolved value, and the `x_bind` property is stripped from the provisioned output document.
5. In `template` and `sale` export profiles (§5.5), when `reduceResourceBoundFile()` strips sensitive infrastructure values from `resource.binds` (such as domain names or phone numbers), it automatically emits corresponding `x_bind` bindings targeting the synthesized resource requirement parameters.

---

## 17. The Provisioning Contract

Export, provision, and import are the three verbs that move a bundle (§16) between vaults.
They are specified to be **deterministic** and **idempotent** so that selling, cloning, and
restoring an SSSS business are reliable operations rather than bespoke migrations.

### 17.1 The Three Verbs

- **export(vault, profile) → bundle** — Walk the vault, filter by the §5.5 portability rules
  for `profile`, sort files by path, compute `provenance.content_hash`, and emit a §16
  bundle. Export is **pure**: the same vault state and profile yield a byte-identical bundle.
- **provision(bundle, parameters, target) → plan** — Resolve `parameters` (§16.5), bind the
  bundle's `resource_bound` requirements to real resources in `target`, and produce an
  ordered, replayable plan of Operation Contract envelopes (§6) plus resource bindings. A
  `dry_run` provision (mirroring §6 `dry_run`) validates and plans without committing.
- **import(plan, target)** — Replay the plan's envelopes through the target's engine (§6.3).
  Because each envelope carries an `idempotency_key`, a re-run is a safe no-op: import is
  idempotent.

### 17.2 Provisioning Steps & Binding Vocabulary

A manifest's `provisioning` array is an ordered list of steps. The step schema and its
controlled vocabularies are adopted from the legacy `WorkspaceProvisioningStep` and
`WorkspaceGraphEdge`:

A **step** is `{ id, label, system, mode, required, notes? }`:

- `system` — the subsystem the step acts on: `workspace | branding | email | phone |
  domains | accounts | deployments | marketplace | tabs | automation`.
- `mode` — the canonical **binding verb**: `existing` (bind to a resource the target
  already has), `provision` (allocate a new real resource — a domain, a phone number),
  `install` (add a dependency bundle), `generate` (synthesize content), `configure` (set
  values). `mode` is how a bundle distinguishes "needs a *new* phone number" from "route to
  the operator's existing line."

Dependency and resource relationships between primitives are expressed with the canonical
**edge relations**: `uses_brand | owns_domain | routes_calls_to | deploys_to | has_surface
| contains_page | installs_pack | authenticates_account | runs_workflow`. The
`resource_bound` primitives of §5.5 each declare which relation binds them (for example,
an extension's `domain` → `owns_domain`, `phone_number` → `routes_calls_to`, and
`integration_connection` → `connects_to`), so an importer knows exactly what real-world
binding each requires.

### 17.3 Determinism, Id-Remap & Link Integrity

When a bundle is provisioned into a target vault, identifiers (slugs, workspace ids,
cross-file links, and typed references) are **remapped** so the imported business is a fresh, self-consistent
instance rather than a clone aliasing the seller's ids.

Given a target `workspaceId` and optional `pathPrefix`:
1. **Deterministic ID Map:** Every source identifier or slug derives a deterministic target identifier:
   `newId = "<pathPrefix>-" + sha256(workspaceId + ":" + sourceId).slice(0, 12)`
2. **Path Prefixing:** Target file paths are placed under the path prefix:
   `targetPath = pathPrefix ? `${pathPrefix}/${sourcePath}` : sourcePath`
3. **Identifier Fields:** Frontmatter identifier fields (`slug`, `id`, `workflow_id`, `run_id`, `task_id`, `migration_id`) are mapped to their derived `newId`.
4. **Link Rewriting:** Body wiki-links `[[source-slug]]` and relative Markdown links `[title](source-path.md)` are rewritten to the target slug and target relative path.
5. **Registry-Declared Typed References (§9):** Frontmatter fields constrained by `references` (e.g. `asset.resource_ref`, `trigger.target_workflow`) that point to relative paths within the bundle MUST be rewritten to point to their remapped target paths under `pathPrefix`.
6. **Link & Reference Integrity:** Remapping MUST preserve link integrity: every internal `[[link]]`, relative markdown link, and typed frontmatter reference that resolved in the source bundle MUST resolve to the remapped target after import. An importer that cannot resolve a link or reference MUST fail the provision (`danglingLinks`) rather than emit a dangling reference.

### 17.4 Composition & Upgrade

- **Composition** — a bundle MAY depend on other bundles. A dependency carries an
  `installMode` of `optional | recommended | required` (adopted from the legacy
  `WorkspaceMarketplaceRecommendation`). `provision` installs `required` dependencies before
  the bundle itself; `optional`/`recommended` are surfaced to the operator.
- **Upgrade** — moving an installed bundle from one version to the next is performed
  through a `migration` primitive (§5.4) plus **structural-only** `patch` envelopes (§6.2). An upgrade MUST NOT touch `tenant_private` data: it rewrites the
  structural model, never the operator's private records. This is what lets a sold business
  receive standard updates without the vendor reaching into customer data.

---

## Appendix A — Reserved Frontmatter Keys

The following frontmatter keys are reserved by this spec across all primitives and
MUST NOT be repurposed by hosts:

- Universal (§4.2): `type`, `title`, `description`, `timestamp`.
- Semantic (§4.2, §11): `semantic_id`, `relations`, `language`, `resource`, `tags`,
  `aliases`, `feedback`, `confidence`.
- Lifecycle: `slug`, `schema_version`, `status`.
- Portability (§5.5): `x_portability`.
- Parameter Binding (§16.5): `x_bind`.

The patch key `__body__` (§6.2) is reserved and can never be a frontmatter key.

Hosts adding their own frontmatter fields SHOULD prefix them `x_` to remain
forward-compatible with future spec revisions.

---

*SSSS is a portable standard. This specification is the ground truth; every SSSS
implementation is a conformant consumer of it. To learn how a specific product
implements SSSS, read that product's `SKILL.md`, not this file.*

## Experimental action authorization v1

The action-authorization module is an opt-in reference contract, separate from verification receipts, which attest a verifier result rather than authorize an action. An action intent is a fixed-position, domain-separated JSON array of schema version, principal ID/kind, workspace, tool and opaque normalized target IDs, normalized argument digest, before/after state digests, policy and tool digests, effect category and impact category. IDs use restricted ASCII; digests are lowercase `sha256:` prefixed hex. The host independently determines the actual action, impact, scope and normalized bytes; never infer those from an untrusted grant. No arbitrary JSON argument canonicalizer is specified by this contract.

The ML-DSA-87 grant binds the intent digest, single-use nonce, authority/key IDs and integer millisecond issuance/expiration. High-impact actions additionally require a different authority, key ID and independently pinned public key to sign a separate domain binding the exact signed grant digest. Trusted current key pins, revocations, time and stop state are supplied independently. Missing trust, stale grants, signature mismatch and policy/intent mismatch fail closed. Cryptographic separation is not proof of organizational independence; hosts must enforce separate administration.

`createReferenceActionBroker` is a single-target process-local fixture: it compares independently configured scope, current state digest and nonce, then synchronously advances its in-memory state digest and consumes the nonce. It rejects clock rollback, replay, expired or revoked grants and a halted broker. It never executes real tools, files, processes, network requests or external effects. `external_non_atomic` is explicitly unsupported rather than incorrectly claimed atomic. No durable replay state, multi-process CAS, independent stop transport, key rotation or production complete mediation is implied. A production adapter must provide durable transactional nonce consumption and precondition enforcement, independently controlled halt, bounded clocks and recovery, and explicit ambiguous external-effect outcomes. The host owns normalized byte interpretation, state transitions and isolation. All examples and tests use synthetic keys and state digests.

### Independent action authorization wire verification

The portable `schemas/action-authorization.schema.json` defines separate intent, grant and approval shapes. Structural validity is not authorization. `npm run test:action-authorization-corpus` generates 100 accepted and 100 denied synthetic vectors, validates the shapes and compares JavaScript with independent Python encoding, validation and OpenSSL signature checks. Both use OpenSSL cryptography, so this is independent protocol verification, not independent cryptographic implementations. The corpus checks wire acceptance only, not real effects or durable broker replay. The release prepublish gate requires all 200 cases to agree.


### Experimental witnessed action journal

`createJournalActionBroker` extends the reference with a dedicated post-quantum signed event journal for state digests only. The host MUST exclusively own the event store, common broker lock, trusted signing-key resolver, clock, control state and independently administered witness. Each record binds the broker configuration digest, nonce, exact signed grant digest, before/after state digests and committed time. Replay MUST verify every signed record and exact witness head, or explicit genesis, before accepting a transaction. The lock spans replay, append, witness compare-and-set and readback. A failed acknowledgement after append yields `journal_outcome_unknown`; a subsequent open MUST reject an unanchored suffix and MUST NOT adopt it automatically. If the witness advanced before an interrupted acknowledgement, replay rejects reuse of that nonce. Synthetic separate-process tests cover concurrent commits and termination before and after witness advancement. The fixture witness is not a deployed durable authority; power loss, witness rollback, actual resource effects, independent halt transport and clock rollback across denied requests remain separate host requirements. The authorization wire contract is unchanged.


Journal replay verifies records incrementally without retaining their signed payloads. Exact duplicate event-ID and nonce detection retains identifier sets, so memory still grows linearly with record count, and verification remains linear per transaction. The optional trusted-host `maxReplayRecords` positive integer bounds replay record count; the default is unlimited. A full journal denies new writes before append (`journal_capacity`); a history exceeding the configured capacity or a suffix beyond the witness head denies verification. The capacity is operational policy, not a wire-format change or a retention/deletion mechanism.


The experimental sparse nonce commitment functions `actionNonceEmptyRoot`, `verifyActionNonceProof` and `insertActionNonce` operate on a 384-bit SHA-384 path and 384 leaf-to-root sibling commitments (`sha384:` plus 96 lowercase hex digits). Domain bytes distinguish empty leaf (0), occupied leaf (1 followed by path key), branch (2 followed by left/right digests), and path key (3 followed by the restricted ASCII nonce). A successful absence proof computes the next root without enumerating consumed nonces. Membership, wrong-root, replay and malformed-proof checks are independently tested against a synthetic tree builder. A root MUST be independently authenticated and bound to the journal configuration and exact checkpoint; an untrusted root proves nothing. The opt-in `nonceProof` journal mode uses a distinct configuration domain and includes the insertion proof and new nonce root in each signed event. Witness compare-and-set anchors the entire event, including the root, and replay independently verifies every root transition. The proof source is host supplied; stale or invalid proofs deny before append. Current time and authorization controls are sampled after asynchronous proof acquisition. Full canonical replay and exact duplicate checks remain mandatory: persistent efficient proof storage, checkpoint acceleration, independently durable witness deployment and atomic real resource effects are not provided. Existing non-indexed journals remain in their original domain; switching modes requires a separate migration contract. The grant/approval wire format is unchanged.


`openActionNonceStore(file)` provides a durable derived content-addressed SQLite proof index using the Node built-in SQLite API. Branches are keyed by their SHA-384 commitment and checked on every traversed path; missing/corrupt nodes fail closed. `proof(root, nonce)` proves membership or absence at a supplied root, `stage(root, nonce, siblings)` atomically persists the new path after validating absence, and `prepare({root, nonce})` is the journal proof-provider adapter. SQLite transactions use WAL and FULL synchronous mode. There is no authoritative current-root row: the verified journal and independent witness alone select the root. Staged but unwitnessed nodes cannot advance it. A fresh index may be reconstructed by applying insertion proofs from an independently verified signed history. No automatic garbage collection, migration or power-loss certification is implied; full journal replay remains required.


`openActionJournalWitness(file, {workspaceId, initialize})` is a host-owned durable checkpoint CAS adapter. Genesis creation requires explicit initialization of a new regular file (exclusive creation, mode 0600); missing, empty, incompatible and symlink paths do not silently reset existing history. Updates require the exact current checkpoint and a next sequence one higher, and are committed using SQLite WAL/FULL transactions. Reopening preserves the checkpoint, and the indexed journal checks it against the full signed history. The adapter relies on a protected host storage directory; it does not authenticate remote clients, validate event contents independently, or defend against an administrator rolling back both witness and journal. Independent production deployment, witnessed prefix acceleration, and power-loss certification remain outstanding. Node v24 SQLite API: https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html.


`createVerifiedActionJournalWitness({witness,store,workspaceId,resolveKey})` adds witness-side verification using a trusted read-only event source and independently configured ML-DSA-87 key resolver. Before CAS it requires the exact prior head, verified prior checkpoint prefix, consecutive next sequence, exact signed next head, and a fully signed non-legacy history. Arbitrary claims and unavailable keys deny. This verifies the chain, not action semantics or remote identity; independent administration and authenticated transport remain required. The durable index and witness also pass separate-process concurrency and kill/restart tests before and after witness advancement. Tests use synthetic keys and disposable files, not production resources.

### Experimental authenticated checkpoint witness

The reference implementation exposes `createCheckpointWitnessService`, `createCheckpointWitnessClient`, and `createWitnessedEventCommit` from `@gregiteen/ssss-cli/checkpoint-witness`. A witness host MUST independently verify the original ML-DSA-87 signed event in a replica-only archive, require the exact prior durable checkpoint, accept only one consecutive event per compare-and-set, and verify the durable head before returning a receipt. The receipt is a signature over the UTF-8 JSON array ["ssss-checkpoint-witness-v1", workspaceId, nonce, action, previous, next, head, pin]. Each checkpoint is null or [sequence, eventHash]. The nonce is 32 random bytes represented as 64 lowercase hexadecimal digits; the pin is the SHA-256 digest of the independently trusted ML-DSA-87 public key SPKI DER prefixed by sha256:. The client MUST verify the exact challenge, operation, prior and proposed checkpoints, workspace, pinned signature and monotonic head. The host MUST supply literal workspace-specific read/advance authorization, exclusive ownership of replica and CAS writes, and separate administrative key custody. A lost acknowledgment or local/witness divergence MUST NOT automatically adopt an unwitnessed suffix or replay an uncertain effect. A separately authenticated recovery procedure is required.

The optional `@gregiteen/ssss-cli/checkpoint-witness-http` adapter supplies bounded JSON POST /v1/witness/checkpoint, explicit CA trust, TLS 1.3 with X25519MLKEM768 and ML-DSA-87, and host-supplied authentication and workspace routing. Transport authentication does not replace signed receipt verification. The native commit wrapper returns a mutation result only after independently acknowledged exact event and readback. These are experimental reference host interfaces, not a deployed authority or a claim of resistance to rollback by a compromised witness administrator.

### Portable threat model, assurance levels, and strict-profile writer boundary

The reference security model treats model outputs, agent processes, retrieved memories, tool results, and untrusted subprocess payloads as data rather than authority. Four non-substitutable assurance classes apply across host integrations:

1. **Schema and structural validity** — deterministic frontmatter, primitive registry, path containment, and wire-envelope checks. Structural validity never confers permission to execute or mutate.
2. **Authenticated principal and capability authorization** — host-verified principal identity, explicit workspace membership, capability policy floors, assurance step-up, and human confirmation where required. `createEngine({ strictProfile: true, verifyPrincipal, eventSigning })` requires a host `verifyPrincipal` callback and post-quantum `ML-DSA-87` event signing at construction, disables legacy `system`/`admin` role wildcards and implicit `system` capability bypass, and enforces post-quantum event chains.
3. **Witnessed journal and effect mediation** — single-use nonces, precondition compare-and-set, external halt controls, and independently witnessed post-quantum checkpoints for bounded effect adapters. Complete mediation of OS filesystems, child processes, credentials, and network egress belongs to the host isolation layer rather than an in-process JavaScript library.
4. **Semantic and verifier evidence** — replayable checker receipts and independent evaluation records. Neither deterministic schema checks nor cryptographic signatures eliminate semantic backdoors in otherwise well-formed content or code; hosts must combine structural mediation with review, testing, and independent observation.

Within the reference package, direct filesystem and built-in SQLite mutations in `src/` are restricted to `APPROVED_REFERENCE_WRITER_FILES` exported from `@gregiteen/ssss-cli/guard` and audited by `detectDirectWrites(root, { strict: true })`.
