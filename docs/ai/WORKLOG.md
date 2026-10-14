# PromoPilot — worklog

## Aktuální checkpoint — 2026-10-14
- Questionnaire backend/versioning/mappings: `cd29e83`; promotion snapshot integration: `877d87b`; library/editor: `b33968f`; fixes: `38cfe49`; migration-007 regression: `d6be17e`; demo credential reset: `926162a` (QUALITY-reviewed and run only on verified local loopback DB).
- Draft revision foundation: `c941483` adds append-only editable draft revisions, expected-version locking and migration 008 for exact historical store snapshots. QUALITY found missing revision history/conflict metadata; `9b659d9` adds authorized paginated history/diff and current revision metadata for 409. QUALITY found same-name questionnaire diff ambiguity; `fda44da` adds stable scope/key identity and regression coverage. Final QUALITY review: no findings.
- AC02/AC03/AC04 remain partial. AC05/AC06/AC17 are now partial per `docs/ACCEPTANCE.md`: immutable draft revisions, history/diff and stale-write protection work; approval policy/routes, approve/return/reject, agency receipt/acceptance, effective accepted revision and material-change/cancel workflow remain open. Persisted field observations and browser E2E remain open.
- `npm test`: 103/103 in 13 files. `npm run typecheck`, `npm run lint`, `git diff --check` and Next 16 webpack production build passed. Browser automation/screenshot QA unavailable. Migration 008 ran only in disposable PGlite tests; the user's local DB was not migrated or seeded.
- Preserved unstaged user changes: `.env.example`, `tsconfig.json`, `vitest.config.ts`; excluded from all workflow commits. No push, merge or production deployment.
- Next: frozen client approval policy/routes with ANY/ALL, self-approval prohibition, return/reject and optimistic lock; agency `NOT_SENT → RECEIVED → NEEDS_INFORMATION/ACCEPTED/DECLINED`; then material-change/cancellation, versioned XLSX export/status import, attachments, observations/issues and `docs/AI_DATA_MODEL.md`. AI runtime/forecast/UI remain out of scope.

## Historický checkpoint — 2026-10-14, před questionnaire editor
- Questionnaire backend je v `cd29e83`, promotion draft binding a frozen questionnaire version/definition snapshot v `877d87b`, legacy migration-007 backfill regression v `d6be17e` (QUALITY uzavřel P3 bez nálezů) a demo login sync v `926162a`. Published versions jsou immutable; AUTO řeší workspace-over-global mapping, explicit NONE a Tichá zůstává UNCONFIGURED.
- AC02/AC04 jsou částečně ověřené: published shared/workspace versiony, mapping precedence, promotion questionnaire snapshot a safe condition graph validation fungují; editor, interactive conditional preview/evaluation zatím chybí. AC17 je částečné, protože promotion draft zmrazuje panel/store scope, ale schválení/přijetí a návrh material change ještě nejsou implementované.
- `npm test`: 94/94 v 13 souborech po questionnaire editor fixes; cílené editor/preview testy 29/29. `npm run typecheck`, `npm run lint`, `git diff --check` a izolovaný Next 16 webpack build prošly. Dřívější disposable PostgreSQL 17/HTTP smoke ověřil migrace 001–007, questionnaire snapshot/mapping chování a odstranil testovací volume/server/copy.
- Demo login: po QUALITY review commitu `926162a` byl `npm run db:reset-demo-passwords` spuštěn pouze na ověřené lokální loopback PromoPilot DB. Oba reserved demo bcrypt hashe odpovídají lokálnímu `DEMO_SEED_PASSWORD`; live callback/session/dashboard prošly. Scoped API uvádělo 2 promoce. Žádná secret hodnota nebyla vypsána.
- Uživatelská DB měla před testy migration record 001; testovací questionnaire migration/seed běžely pouze v disposable DB. Po lokálním password resetu zůstala lokální DB migration count 1. Změny `.env.example`, `tsconfig.json` a generated `next-env.d.ts` nejsou naše a zůstávají unstaged/nedotčené.
- Bez push nebo deploy. Další: questionnaire editor s preview/bezpečným condition evaluatorem; potom client approval/agency acceptance/material-change flow. Bulk result import, export profiles, attachments, issues/realization a dalších AC zůstávají otevřené.

## Zadání a akceptační kritéria
- Autoritativní produktové zadání: `docs/ai/PROJECT.md`, verze 1.2, kapitoly 1–21. Samostatný `PromoPilot-Zadani-pro-AI-agenty.md` není v dostupném workspace.
- Průběžná matice: `docs/ACCEPTANCE.md`, AC01–AC24 a AI-D01–AI-D08. Kritéria se označují jako ověřená pouze po konkrétním důkazu.
- SalesApp API ani cílový produkční XLSX kontrakt nejsou dodány. Produkční kompatibilita zůstává neověřená; pracovní profil se nesmí vydávat za potvrzený.
- Bez veřejného/produkčního nasazení. Nejsou dostupná referenční klientská XLSX data; testy používají syntetické hodnoty.

## Ověřený kontext při bootstrapu
- Stack: Next.js 16.4.0, React 19.3.0, TypeScript 5.9.3, NextAuth 4.24.15, PostgreSQL 17 Alpine, Docker Compose; npm skripty jsou v `package.json`.
- Aplikace obsahuje přihlášení, workspace membership, konceptové promo akce s immutable panel/store snapshoty, řetězce/prodejny a append-only store panel revisions, scoped workspace/promotion/reference/panel endpointy, panel code paste preview a migrace 001–005. Promotion create může navázat sealed panel revision; workflow schválení/přijetí, dotazníky, XLSX/CSV status import, soubory, exporty, výsledky a issues ještě implementované nejsou.
- Původní Docker Compose PostgreSQL byl ověřen jako `healthy`; na jeho volume se migrace ani seed v této práci nespouštěly. Oddělený syntetický Compose projekt úspěšně provedl migraci, demo seed, dump a restore-check do nové DB.
- `.env` je ignorovaný a nebyl ručně prohlížen, vypsán, změněn ani přidán do Git. Next build a běžné npm DB skripty jej mohou načítat do procesu přes vestavěné env-file volby; hodnoty se v této práci nezobrazily. Izolovaný DB smoke výslovně vypnul Compose env-file a použil pouze náhodné proměnné procesu. V repozitáři nejsou potvrzené referenční klientské soubory.
- Git: `main`; první commit vznikl z prověřeného počátečního projektového obsahu. `origin/main` není dostupný (`[gone]`); push nebyl proveden.

## Architektura a tým
- Technologický návrh, datový model, stavové přechody, oprávnění, API resource kontrakty a etapy jsou v `docs/ARCHITECTURE.md`.
- LEAD vlastní architekturu, matici, tento worklog, integraci a commity. DEVELOPER implementuje aplikační řezy. QUALITY nezávisle kontroluje každý dokončený commit. DEVOPS vlastní provoz, CI a přípravu vydání podle potřeby.
- V jednom společném worktree zapisoval vždy jen jeden agent; paralelní worktrees nebyly potřeba. Žádný push, vzdálený merge ani deploy.
- Budoucí AI datová připravenost je součástí modelu, nikoli runtime: bez AI funkcí, forecastů, doporučování nebo AI UI.

## Dokončené commity a QUALITY
- `8cb2544` — `chore: capture PromoPilot initial project snapshot`; počáteční snapshot již implementované aplikace, nikoli prázdný scaffold. QUALITY zaznamenal otevřené mezery AC05–08, AC23/24 a tenant invariant autora.
- `d194ee3` — `fix: secure local demo seed credentials`; odstraněno známé demo heslo z kódu a stdout, opakovaný seed nepřepisuje hash hesla, seed je opt-in a lokální only, repair doplňuje pouze chybějící seed config. QUALITY nalezl `pg ?host=` override a únik chybné URL.
- `e889814` — `fix: validate local seed database targets`; policy používá efektivní host parseru `pg`, chybná URL neuniká z lokální opravy. QUALITY potvrdil P1/P2 uzavřené a našel validní ne-PostgreSQL URL.
- `b8d9d91` — `fix: reject invalid database repair schemes`; lokální port repair odmítá jiná URL schémata před zápisem. QUALITY: bez nálezů v kontrolovaném rozsahu, P3 uzavřeno.
- `998cb2f` — `docs: add local operations and restore runbook`; Windows setup a backup/restore helper, AC01/AI-D01/AC24 evidence. QUALITY nalezl vzdálený Docker endpoint, riziko nedůvěryhodného restore archivu a chybějící partial cleanup.
- `72b362c` — `fix: constrain local database backup targets`; helper povoluje pouze lokální Docker endpointy, ověřuje dump před atomickým zveřejněním a varuje před restore jako superuser. QUALITY nalezl chybějící automatické pokrytí success/restore větví.
- `bfaf945` — `test: cover database helper success and restore paths`; mock testy pro backup success/failure cleanup a restore target. QUALITY nalezl chybějící assertion přesné cesty `pg_restore --list`.
- `450799b` — `test: assert backup validation target path`; test nyní porovnává kontrolní copy path s cestou `pg_restore`. QUALITY: bez nálezů v kontrolovaném rozsahu; omezení je mock-only ověření.
- `6406c59` — `docs: record verified delivery and review status`; opraven historický worklog a doplněny ověřené dílčí stavy. QUALITY: bez faktických nálezů v kontrolovaném rozsahu.
- `7e6f62a` — `feat: add tenant-scoped chains and stores`; migration 002, composite tenant FK, scoped chain/store API, `/stores` UI a PGlite tests. QUALITY nalezl permanentní initial loading state a testovací mezery pro server error/Unicode.
- `e16606e` — `fix: show reference data on initial render`; server-provided data se vykreslí ihned, network vs unreadable response jsou rozlišené a diacritika/leading zero round-trip testované. QUALITY: bez nálezů v kontrolovaném rozsahu.
- `c1f3f81` / `5d72760` — reference-data evidence a její QUALITY korekce; AC01 zůstalo částečné.
- `96cd857` — `feat: add immutable store panel revisions`; QUALITY nalezl chybějící seal enforcement pro pozdní INSERT a nepaginovanou historii.
- `10ed622` — `fix: seal panel revisions and paginate history`; QUALITY nalezl legacy-upgrade mezeru pro DB s již aplikovanou migrací 003 a možnost vložení neinitial revision.
- `5588469` — `fix: upgrade legacy panel snapshots safely`; migration 004 backfilluje/sealuje legacy data, vynucuje initial/current revision konzistenci a historii. QUALITY: bez nálezů.
- `92721b4` — `test: allow PGlite seed test under suite load`; pouze timeout PGlite testu zvýšen na 15 s bez změny asercí. QUALITY: bez nálezů.
- `148ca77` — `feat: freeze panel members in promotion revisions`; migration 005 propojuje promo draft s konkrétní sealed panel revision a zapečeťuje store membership snapshot. QUALITY nalezl bind-parameter overflow risk a stale acknowledgment při přepnutí panelu.
- `103cc0a` — `fix: bound promotion snapshots and reset panel acknowledgment`; set-based INSERT SELECT odstranil parametrický limit (regrese přes 4 682 stores) a confirmation checkbox resetuje panel change. QUALITY: bez nálezů.
- `1a80ff1` — `docs: record promotion snapshot delivery evidence`; AC17 evidence aktualizována. QUALITY našel test count chybu.
- `81908e5` — `docs: correct store panel test count`; opraveno z 6 na 12. QUALITY: bez faktických nálezů.
- `c941483` — `feat: add append-only promotion draft revisions`; immutable draft append/edit API/UI, expected-version lock, exact panel/questionnaire snapshot preservation and migration 008. QUALITY found missing revision history and stale-write 409 metadata.
- `9b659d9` — `feat: expose promotion revision history`; authorized paginated history/diff, Czech detail UI and current revision metadata in conflict response. QUALITY found ambiguous diff for distinct same-name questionnaire templates.
- `fda44da` — `fix: distinguish questionnaire revision history`; diff now includes stable scope/template key and same-name/same-version regression uses guarded questionnaire authoring services. QUALITY: no findings.

## Akceptační stav
- AC01 částečně ověřeno pro workspace/promotion, chain/store, panel a promotion snapshot membership-scoped access, composite FK a reader permissions. `tests/tenant-promotions.test.ts` (5), `tests/reference-data.test.ts` (7), `tests/store-panels.test.ts` (12), `tests/promotion-store-snapshots.test.ts` (9), `tests/promotion-form-state.test.ts` (1); HTTP smoke ověřil promotion snapshot API, `400` bez acknowledgmentu a foreign/reader přístup v dřívějších slices. Soubory/export/import/comments zatím nejsou.
- AC05/AC06 částečně ověřeno: draft edit vytvoří nový immutable revision row, panel/questionnaire snapshot se zachová nebo explicitně změní, stale `expectedVersion` vrací 409 včetně aktuální revision ID/no; history/diff je tenant-scoped a paginated. Approval route/policy, effective approved/accepted revision, return/reject decisions i agency acceptance zatím chybí.
- AC17 částečně ověřeno: promotion draft i jeho nová revize drží sealed panel revision a frozen normalized store members; PGlite ověřuje action-time `is_active` i při pozdější změně live store a historický snapshot. Migration 008 byla aplikována pouze v disposable PGlite suites, nikoli v uživatelské PostgreSQL.
- AC15 částečně ověřeno: chain-scoped paste parser a preview vypíše duplicates/unknown/unserviceable a blokuje final save, pokud zůstávají duplicity/neznámé kódy; test `store-code-preview.test.ts` 2/2. Status import/unknown status chyby zůstávají otevřené.
- AI-D01 částečně ověřeno trigery proti UPDATE/DELETE, panel/store snapshots a action-time active/serviceability, cross-tenant FK a PGlite regrese včetně 4 682 store members. Širší strukturované AI/analytics fields a kontrakty zůstávají otevřené.
- AC24 částečně ověřeno izolovaným syntetickým smoke: first setup/repair skriptu v dočasných `.env`, migrace 001, dvou-tenant seed, custom-format backup a restore do nové DB se 7 tabulkami; samostatný Next.js server ověřil login stránku, credentials provider, CSRF callback (200), session, jeden membership-scoped workspace, promo akci a anonymní API 401. První HTTP harness neměl předaný `NEXTAUTH_SECRET`, vrátil 401 a byl uklizen; opravený harness nastavil secrets v témže procesu a prošel. Testovací projekty/volume/dumpy i kopie aplikace odstraněny; původní PostgreSQL zůstal healthy a nezměněn. Čistý `npm install` ani kompletní onboarding na novém stroji ověřeny nebyly.
- Ostatní AC01–AC24 a AI-D01–AI-D08 zůstávají plánované/neověřené dle `docs/ACCEPTANCE.md`, kromě částečných položek výše.
- Aktuální plná Vitest sada: `npm test` 103/103 ve 13 souborech po migration 008, draft editor, revision history and questionnaire identity regression. `npm run typecheck`, `npm run lint`, `git diff --check` and webpack production build passed; migration 008 ran only in disposable PGlite tests, not in the local user DB.
- Store code parser: `npm test -- tests/store-code-preview.test.ts` 2/2; oddělovače comma/semicolon/whitespace/newline, leading zeros, duplicate/unknown a chain-specific lookup.
- PowerShell `tests/db-local.test.ps1` prošel: endpoint guard, failed-copy cleanup, validace před atomickým backup rename, cleanup při chybě validace a izolovaný restore target. AST parser, `docker compose config --quiet` a `git check-ignore backups/` také prošly.
- Izolovaný PostgreSQL 17 AC17 smoke aplikoval migrace 001–005, vytvořil panel s 2 stores, ověřil promotion POST `400` bez acknowledgmentu a `201` s ním; po vytvoření další panel revision promotion GET stále vracel původní panel revision a oba frozen stores. Disposable project/volume/server/copy byly odstraněny; původní DB zůstala healthy. Migration 004 legacy backfill zůstává ověřen přes PGlite (neopakován na PG legacy DB).

## Další kroky
- DEVOPS připravil Windows runbook a backup/restore helper v `README-SETUP.md` a `scripts/db-local.ps1`; syntaxe helperu, Compose config a ignore pravidlo jsou ověřené. Izolovaný smoke test uvedený výše nezasáhl původní volume.
- Další: frozen client approval policy/routes (ANY/ALL, no self-approval, return/reject, optimistic lock), agency acceptance, then material-change/cancel. Draft revision edit/history are implemented, but approval is not. Panel paste preview exists; XLSX/CSV status import remains open.
- Produkční Excel import, UPDATE/CANCEL kompatibilita, SalesApp, hosting, SSO, retence a obnova ze záloh zůstávají neověřené.
