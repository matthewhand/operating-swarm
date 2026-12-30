# Unified memory control plane — source-only contract (2026-11-01)

**Status:** source-only prototype. **NO-GO for integration, production, MemT inference,
or GetZep CE activation.** No blueprint, Django view, runtime memory factory,
Docker Compose service or dependency is changed by this branch.

## Architecture

One server-identity-scoped coordinator brokers two non-interchangeable capabilities:

- **RetrievalMemory:** scoped text retrieval, idempotent writes and confirmed
  record deletion. Existing synchronous BaseMemory.add/search and
  get_memory_backend() factory remain unchanged. The optional
  LegacyRetrievalAdapter is read-only and passes a length-prefixed
  tenant/principal/project/conversation/agent namespace as legacy user_id.
  It does NOT assert provider isolation, idempotent writes or deletion.
  Do not activate it without provider-level namespace verification.
- **NativeSessionMemory:** provider session, generation, transaction commit,
  explicit recovery, snapshot, restore, snapshot deletion and reset.
  No native operation is routed through a text search function.
  The actual MemT HTTP/token protocol is NOT implemented here.

The new modules swarm.memory.contracts and swarm.memory.coordinator are
deliberately not imported by the existing factory or runtime integration.

## Security boundary

MemoryCoordinator requires an injected trusted server-side
IdentityResolver.resolve(trusted_context) producing VerifiedIdentity.
The opt-in DjangoMemoryIdentityResolver described below is now available, but
is not wired into production. There is no identity fallback, anonymous mode or
accepted client-provided MemoryScope. Real integration MUST obtain
tenant/principal/project/conversation/agent authorization from
trusted Django/session/token/seat logic including authoritative project
membership; reject caller-supplied identity. VerifiedIdentity is
NOT a cryptographic token. Coordinator tests use an in-memory fake resolver;
additional resolver tests exercise Django authentication in an isolated test DB,
and synthetic HTTP seam tests exercise DRF parsing. Neither is production
entrypoint acceptance.

Each operation revalidates identity. Every retrieval MemoryHit must
match the authorized scope. Writes require an advertised idempotent
capability, matching receipt and unique key. Deletion requires a
matching acknowledged receipt. No remote-to-local fallback.

Native handles are opaque random process-local tokens, separate from
provider session IDs. Each operation re-resolves identity and verifies
the binding. Backend session ID/epoch reuse is rejected for active
sessions. Models require an explicit allowlist. Provider snapshot ID
reuse is rejected. Restore requires a recorded same-scope snapshot
with compatible allowed model. The coordinator reserves a transaction ID
before invoking the provider and rejects overlapping commits or recovery
for the same session. Cancellation, an invalid acknowledgement or any
provider failure leaves the write uncertain until explicit recovery.
Even after recovery, a dispatched transaction ID cannot be retried through
this process-local session. Uncertain resets also block further use until
reconciled.

**Important limits:** the original coordinator registry is in-memory only.
The later opt-in SQLite control registry is described below. Production requires
durable encrypted ownership mappings and crash-safe idempotency receipts
before restart/snapshot restoration or multi-worker deployment.
Provider capability claims and model/epoch compatibility require
actual protocol verification. This prototype is not such proof.

## Persistence, deletion and error semantics

reset_native rejects a scope with coordinator-known snapshots until
they are deleted with provider-confirmed acknowledgement. This is
NOT evidence of secure erasure of backend backups, orphaned
snapshots or user data outside the process. There is no complete
tenant-wide retention/deletion capability; do not advertise one.

ProviderUnavailable sanitizes unexpected backend errors rather than
returning potentially sensitive provider URLs/tokens. Other typed
errors include AuthenticationRequired, AccessDenied, CapabilityUnavailable,
MemoryConflict, UncertainCommit, and InvalidProviderResponse.
No error implicitly switches storage providers. Transport timeouts,
cancellation and backend-specific logging require further integration.

## MemT-1.0 mapping — future integration, not implemented

The upstream inference/README.md specifies GET /memt/identity and
GET /memt/capabilities, POST /memt/control for session leases and
transactions, and POST /generate with a MemT RID for native memory.
A driver must own fresh RID nonces, epochs, lease acquisition/renewal,
begin/publish/abort, inspect/recover, and scoped export/import of
memt-memory-v1 safetensors snapshots. Refuse mismatched model,
configuration, tokenizer, snapshot formats or unauthorized access.

**License gate:** MemT software is PolyForm Noncommercial 1.0.0;
model assets have separate terms. Licensing and NVIDIA CUDA/SGLang
feasibility must be assessed before a pilot.

## Legacy and GetZep disposition

- BaseMemory and get_memory_backend() remain unchanged; blueprint
  default user IDs and swallowed storage errors are NOT suitable
  as the new authentication/failure contract.
- Django MemoryService still uses a separate principal resolver,
  GlobalMemory/ProjectMemory models and unverified legacy Zep
  HTTP routes. Local record deletion does not prove remote erasure.
- GetZep private PR #2635, head
  cdc198482239360fc4b9c1f4fa03266ef5a1759d, remains
  OPEN / NO-GO: native memory CRUD, authorized internal network
  co-membership and legacy service compatibility remain unverified.
- Neither MemT nor GetZep driver is registered or activated.

## Rollout gates

1. Source-only bounded tests for spoofing, scopes, capabilities, receipts,
   uncertain writes, model/session/snapshot ownership and legacy behavior.
2. Actual server identity resolver with Django auth/seat/delegation,
   project membership, anonymous and spoofed user_id adversarial tests.
3. Durable transaction/receipt registry, snapshot retention,
   backup restoration, multi-worker recovery and verified whole-scope erasure.
4. Real provider protocol, privacy/network isolation, licenses and
   hardware feasibility, with separate authorization for live probes.
5. Explicit service/deployment/migration/rollback approval and
   reproducible acceptance tests; no inference or hosted CI as part
   of this source-only branch.

The operator waived independent reviews for this development session
but not substantive security, persistence or deployment gates.

## 2026-11-01 Django-authenticated MemoryScope resolver (source-only)

The opt-in DjangoMemoryIdentityResolver uses **actual project authentication
and authorization code**, but no live endpoint or factory calls it yet.

* StaticTokenAuthentication rechecks credentials against Django settings;
  identity is derived using token_principal() only on an accepted token.
  django.contrib.auth.get_user() rechecks server-backed session identity,
  including inactive users; a mutable request.auth or request.user attribute
  without a valid session/credential does not establish identity. Ambiguous
  session and token identities are refused. Memory is disabled outright when
  ENABLE_API_AUTH is not true.
* An explicit **server-controlled** SWARM_MEMORY_TENANT_ID is mandatory.
  This represents a deployment tenant namespace: the repository does **not**
  implement cross-tenant organization/membership records or verification.
  General multi-tenant deployment remains NO-GO.
* For the existing API seat only, grant_for(principal) must authorize
  global memory or a canonical project. Project access requires both a
  configured/DB local memory grant and _section_project_matches against
  the same principal's server-stored API-seat section. Raw caller-supplied
  principal/tenant/user_id selector keys are explicitly rejected. All
  authorize/read errors deny rather than substituting a default principal.
* Conversation scoping requires an authenticated Django session user and
  an existing untrashed/unpurged ChatConversation record with matching
  student_id and API-seat agent ID. Static tokens are not automatically
  allowed to impersonate Django chat conversation owners.
* Delegation is **DENIED by default**. The existing DelegationLeg store
  lacks authenticated principal ownership, so it cannot be used as a
  verifier. Future delegation support requires an independent trusted
  TrustedDelegationVerifier with owner, seat, project, parent-conversation,
  agent, revocation and liveness checks; this interface alone is not proof
  that an arbitrary verifier is safe. Until such an implementation and
  separate tests exist, do not enable delegated memory.
* Scope creation is still not wired into the production HTTP routes,
  BaseMemory factory, model inference or GetZep. The module adds no
  migrations, services, external connections or package dependencies.

Bounded acceptance uses real Django ORM session/grant/conversation objects
in pytest's ephemeral test database, synthetic fixture identities and
socket/DNS-denied tests. This tests the resolver's behavior; it does **not**
authorize production runtime activation.

**Remaining substantive NO-GO gates:** authenticated entrypoint integration
(including middleware, CSRF, DRF parser and project/tenant sources), a
production-grade tenant-membership and delegation authorization system,
durable native session/snapshot ownership, retention/deletion receipts,
crash/multiworker recovery, and verified MemT/GetZep provider contracts.
Independent reviews were waived for this session only; no independent ACCEPT
is claimed.

## 2026-11-01 SQLite control-metadata durability milestone

New **source-only, opt-in** SQLiteNativeOwnership is independent of the
existing MemoryCoordinator in-memory registry. It does not replace the
blueprint factory, HTTP routes or GetZep/MemT adapters. It implements a
durable ownership and side-effect intent contract to evaluate before
production integration. It stores only *control metadata*:
server-derived tenant/principal/project/conversation/agent scope, provider
session ID + epoch + model, snapshot IDs, SHA256 payload digests,
transaction IDs, state transitions, and salted-independent random
token SHA256 hashes. **No memory content, conversation turns, weights,
snapshot bytes, credentials or remote calls** are stored or performed.

The store reuses MemoryCoordinator's trusted-server scope resolution on
every operation. Opaque random session/snapshot tokens are only issued
internally, stored as hashes, and never substituted for provider IDs.
The SQLite file and its existing parent directory must be private
(0600 file and no group/other permissions on the directory).
Database path symlinks and a changed file inode are rejected for each
existing store instance (not a race-free descriptor-opening guarantee).
SQLite uses BEGIN IMMEDIATE per
operation, short critical sections, foreign keys and a busy timeout.
Separate per-operation connections allow distinct worker instances
to observe the same state. No live model provider operations occur
inside SQLite transactions.

**Transaction lifecycle:**

1. register_session persists an authorized model/session/epoch with a
   global unique constraint. A session ID+epoch cannot be reused across
   principals, even after tombstone.
2. begin_commit atomically writes a *pending* intent and marks the
   session *uncertain* before a trusted adapter would invoke the remote
   provider. A process crash or timeout leaves the state blocked.
3. Duplicate pending requests cannot replay. A duplicate completed
   transaction with the identical SHA256 payload digest yields
   already_committed; a different digest, aborted ID or conflicting
   transaction is refused.
4. reconcile_commit requires a provider-specific, independently
   verified CommitReceipt matching session and transaction and a trusted
   committed/aborted outcome. The registry itself CANNOT verify that
   this claimed outcome is true. **Never expose reconciliation or
   acknowledgement functions to client-supplied HTTP data.**
5. Snapshot creation requires matching session scope/model. Snapshot
   deletion and session reset are two-phase operations. After a delete
   begins, other workers cannot read/retry it; only confirmed provider
   acknowledgement creates a permanent local tombstone. Session reset
   is refused while any linked snapshot is not confirmed deleted.
6. Permanent tombstones and uniqueness constraints block provider ID
   re-use across scopes after reset/deletion.

Tests exercise isolated file-backed SQLite with no production database,
multiple independent store instances, competing worker transactions, a
separate Python interpreter/process restart, scope and project isolation,
stale/forged tokens, token-redaction, revocation, uncertain writes,
snapshot deletion and reset. An additional test uses the real opt-in
DjangoMemoryIdentityResolver with synthetic authenticated API token
and local-memory grant, in an isolated Django test database.

**Critical limits / promotion NO-GO:**

- This source-only store does not integrate into the existing in-memory
  MemoryCoordinator paths, the running Django application or provider
  adapter; a future explicit opt-in wiring and end-to-end authorization
  acceptance is mandatory.
- SQLite contains identifiable ownership metadata **unencrypted at
  rest** and the prototype does not solve backup/retention policies,
  filesystem race-resistant descriptor opening, corruption repair,
  distributed locking, or multi-host databases. Source file permissions
  alone are not a production privacy/retention ACCEPT.
- The caller must supply a genuinely trusted live provider adapter that
  proves receipts, lease ownership, epoch, commit outcome, reset/snapshot
  erase, retention and crash reconciliation. These booleans and receipt
  objects are *not* cryptographic evidence if supplied by a client.
- The store deliberately preserves tombstones indefinitely for replay
  isolation; that is incompatible with unqualified global data-erasure
  claims until a separately verified tombstone/anonymization strategy
  and remote snapshot/backup deletion contract exist.
- MemT-1.0 and GetZep CE remain unimplemented/disabled. GetZep PR #2635
  remains independently OPEN/NO-GO; unified memory PR #2638 stays DRAFT
  and **NO-GO to merge** pending full security, durability, privacy,
  compatibility, and authorization gates.

This milestone is reproducible with fake identities/providers and
bounded offline tests; it authorizes no inference, hosted CI, package
installations or service/database migrations.

## 2026-11-01 trusted native receipt proof — source-only fake transport

A new **opt-in and disconnected** TrustedNativeReconciler wraps the
SQLiteNativeOwnership registry. No production runtime, Django URL,
MemoryCoordinator factory or model/provider integration imports or
instantiates this driver. It uses a fake TrustedNativeTransport Protocol:
lease, submit and inspect. These are NOT actual MemT or GetZep endpoints.

A separate HMACProofVerifier authenticates a versioned, canonical,
domain-separated SignedProviderProof against an explicitly trusted
provider ID and a strong server-controlled verification key. Tests
generate ephemeral synthetic keys, and the fake provider independently
signs its own outcomes. **This does not establish that MemT, GetZep or
any production provider signs receipts or offers a matching API.**
The verifier/transport must be constructed in a privileged server-only
composition root; never pass client-controlled signers, callbacks,
proof keys or opaque tokens as authority.

Every accepted proof is bound to:
- explicit provider identity;
- authenticated MemoryScope SHA256 digest (tenant, principal,
  project, conversation and agent);
- provider session ID, model identity and server epoch;
- exclusive provider lease ID;
- transaction identifier, SHA256 payload digest and committed/aborted
  outcome where relevant;
- an authenticated, domain-separated HMAC-SHA256 over all those fields.

### Crash-consistent write and reconciliation sequence

1. The coordinator resolves the authenticated scope and obtains a
   signed provider lease proof for the exact session/epoch/model.
2. SQLiteNativeOwnership.begin_commit writes a **pending transaction
   intent and the original lease_id** in one SQLite transaction before
   any future remote side effect. This additive field is specific to
   this source-only schema; **no migration of existing production DBs**
   is performed or authorised.
3. Only then may TrustedNativeTransport.submit send a fake write with
   the fenced lease. A missing response, provider exception or invalid
   proof leaves the session blocked as uncertain; no automatic retry.
4. If the signed receipt matches every identity, original lease,
   transaction, digest and outcome, only the privileged driver invokes
   the older SQLite reconcile_commit acknowledgement method.
5. After worker/process restart, the driver reads the original
   persisted transaction and digest using the same verified scope.
   It requests a fresh signed lease and explicitly rejects any change
   to the original lease or epoch. It then *inspects*, never resends,
   and accepts only an independently signed committed/aborted result.
6. A completed transaction with the same digest is idempotently
   recognized without a new provider send; pending, unknown,
   tampered, cross-scope, wrong-signer and aborted transaction IDs
   cannot be replayed.

The first adversarial run identified a dangerous ambiguity: a provider
could sign an old outcome using a new lease. That finding was
remediated by persisting the **original lease ID** and enforcing exact
equality on recovery. A legacy pending transaction without an original
lease binding cannot be trusted through the new reconciler.

### No-go limitations that cannot be waived by fake tests

- The existing low-level SQLite registry retains privileged
  reconcile_commit, confirm_snapshot_deleted and confirm_reset
  entrypoints with receipt/boolean arguments for source compatibility.
  **They must never be exposed as public APIs**. This fake adapter
  verifies only write receipts; snapshot erasure and reset still lack
  provider-signed proof. Their existing Boolean acknowledgements are
  not cryptographic evidence of physical deletion.
- Real provider-side lease ownership, expiration, fencing at the point
  of commit, epoch rollover, inspect/recover semantics, signing-key
  custody/rotation, and authenticated transport are NOT implemented
  or verified. HMAC here is a synthetic contract and not a proposed
  default production credential or protocol.
- SQLite ownership metadata remains unencrypted, and file/backup
  retention, secure deletion, schema evolution, multi-host durability,
  atomic lease renewal and untrusted cross-process IPC are not solved.
- The fake transport stores synthetic provider outcomes in memory and
  the subprocess tests recreate verifiable synthetic evidence from
  test-only state. This does not prove a real provider survives its
  own restart, nor that its returned outcomes are truthful.
- A separate authorized integration, threat model and actual
  provider protocol acceptance must pass before connecting a real
  memory system or merging draft PR #2638. GetZep PR #2635 remains
  independently open and NO-GO.

Bounded offline tests cover tampering each proof field, wrong-signing
keys/provider, revoked/rotated leases, epochs, uncertain write
recovery across new store instances and an independent Python
process, competing workers, cross-scope and revoked identities,
unknown provider outcomes and legacy unbound pending intent. These
are run with outbound socket and DNS calls blocked.

## 2026-11-01 synthetic signed snapshot deletion and session reset

**Source-only; no runtime activation or verified upstream contract.** The
opt-in `TrustedErasureReconciler` models a separate privileged fake-provider
lease, delete_snapshot, inspect_snapshot_delete, reset_session and inspect_reset
transport. None are asserted to be actual MemT/GetZep methods. A
`SignedProviderProof` now includes a domain-separated erasure operation
kind and, for snapshot deletion, the exact provider snapshot ID and format.
The existing verifier checks HMAC-SHA256, provider identity, authenticated
scope digest, native session/model/epoch, exclusive lease, the operation kind
and deletion/reset outcome. Tests use only synthetic signer keys.

`SQLiteNativeOwnership` adds nullable `deletion_lease_id` and
`reset_lease_id` columns to its **source-only SQLite schema**.
The trusted adapter verifies a signed current lease before durably marking
the operation deleting/resetting, recording the original lease in the same
transaction. Only then may it send one fake side-effect. Missing or forged
receipts leave the durable operation uncertain. A new worker or restarted
process calls *inspect* and never repeats the delete/reset side-effect;
recovery requires the **original** lease and epoch, unchanged model/session,
the same server-authenticated scope and a matching signed outcome.

Snapshot deletion is bound to the snapshot's actual registered owning
session, not to a client-supplied session ID. Reset remains blocked while
any associated snapshot is not confirmed deleted. Confirmed local deletion
and reset remain tombstoned to prevent duplicate operations and cross-tenant
provider ID reuse. Historical unpinned deletion/reset intents cannot
be promoted by the new trusted wrapper.

**Outstanding hard NO-GO gates**:

- The signing proof and provider inspection protocol are synthetic. No
  real native provider's signing authority, lease fencing, recovery API,
  key custody/rotation, deletion semantics or privacy guarantees are proven.
- Low-level registry methods `confirm_snapshot_deleted`,
  `confirm_reset` and `reconcile_commit` still accept trusted-server
  booleans/receipts for backward source compatibility. They MUST NOT be
  exposed to user requests; the new wrapper is not a security sandbox
  around a compromised caller with direct registry access.
- Signed acknowledgement proves only what the fake provider claims.
  It does NOT prove physical erasure, deletion from archives/backups,
  compliance with retention policy, or eradication of model-native memories.
- New SQLite columns have no live migration. This change is not
  compatible with an already-initialized old-schema DB unless a separate,
  controlled migration is designed and tested; no production DB exists
  or has been touched by this task.
- File descriptor race hardening, encryption at rest, multi-host operation,
  actual Django endpoint integration, tenant/delegation membership,
  provider protocol compatibility and operational acceptance remain
  substantive blockers. Draft PR #2638 remains NO-GO and separate
  GetZep PR #2635 remains NO-GO.

The bounded offline suite includes tampered/validly signed but mismatched
proofs, foreign tenant/project/revoked identity, rotated epoch/lease,
missing acknowledgements, blocked uncertain states, tombstones,
eight competing workers and distinct-interpreter restart inspection,
without any real provider, network socket or inference.

## Identity provenance follow-up (#2640–#2643, 2026-11-04)

Reviewed baseline: `8755b99d017d8733b57d67bc8e75e38d683551b3`.
This follow-up only tightens the opt-in resolver and adds offline tests. It does
not install the resolver in any production HTTP route or activate a provider.

### Authoritative inputs and missing boundaries

| Identity | Existing source | Boundary and remaining evidence |
| --- | --- | --- |
| Principal | Fresh Django `get_user` or `StaticTokenAuthentication`; token hash or username | Mutable `request.user/auth` and identity headers are not authority. Conflicting token headers, malformed Authorization, and presented credentials that cannot be verified now fail closed, including session fallback. |
| Tenant | Trusted `SWARM_MEMORY_TENANT_ID` setting | Deployment namespace only, not a multi-tenant membership directory. |
| API seat | `API_AGENT_RAIL_ID` and `grant_for(principal)` | Settings binding or `LocalMemoryGrant` must authorize the seat. No CLI/remote/team scope implied. |
| Project | Canonical path in the grant plus stored rail section membership | User preferences are not independent organizational membership proof; separate policy remains necessary. |
| Conversation | `ChatConversation` owner, seat and purge/trash state | No cross-project conversation authority or atomic revocation guarantee is established. |
| Delegation | Explicit trusted verifier protocol | No production owner/revocation mapping is installed; default remains denial. |
| HTTP seam | Synthetic DRF view in `test_memory_identity_http_seam.py` | Real parsing and static-token auth exercised offline. This is not production wiring, session middleware, CSRF, or provider integration acceptance. |

Current `agent_memory_api.py` uses agent identifiers and existing permissions,
not this resolver or tenant-scoped coordinator. Chat/responses retain their
existing principal propagation. Their regression tests must continue passing.
A future session-authenticated adapter must retain CSRF enforcement for unsafe
methods and explicitly define credential ambiguity and revocation semantics.
The resolver itself is not a CSRF boundary. A scope check is not a transaction
that prevents a grant changing after the check.

### Promotion gates and deletion inventory

| Gate | Existing evidence | Still NO-GO |
| --- | --- | --- |
| #2640 identity | Offline Django resolver and synthetic DRF seam tests; malformed/conflicting credentials rejected | Production authenticated composition root, authoritative tenant/project/delegation policy, session expiry/revocation and race acceptance |
| #2641 durability | SQLite control-only registry and fake signed reconciliation tests | Approved encrypted persistence, key custody, multi-host fencing, migration/rollback, disk failure and backup recovery acceptance |
| #2642 provider | Separate PR #2635 contains GetZep adapter assumptions and synthetic fixtures | Actual CE protocol/version/license and authorized network behavior independently verified; no live probe performed here |
| #2643 erasure | Signed fake snapshot/reset receipts and local tombstones | Provider-specific physical erasure, whole-scope deletion, backup/replica retention and restore safety |

Control rows contain scope metadata, ownership, pending intents, receipts and
tombstones; SQLite does not contain provider payload/snapshot bytes. The registry
owns local state transitions, while the provider owns session/snapshot/fact
removal. Logs, exports, archives, backups and replicas need their own retention
owners and deletion evidence. A signed fake ACK proves control logic only; a
local `deleted` state cannot establish removal of those other copies. Retention
periods, key revocation and restore anti-resurrection policy remain unapproved.
None of #2640–#2643 is closed by this bounded patch.

### Bounded verification

Focused offline run: **196 passed**, exit 0, with 10 missing-static-directory
warnings from the existing HTTP tests. Ruff check/format and diff whitespace
checks passed. Four newly written ambiguity/fallback cases failed before the
fix; matching/single-credential controls passed. Full repository suites,
production routes with this resolver, live providers and deployment were not run.

Run using a checkout-local virtual environment with dependencies already
available. The exact-checkout guard also checks fresh interpreter imports.
The socket guard below denies connect and DNS in the pytest process; this is
not a host-level sandbox or a claim about arbitrary child processes.

```python
# Run with: uv run --no-sync python offline_memory_check.py
import os
import socket
import pytest
os.environ.update(SWARM_SKIP_DOTENV="1", DJANGO_DEBUG="true",
                  DJANGO_ALLOW_ASYNC_UNSAFE="true")
def denied(*args, **kwargs):
    raise RuntimeError("Offline verification denies socket and DNS access")
for name in ("connect", "connect_ex"):
    setattr(socket.socket, name, denied)
for name in ("create_connection", "getaddrinfo", "gethostbyname", "gethostbyname_ex"):
    setattr(socket, name, denied)
modules = [
    "tests/core/test_memory_control_plane.py",
    "tests/core/test_memory_django_identity.py",
    "tests/core/test_memory_identity_http_seam.py",
    "tests/core/test_memory_durable_ownership.py",
    "tests/core/test_memory_trusted_erasure.py",
    "tests/core/test_memory_trusted_reconciliation.py",
    "tests/core/test_memory_service.py",
    "tests/views/test_agent_memory_api.py",
    "tests/api/test_memory_user_id_scoping.py",
    "tests/unit/test_gate_measures_this_tree.py",
]
raise SystemExit(pytest.main([*modules, "-q", "-o", "addopts="]))
```
