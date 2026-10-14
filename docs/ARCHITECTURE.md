# PromoPilot Architecture and Delivery Plan

## Status

This is the implementation contract for the first release. Product requirements are in `docs/ai/PROJECT.md` (version 1.2, 12 October 2026). No separate `PromoPilot-Zadani-pro-AI-agenty.md` or `AGENTS.md` exists in the repository; the available agent profiles are under `.github/agents/`.

The repository contains instructions and planning material only; there is no existing application stack to preserve. SalesApp endpoints, production Excel compatibility, production hosting, retention policy, and SSO provider are unconfirmed. No public or production deployment is authorized.

## Architecture Decisions

| ADR | Decision | Reason and consequence |
|---|---|---|
| ADR-001 | Build a TypeScript modular monolith: React UI and server API in one Next.js application, PostgreSQL, Docker Compose for local services. | There is no existing runtime to preserve. One deployable keeps the first release operable without cloud accounts or service orchestration. PostgreSQL remains the source of truth. |
| ADR-002 | Use relational tables for tenant ownership, membership, workflow, and history; versioned JSON snapshots only for immutable revision/questionnaire payloads. | Relational constraints protect tenant boundaries and stable references. Snapshot schema versions preserve historical meaning. |
| ADR-003 | Use opaque internal UUIDs, workspace-scoped business codes, and server-side authorization on every read, command, and file transfer. | User-supplied workspace IDs never grant access; foreign-tenant relationships must be rejected. |
| ADR-004 | Keep approval and agency acceptance as separate state machines attached to an immutable revision. | A downloaded export is not an upload confirmation, and an accepted old revision remains effective while a change is pending. |
| ADR-005 | Ship a canonical PromoPilot export profile and a visibly unverified `Referenční promoplán — neověřený` profile. | The target importer has not confirmed its workbook contract. Unsupported UPDATE/CANCEL operations are blocked rather than guessed. |
| ADR-006 | Import only canonical status observations; retain append-only provenance and corrections. Do not add AI runtime, forecasts, or AI UI. | Standalone operation and future analytical traceability are required; SalesApp and AI remain optional future capabilities. |

Authentication will use a maintained authentication library and an explicitly configured local-capable provider; no custom cryptography or cloud-only identity dependency is allowed. The exact provider and production hosting are unresolved until runtime/package verification. Secrets stay outside source control and database plaintext.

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
  OBSERVATION ||--o{ ISSUE_EVENT : may_reference
  CLIENT_WORKSPACE ||--o{ AUDIT_EVENT : audits
```

`Promotion` is the stable identity and has a unique `(workspace_id, promotion_code)`. `PromotionRevision` has a monotonically increasing revision number, immutable schema-versioned snapshot, content hash, creator, timestamps, and optimistic version. It may reference the exact sealed `StorePanelRevision` selected when the action was created. `PromotionRevisionStore` is a normalized, immutable copy of every selected member, including text codes, chain/store attributes, serviceability and action-time active state. It has composite tenant/panel/member foreign keys and is sealed with its parent revision; later panel or catalogue changes cannot rewrite it. A draft with no panel has an explicit sealed empty store scope. A future accepted/action-changing workflow creates a new promotion revision and must bind a fresh panel snapshot; it must not update an existing one. A store code is text and unique by `(workspace_id, chain_id, store_code)`, preserving leading zeros.

Questionnaire templates have explicit `AGENCY` shared or `WORKSPACE` scope; shared templates have no workspace owner, client templates do. Published template versions are immutable and carry schema version, definition, and content hash. Type mappings may be shared defaults or workspace overrides; the workspace mapping wins, and `NONE` is an explicit mapping distinct from a missing mapping. CDU, leaflet promotion, and task defaults may be supplied as seed templates; Info o letáku may explicitly map to `NONE`. No meaning or default is invented for Tichá promo; a missing mapping blocks submission until configured or explicitly selected. Each promotion revision stores the exact selected template version ID and an immutable schema-versioned questionnaire JSON snapshot, or explicit `NONE`. Editing a template creates a new draft version; it never changes published versions or existing action snapshots. Question IDs and option IDs are stable UUIDs. Conditions use a validated declarative grammar (`equals`, `notEquals`, `includes`, `isEmpty`, `and`, `or`) without `eval`; validate question references and reject cycles before publish. Changing a type/mapping in an existing draft shows the new default and requires confirmation before replacing customized questions.

Approval policy versions, route, scope, and approvers are frozen when a request enters approval. Export items reference exact revisions and operation. Batches keep profile/version, generated bytes in private storage, hash, actor, timestamps, and independent `GENERATED`, `DOWNLOADED`, `UPLOAD_CONFIRMED`, or `FAILED` state. Observation history separates `observed_at` from `received_at`, source, source status, canonical status, date precision, revision-known flag, import profile version, and correction lineage. Issue lifecycle events never rewrite observations.

Operational fields for the future AI data foundation are optional and versioned: promotion mechanic(s), objective, brand/category/product references, display/POS requirements, planned install date, check frequency, service scope/priority, store format/region/serviceability history, multi-valued reason codes plus raw reason text, source/provenance, and transparent data-quality flags. SalesFact, CostFact, CalendarContext, PredictionRun, Recommendation, and AnalysisRun remain documented future contracts only.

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

## API Contract

Base path: `/api/v1`. JSON commands are validated server-side; list endpoints are paginated and scoped. Mutations of a draft revision require `If-Match`/expected version. Stale revision writes return `409 REVISION_CONFLICT` with current version metadata. Import commit and upload acknowledgement accept an idempotency key. GET requests have no side effects. Private files are streamed only after authorization; never return permanent public URLs.

| Resource | Read | Commands |
|---|---|---|
| `/workspaces`, `/memberships` | Current user's accessible workspaces and membership scopes. | Administration only; tenant identity comes from session, not client payload. |
| `/chains`, `/divisions`, `/stores`, `/panels`, `/products` | Scoped, paginated reference data. | Create/update/import and panel revisions; published promotion snapshots are unaffected. |
| `/promotions`, `/promotions/{id}` | Scoped list/detail and effective revision including its frozen panel/store and questionnaire snapshots. | Create accepts optional `panelRevisionId` plus explicit `acknowledgeUnserviceable`; questionnaire selection resolves explicit version/`NONE` or effective type mapping and copies the exact version into the promotion revision. Create, copy, archive; draft revisions are separate resources. |
| `/promotions/{id}/revisions` | Revision history and authorized diff. | Create/edit draft with expected version; `submit`, `request-change`, `request-cancel`. |
| `/approval-requests/{id}` | Frozen route and decisions. | `approve`, `return`, `reject`, only by eligible actor. |
| `/agency-decisions/{id}` | Agency state for an authorized exact revision. | `receive`, `request-information`, `accept`, `decline`. |
| `/questionnaires`, `/questionnaires/{id}/versions` | Workspace templates plus shared templates, versions and current type mappings. | Create scoped template, create/edit draft version, validate, publish, and create a new draft from a published version. |
| `/questionnaire-mappings` | Effective shared/workspace mapping by promotion type. | Client administrator sets or clears a workspace override; `NONE` is explicit and audited. |
| `/export-profiles`, `/export-batches` | Version/capability, preview, batch metadata. | Validate/generate, authorized download, `confirm-upload`. |
| `/import-profiles`, `/import-batches` | Mapping, row preview/errors and batch state. | Upload, map/validate, confirm atomic or explicitly partial commit. |
| `/observations`, `/issues`, `/comments`, `/audit` | Scope- and visibility-filtered history. | Import/correct via explicit command; issue lifecycle/comment visibility audited. |
| `/integrations` | Disabled/configured capability and mock state. | Admin configuration only; no public SalesApp webhook until a real contract exists. |

Errors use `{ "error": { "code": "...", "message": "...", "fields": {}, "requestId": "..." } }`. Codes distinguish `UNAUTHENTICATED`, non-disclosing `NOT_FOUND`, `FORBIDDEN`, `VALIDATION_FAILED`, `REVISION_CONFLICT`, `IDEMPOTENCY_CONFLICT`, and `CAPABILITY_UNSUPPORTED`. Do not include internal comments or cross-tenant existence in messages.

## Open Decisions and Release Limits

Production Excel compatibility, target UPDATE/CANCEL semantics, questionnaire/attachment transport, SalesApp API, hosting, SSO, retention, and contractual SLA are not verified. The reference export profile must be labeled unverified in UI and docs. No client workbook is present in this repository; tests use synthetic data only. Local runtime and migrations must be demonstrated before a release candidate is called runnable. No AI runtime or public/production deployment is in scope.