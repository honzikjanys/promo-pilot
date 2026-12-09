# PromoPilot Architecture and Delivery Plan

## Status

This is the implementation contract for the first release. Product requirements are in `docs/ai/PROJECT.md` (version 1.2, 12 October 2026). No separate `PromoPilot-Zadani-pro-AI-agenty.md` or repository `AGENTS.md` exists; agent profiles are under `.github/agents/`.

The repository now contains a runnable Next.js 16.5.1 / React 19.3.0 application with PostgreSQL 17 in Docker Compose. Local Docker 29.5.3, the Chromium login screen, and a seeded login-to-dashboard flow were verified against an isolated synthetic database. The application is still under development; see `docs/ACCEPTANCE.md` for the evidence and remaining gaps. SalesApp endpoints, production Excel compatibility, production hosting, retention policy, and SSO provider are unconfirmed. No public or production deployment is authorized.

## Architecture Decisions

| ADR | Decision | Reason and consequence |
|---|---|---|
| ADR-001 | Use a TypeScript modular monolith: React UI and server API in one Next.js application, PostgreSQL, Docker Compose for local services. | One deployable keeps the first release operable without cloud accounts or service orchestration. PostgreSQL remains the source of truth. |
| ADR-002 | Use relational tables for tenant ownership, membership, workflow, and history; versioned JSON snapshots only for immutable revision/questionnaire payloads. | Relational constraints protect tenant boundaries and stable references. Snapshot schema versions preserve historical meaning. |
| ADR-003 | Use opaque internal UUIDs, workspace-scoped business codes, and server-side authorization on every read, command, and file transfer. | User-supplied workspace IDs never grant access; foreign-tenant relationships must be rejected. |
| ADR-004 | Keep approval and agency acceptance as separate state machines attached to an immutable revision. | A downloaded export is not an upload confirmation, and an accepted old revision remains effective while a change is pending. |
| ADR-005 | Ship a canonical PromoPilot export profile and a visibly unverified `Referenční promoplán — neověřený` profile. | The target importer has not confirmed its workbook contract. Unsupported UPDATE/CANCEL operations are blocked rather than guessed. |
| ADR-006 | Import only canonical status observations; retain append-only provenance and corrections. Do not add AI runtime, forecasts, or AI UI. | Standalone operation and future analytical traceability are required; SalesApp and AI remain optional future capabilities. |
| ADR-007 | Keep the current MVP file-based: no SalesApp connector, simulator or `/integrations` route. | The user chose XLSX-only operation for now; any future connection requires a separate decision and a verified contract. Existing CSV status import remains a local file option. |

Authentication uses NextAuth 4.24.15 Credentials with bcryptjs for local-capable login; the seeded login flow is covered by the opt-in browser smoke test. Production SSO/provider and hosting remain unresolved. Secrets stay outside source control and database plaintext.

## Backlog and Stage Gates

| Stage | Scope | Gate |
|---|---|---|
| 0 Discovery and contract | Inventory, ADR, data model, state and authorization rules, API/error contract, AC/AI-D matrix, open integrations. | Contracts reviewed; production export clearly marked unverified. |
| 1 Runnable foundation | App shell, local configuration, database migrations, synthetic two-tenant seed, authentication and workspace membership. | App starts locally; scoped CRUD and AC01 pass. |
| 2 Planning | Chains, divisions, stores/panels, products, promotion drafts, store snapshots, questionnaire versions and private attachments. | AC02-04 and AC17 pass; no mutable published snapshots. |
| 3 Approval and agency handoff | Frozen linear approval route, concurrency protection, revision changes/cancellation, agency acceptance and audit. | AC05-08 pass; separate revision, approval and acceptance states. |
| 4 Delivery | Versioned export profiles, validation/preview, immutable batches/downloads, manual upload acknowledgement. | AC09-12 pass; profile warning and unsupported operation behavior verified. |
| 5 Results and operations | CSV/XLSX preview/import, idempotence/corrections, status dashboard, issues/comments/notifications. | AC13-23 pass, with tenant and visibility tests. |
| 6 Release candidate | E2E/security/performance tests, Compose, CI, backup/restore procedure, operational docs. | AC24 and release smoke test pass; all remaining compatibility gaps listed. |

Each completed vertical slice is handed to QUALITY with exact changed files, commands, results, and limitations. A failing finding returns to DEVELOPER and is re-tested before integration. DEVOPS owns environment/CI/release preparation; DEVELOPER owns application migrations. In the shared worktree only one agent writes at a time.

## Data Model and Tenant Invariants

Every client-owned row has `workspace_id`; references between client-owned rows must match it. Enforce this in database constraints where possible and in server authorization for every query and command. Agent users are additionally limited to explicitly assigned workspaces. A client cannot select its tenant by request parameter. Internal-only comments are excluded from client API results, search, notifications, and exports.

Core relations (UUID primary keys omitted from the diagram):

```mermaid
erDiagram
  ORGANIZATION ||--o{ CLIENT_WORKSPACE : owns
  CLIENT_WORKSPACE ||--o{ MEMBERSHIP : contains
  USER ||--o{ MEMBERSHIP : joins
  MEMBERSHIP ||--o{ MEMBERSHIP_CHAIN_SCOPE : grants
  CHAIN ||--o{ MEMBERSHIP_CHAIN_SCOPE : limits
  MEMBERSHIP ||--o{ MEMBERSHIP_SCOPE_AUDIT : changes
  CLIENT_WORKSPACE ||--o{ CHAIN : configures
  CLIENT_WORKSPACE ||--o{ DIVISION : configures
  CLIENT_WORKSPACE ||--o{ STORE : contains
  CHAIN ||--o{ STORE : identifies
  CLIENT_WORKSPACE ||--o{ STORE_PANEL : groups
  STORE_PANEL ||--o{ STORE_PANEL_REVISION : versions
  STORE_PANEL_REVISION ||--o{ STORE_PANEL_REVISION_STORE : freezes
  STORE ||--o{ STORE_PANEL_REVISION_STORE : included
  CLIENT_WORKSPACE ||--o{ PROMOTION : owns
  PROMOTION ||--o{ PROMOTION_REVISION : versions
  STORE_PANEL_REVISION o|--o{ PROMOTION_REVISION : selected_from
  PROMOTION_REVISION ||--o{ PROMOTION_REVISION_STORE : snapshots
  STORE ||--o{ PROMOTION_REVISION_STORE : included
  PROMOTION_REVISION ||--o| QUESTIONNAIRE_SNAPSHOT : freezes
  QUESTIONNAIRE_TEMPLATE ||--o{ TEMPLATE_VERSION : publishes
  PROMOTION_REVISION ||--o{ APPROVAL_REQUEST : requests
  APPROVAL_REQUEST ||--o{ APPROVAL_STEP : routes
  APPROVAL_STEP ||--o{ APPROVAL_DECISION : records
  PROMOTION_REVISION ||--o| AGENCY_ACCEPTANCE : accepted
  CLIENT_WORKSPACE ||--o{ OBSERVATION : receives
  PROMOTION ||--o{ OBSERVATION : observed
  STORE ||--o{ OBSERVATION : observed_at
  OBSERVATION ||--o{ OBSERVATION_CORRECTION : corrected_by
  CLIENT_WORKSPACE ||--o{ EXPORT_BATCH : exports
  EXPORT_BATCH ||--o{ EXPORT_ITEM : freezes
  CLIENT_WORKSPACE ||--o{ IMPORT_BATCH : imports
  IMPORT_BATCH ||--o{ IMPORT_ROW : previews
  OBSERVATION_REASON_CATALOG_VERSION ||--|{ OBSERVATION_REASON_CATALOG_ENTRY : defines
  OBSERVATION ||--o{ OBSERVATION_REASON : classifies
  OBSERVATION_REASON_CATALOG_ENTRY ||--o{ OBSERVATION_REASON : snapshots
  OBSERVATION ||--o| ISSUE : may_open
  ISSUE ||--o{ ISSUE_EVENT : audits
  OBSERVATION ||--o{ ISSUE_EVENT : may_reference
  PROMOTION o|--o{ RECORD_COMMENT : stable_thread
  STORE o|--o{ RECORD_COMMENT : stable_thread
  CLIENT_WORKSPACE ||--o{ RECORD_COMMENT : isolates
  USER ||--o{ RECORD_COMMENT : authors
  CLIENT_WORKSPACE ||--o{ AUDIT_EVENT : audits
```

`Promotion` is the stable identity and has a unique `(workspace_id, promotion_code)`. `PromotionRevision` has a monotonically increasing revision number, immutable schema-versioned snapshot, content hash, creator, timestamps, and optimistic version. It may reference the exact sealed `StorePanelRevision` selected when the action was created. `PromotionRevisionStore` is a normalized, immutable copy of every selected member, including text codes, chain/store attributes, serviceability and action-time active state. It has composite tenant/panel/member foreign keys and is sealed with its parent revision; later panel or catalogue changes cannot rewrite it. A draft with no panel has an explicit sealed empty store scope. A future accepted/action-changing workflow creates a new promotion revision and must bind a fresh panel snapshot; it must not update an existing one. A store code is text and unique by `(workspace_id, chain_id, store_code)`, preserving leading zeros.

Questionnaire templates have explicit `AGENCY` shared or `WORKSPACE` scope; shared templates have no workspace owner, client templates do. Published template versions are immutable and carry schema version, definition, and content hash. Type mappings may be shared defaults or workspace overrides; the workspace mapping wins, and `NONE` is an explicit mapping distinct from a missing mapping. CDU, leaflet promotion, and task defaults may be supplied as seed templates; Info o letáku may explicitly map to `NONE`. No meaning or default is invented for Tichá promo; a missing mapping blocks submission until configured or explicitly selected. Each promotion revision stores the exact selected template version ID and an immutable schema-versioned questionnaire JSON snapshot, or explicit `NONE`. Editing a template creates a new draft version; it never changes published versions or existing action snapshots. Question IDs and option IDs are stable UUIDs. Conditions use a validated declarative grammar (`equals`, `notEquals`, `includes`, `isEmpty`, `and`, `or`) without `eval`; validate question references and reject cycles before publish. Changing a type/mapping in an existing draft shows the new default and requires confirmation before replacing customized questions.

Approval policy versions, route, scope, and approvers are frozen when a request enters approval. Export items reference exact revisions and operation. Batches keep profile/version, generated bytes in private storage, hash, actor, timestamps, and independent `GENERATED`, `DOWNLOADED`, `UPLOAD_CONFIRMED`, or `FAILED` state. Observation history separates `observed_at` from `received_at`, source, source status, canonical status, date precision, revision-known flag, import profile version, and correction lineage. Issue lifecycle events never rewrite observations.

Migration 019 publishes a provisionally seeded v1 reason catalog (eight starter codes, meanings awaiting agency confirmation). Published versions and entries cannot be edited; each normalized observation-reason association stores a version/code/label snapshot and actor/time, while legacy scalar `reason_code` and `reason_text` remain unchanged and unmapped. No import parser changes are included.

Entry writes take a `FOR SHARE` lock on the parent version, serializing them with publication; a missing parent is rejected. PostgreSQL concurrency tests run against a temporary database restored from a verified backup. Migration 019 was then applied atomically to the designated synthetic verification database; it has 19 recorded migrations, eight published provisional entries and no issues, with organization/workspace/promotion counts unchanged at 2/2/3. The `.env` database on port 55432 was not touched. Modifying an already-applied migration does not upgrade an existing installation.

PGlite uses one embedded connection and does not establish PostgreSQL lock scheduling. The opt-in `tests/issue-postgres-local.ps1 -BackupPath <synthetic-pre-019-dump> -NodeImage <local-alpine-node-image>` restores a uniquely named temporary database in the designated verification container, applies 019 there, runs `issue-postgres-concurrency.test.ts`, and removes the database and temporary files. The PostgreSQL 17 tests use independent connections and `pg_blocking_pids` barriers for both orderings of publication versus insert/update/delete (including deletion of the last entry), duplicate issue creation and competing versioned commands. The helper requires the designated container, its local socket, and an already-present compatible local Node image; it does not read `.env` or use the application DB. Ordinary `npm test` skips this explicitly opt-in suite.

An issue is created only for an authorized, existing `ISSUE` observation and has a unique observation link plus composite workspace/action/revision/store constraints. `observed_at`, date precision, and source observation are retained; resolution/verification are separate issue timestamps and never change observation status. Commands lock the issue row, require `expectedVersion`, and append exactly one typed event at each new version. Assignment and due-date changes are separate commands/events. Action and proposed-solution payloads do not imply cause; a separate explicit cause-confirmation event exists. Events record actor, actor kind, time, visibility, and the exact store/action/revision/observation context.

Migration 020 extends the event constraint and matching-audit trigger for `COMMENT_ADDED`, preserving existing records and append-only protection; 019 remains unchanged. A comment is `{ text }` (trimmed, 10–2000 characters), with immutable actor, time and visibility. Rollback must not discard comment history: restore a verified backup and explicitly approve any data loss; reverting the constraint alone fails while comments exist.

Migration 021 adds normalized `record_comments` for stable promotion **or** store identities, independent of revisions and issue events. Exactly one nullable target FK must be set; both target FKs include `workspace_id`. Each row records an opaque random UUID, actor user FK/kind (`CLIENT`/`AGENCY`), immutable visibility (`CLIENT`/`AGENCY_INTERNAL`), trimmed body (10–2000 Unicode code points) and timestamp. Database triggers reject UPDATE, DELETE and TRUNCATE, including actor/time/visibility changes; client actors cannot carry internal visibility. Target/time/UUID indexes support per-thread reads. There is no edit, delete, visibility-change command, mutable thread version or global sequence. Migration 020 and both issue comment UIs are unchanged.

Store comment authorization requires the exact current store chain. Stable promotion threads can discuss any revision: `CHAINS` membership therefore requires at least one revision and a non-empty snapshot in **every** revision, with every snapshot chain allowed, including historical/non-current revisions. `WORKSPACE` preserves the established unrestricted chain mode; this does not broaden other promotion/detail/search/export/import authorization. Agency access requires a live `agency_coordinator` membership **and** exact workspace assignment, never agency-admin status alone; no membership active flag exists beyond the live row. Writes lock the target, then the membership/assignment; client scope is evaluated again after acquiring the parent membership lock used by scope changes. Promotion revision writers use the same parent promotion lock. Reads use one repeatable-read, read-only transaction for authorization and visible comments. PGlite verifies constraints and authorization but not PostgreSQL concurrent lock scheduling.

The reusable comment UI is on client promotion details and in store disclosures (lazy-loaded). Assigned coordinators use the paginated “Komunikace přidělených klientů” directory on `/stores` for both target types; this does not grant client-editor access. All content is rendered as text, with explicit shared/internal labels. Export, search and notification surfaces do not consume any of these comments yet; AC18 remains partial. Migration 021 has only been exercised in ephemeral synthetic PGlite databases, not applied to any persistent database. It creates a new table/indexes/trigger without rewriting existing records. Rollback must preserve comment history: disable new endpoints/UI and retain the additive schema, or restore a verified backup only with explicit approval of data loss; do not casually drop the table.

Status transitions must be client-visible, including in the database constraint; internal action, proposed solution and cause events remain available to the assigned coordinator only. The database keeps a global event version and a separate client version that advances only for visible events, enforced alongside the matching audit event. The API returns and checks the client version for clients, but the global version for assigned coordinators; callers must use the version from their own view. Hidden actions do not invalidate a client version, because they do not alter public fields; a row lock serializes all commands, and visible competing writes still conflict. Timelines order by global event version rather than transaction-start timestamps; client event versions are renumbered consecutively after filtering, with no gaps revealing internal events.

The timeline GET reads authorization, issue fields and visible events in one SQL statement, so a concurrent commit cannot produce a mixed-version response.

Candidate creation checks the scoped writer role before taking exclusive workspace and promotion locks, so a known reader is rejected without blocking import commits. The transaction still repeats candidate eligibility after those locks and rechecks authorization and role under the final observation/scope locks.

Operational fields for the future AI data foundation are optional and versioned: promotion mechanic(s), objective, brand/category/product references, display/POS requirements, planned install date, check frequency, service scope/priority, store format/region/serviceability history, multi-valued reason codes plus raw reason text, source/provenance, and transparent data-quality flags. SalesFact, CostFact, CalendarContext, PredictionRun, Recommendation, and AnalysisRun remain documented future contracts only.

See [AI_DATA_MODEL.md](./AI_DATA_MODEL.md) for the analytical ER model, field semantics, provenance/time contract, migration inventory, and deferred-only datasets/entities. It does not imply AI runtime or analytical imports exist.

## State Transitions

Client revision workflow:

| From | Command and guard | To / effect |
|---|---|---|
| `DRAFT` | `submit`; required fields valid, non-empty store snapshot, valid questionnaire mode, policy resolves in scope, submitter is authorized. | `IN_APPROVAL`; freeze revision and approval route/version. |
| `IN_APPROVAL` | `approve`; caller is eligible for current step, in scope, not author unless an audited explicit exception; optimistic lock succeeds. | Next step, or `APPROVED` when frozen ANY/ALL rule is satisfied. |
| `IN_APPROVAL` | `return`; eligible approver gives reason. | Request closes as returned; create a new editable draft revision; old revision remains immutable. |
| `IN_APPROVAL` | `reject`; eligible approver gives reason. | Request closes as rejected; no agency export. A new attempt uses a new revision/request. |
| `APPROVED` | Material change or approved cancellation request. | Existing accepted revision remains effective; create a separate draft change/cancellation revision and restart approval. |

Agency handoff is independent and revision-scoped: `NOT_SENT -> RECEIVED -> NEEDS_INFORMATION | ACCEPTED | DECLINED`. Only an approved exact revision can be received; only an authorized agency coordinator can decide. A materially changed revision must be approved and accepted before it replaces the previous effective revision. Upload confirmation is a third state and never inferred from download.

Promotion activity `UPCOMING/ACTIVE/ENDED` is derived from inclusive local dates in `Europe/Prague`, not workflow. Issue states are `OPEN -> IN_PROGRESS -> RESOLVED -> VERIFIED`; resolution does not alter the observation. Import batch defaults to atomic validation/commit; partial valid-row commit requires explicit choice and reports counts. Existing equal-time conflicting observations fail for review rather than picking a winner.

## Authorization Matrix

| Role | Allowed scope and commands |
|---|---|
| Platform administrator | Organization/configuration administration; exceptional tenant data access is explicit and audited. |
| Client administrator | Members, scopes, approval policies, client templates within own workspace. |
| Requester/KAM | Drafts, comments, submission within membership division/chain scope. |
| Approver | Decision only on assigned frozen step and matching scope; no self-approval by default. |
| Client reader | Read authorized workspace data and results only. |
| Agency coordinator | Assigned workspaces only; review, receive/return/accept, export/import, issue management. |
| Agency administrator | Agency coordinators, shared templates, export profiles; no implicit access to unassigned client content. |

All object lookup, list/search, revision mutation, export generation/download, import preview/commit, attachment download, comments, and notifications are authorized server-side. Delegation is valid only during its interval and retains both actor and represented approver. Scope is workspace plus optional division and chain. Unknown, missing, and cross-tenant IDs return non-disclosing errors.

### Membership chain scope and revision attachments — bounded first iteration

Memberships have an explicit `WORKSPACE` or `CHAINS` attachment-access mode. Migration 017 preserves existing memberships as `WORKSPACE` and changes the database default for new memberships to `CHAINS`, which denies attachment access until at least one chain is explicitly assigned. The client-admin API `GET/PUT /workspaces/{workspaceId}/members/{memberUserId}/scope` manages this allowlist; every actual change records immutable before/after scope snapshots and the actor in `membership_scope_audit`. Chain IDs are checked against the selected workspace in one transaction while actor and target memberships are locked together in stable ID order. Reads use a repeatable-read transaction so the mode and allowlist come from one snapshot. Migration 018 prevents a scoped chain from being deleted until its assignment has been explicitly removed and audited.

The chain decision uses the immutable `promotion_revision_stores` snapshot, not mutable approval-policy chains or the current store catalogue. `CHAINS` access requires a non-empty snapshot and every chain in that revision to be allowed. Empty and mixed-chain snapshots are denied in `CHAINS` mode; `WORKSPACE` mode intentionally has no chain restriction. This rule protects attachment operations and the new issue/reason endpoints; divisions do not yet exist in the schema, and general promotion/detail/search/export/import authorization has not been upgraded to per-member scope. Do not treat this slice as full AC01/AC07 completion.

Only PNG/JPEG are implemented, at most 5 MiB per file and 10 links per revision. PDF, SVG, Office, ZIP and all other formats are deferred and rejected. The server checks extension, MIME and signatures/structure (PNG chunk CRCs; JPEG markers), not full decoding or malware scanning. Sanitized ASCII filenames, SHA-256, metadata and original bytes are stored in PostgreSQL `BYTEA`, never public/static storage; remote fetching is not performed. Download is always `attachment`, `nosniff`, `private, no-store`. Attachment bytes are not exported or obtained from SalesApp.

Client attachment reads require membership scope; writes additionally require requester/client_admin and the exact current unsubmitted draft, checked again under promotion and membership row locks. Agency read is separate and requires a live coordinator membership and exact workspace assignment plus APPROVED and ACCEPTED for the revision currently referenced by `accepted_revision_id`. Agency users cannot write. Client members can read historical linked revisions. Migration 016 protects immutable artifacts and composite workspace/promotion/revision links; the link trigger rejects writes to submitted or non-current revisions and serializes the limit. On current-revision advance it copies references, not bytes, from the previous revision (for cancellation, from the accepted revision). The links are frozen on submit; the existing revision content hash does not include them. Removing a draft link leaves its immutable artifact in storage; retention and orphan cleanup remain deferred.

Migrations 016–018 are registered in the explicit `scripts/migrate.ts` list; PGlite verifies migrations 001–018 and repeat-run behavior. Applying them to a local database requires a verified isolated target and backup. Rolling back 017–018 removes scope assignments and audit history and restores workspace-wide defaults; coordinate this with the migration record and a tested backup/restore plan. Rolling back 016 irreversibly discards attachment data and links.

Migration 019 is registered in the migration runner and PGlite verifies its schema, provisional seed, publication immutability, reason associations, issue lifecycle and migration-runner idempotency. It does not backfill arbitrary legacy reason values or modify observations. Its audit/reason history should not be dropped as a routine rollback; restore from a verified backup and explicitly approve data loss before rollback.

## API Contract

Base path: `/api/v1`. JSON commands are validated server-side; list endpoints are paginated and scoped. Mutations of a draft revision require `If-Match`/expected version. Stale revision writes return `409 REVISION_CONFLICT` with current version metadata. Import commit and upload acknowledgement accept an idempotency key. GET requests have no side effects. Private files are streamed only after authorization; never return permanent public URLs.

| Resource | Read | Commands |
|---|---|---|
| `/workspaces`, `/memberships` | Current user's accessible workspaces and membership scopes. | Administration only; tenant identity comes from session, not client payload. |
| `/workspaces/{workspaceId}/members/{memberUserId}/scope` | Client admin reads one membership's attachment scope. | GET/PUT `WORKSPACE` or explicit `CHAINS` allowlist; changes are transactional and audited. |
| `/chains`, `/divisions`, `/stores`, `/panels`, `/products` | Scoped, paginated reference data. | Create/update/import and panel revisions; published promotion snapshots are unaffected. |
| `/promotions`, `/promotions/{id}` | Scoped list/detail and effective revision including its frozen panel/store and questionnaire snapshots. | Create accepts optional `panelRevisionId` plus explicit `acknowledgeUnserviceable`; questionnaire selection resolves explicit version/`NONE` or effective type mapping and copies the exact version into the promotion revision. Create, copy, archive; draft revisions are separate resources. |
| `/promotions/{id}/revisions` | Revision history and authorized diff. | Create/edit draft with expected version; `submit`, `request-change`, `request-cancel`. |
| `/promotions/{id}/revisions/{revisionId}/attachments` | Client workspace member lists at most 10 links. | POST raw file bytes with `Content-Type: image/png` or `image/jpeg` and percent-encoded `X-Filename`; DELETE `/{attachmentId}` removes only a current editable draft link. POST is not idempotent: a retry after an unknown result may create another link; repeated DELETE returns 404. |
| `/attachments/{attachmentId}` | Client member downloads a linked artifact by opaque ID. | GET only; authorized anew for each download. |
| `/agency/promotions/{id}/revisions/{revisionId}/attachments`, `/agency/attachments/{attachmentId}` | Assigned coordinator lists/downloads only the exact current accepted revision. | GET only; no agency edit and no permanent URL. Agency access is API-only in this iteration. |
| `/approval-requests/{id}` | Frozen route and decisions. | `approve`, `return`, `reject`, only by eligible actor. |
| `/agency-decisions/{id}` | Agency state for an authorized exact revision. | `receive`, `request-information`, `accept`, `decline`. |
| `/questionnaires`, `/questionnaires/{id}/versions` | Workspace templates plus shared templates, versions and current type mappings. | Create scoped template, create/edit draft version, validate, publish, and create a new draft from a published version. |
| `/questionnaire-mappings` | Effective shared/workspace mapping by promotion type. | Client administrator sets or clears a workspace override; `NONE` is explicit and audited. |
| `/export-profiles`, `/export-batches` | Version/capability, preview, batch metadata. | Validate/generate, authorized download, `confirm-upload`. |
| `/import-profiles`, `/import-batches` | Mapping, row preview/errors and batch state. | Upload, map/validate, confirm atomic or explicitly partial commit. |
| `/reason-catalog` | Authenticated latest published catalog version and entries; private/no-store. | Catalog edits are not exposed; changed meanings require a new version. |
| `/observations/{observationId}/reasons` | Explicit normalized reasons for an authorized observation. | POST `{ catalogVersionId, codes }`; requires scoped `requester`/`client_admin` or assigned coordinator, validates published version/codes and is idempotent. Legacy scalar values are never mapped automatically. |
| `/promotions/{promotionId}/issues`, `/issues/{issueId}`, `/agency/issues` | `GET /promotions/{id}/issues?resource=issues&page=n` returns 50 authorized issues per page; `resource` defaults to `issues`. `resource=candidates&page=n` returns 200 current issue candidates per page and `hasMore`. A candidate must be the unique latest, uncorrected, revision-known `ISSUE` observation for a store in the exact effective accepted revision, within its date range and current date; ambiguous/conflicting observations and already-issued observations are excluded. `GET /agency/issues?page=n` returns 50 issues across the coordinator's assigned workspaces (page 1–1000); membership and exact assignment are checked in the same SQL statement. All lists and timelines are private/no-store; agency access requires coordinator membership and exact workspace assignment. | `POST /promotions/{id}/issues` accepts only an observation ID and revalidates that it is still an eligible current candidate under locks before creating the issue. Client writes require `requester` or `client_admin`; PATCH `{ expectedVersion, command }` supports agency-only client-visible transitions/assignment/due-date/cause confirmation and client-writer-or-assigned-agency action/proposed solution/comment. The strict comment command is `{ type: "comment", text, visibility? }`; visibility defaults to `CLIENT`, and only an assigned coordinator can choose `AGENCY_INTERNAL`. Every command appends one event; comments cannot be edited, deleted or change visibility. Internal events never reach clients or advance their version or timeline sequence. Both UIs render comment text; on 409 they reload and preserve the draft for review. |
| `/promotions/{promotionId}/comments`, `/stores/{storeId}/comments` | Authenticated GET `?page=n` (1–10000, 50 per page), returning `{ comments: [{ id, text, actorKind, createdAt, visibility }], page, hasMore, canWrite, canUseInternal }`. Filter visibility **before** LIMIT/OFFSET; clients never receive internal body/ID/sequence or global counts. Ordered by timestamp and opaque UUID, no numeric sequence. Readers may read authorized CLIENT comments. Exact target chain/snapshot and agency assignment rules above apply on every request. Every response, including errors, is `private, no-store`. | Authenticated POST strict `{ text, visibility? }`; default `CLIENT`, trimmed 10–2000 Unicode code points. Client writes require requester/client_admin and CLIENT; assigned coordinator can choose CLIENT or AGENCY_INTERNAL. Returns 201 `{ comment }`. JSON body limited to 64 KiB; 400 validation, 401 unauthenticated, non-disclosing 404 missing/out-of-scope, 403 forbidden command, generic 500. No PATCH/PUT/DELETE or visibility change. Append-only POST is intentionally non-idempotent: retry after an unknown network result may duplicate a comment; UI never automatically retries, preserves failed drafts, and allows reloading before retry. No optimistic thread version/409 contract is needed. |
| `/observations`, `/audit` | Scope-filtered history. | Import/correct via explicit command. |
| `/integrations` | Not exposed in the current file-based MVP. | Reconsider only after an explicit decision and a verified external contract; do not imply a live or simulated connection. |

Errors use `{ "error": { "code": "...", "message": "...", "fields": {}, "requestId": "..." } }`. Codes distinguish `UNAUTHENTICATED`, non-disclosing `NOT_FOUND`, `FORBIDDEN`, `VALIDATION_FAILED`, `REVISION_CONFLICT`, `IDEMPOTENCY_CONFLICT`, and `CAPABILITY_UNSUPPORTED`. Do not include internal comments or cross-tenant existence in messages.

## Open Decisions and Release Limits

Production Excel compatibility, target UPDATE/CANCEL semantics, questionnaire/attachment transport, SalesApp API, hosting, SSO, retention, and contractual SLA are not verified. The current MVP deliberately has no SalesApp connector or simulator; the reference export profile must be labeled unverified in UI and docs. No client workbook is present in this repository; tests use synthetic data only. Local runtime and migrations must be demonstrated before a release candidate is called runnable. No AI runtime or public/production deployment is in scope.