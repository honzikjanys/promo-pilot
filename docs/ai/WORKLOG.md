# PromoPilot — worklog

## Aktuální checkpoint — 2026-10-14
- Dotazníkový backend/versioning/mappings: `cd29e83`; promotion snapshot integration: `877d87b`; questionnaire library/editor, copy/version/publish, mapping UI, numeric unit/min/max, safe condition groups and local preview: `b33968f`; QUALITY fixes for stale hidden answers, forward references and integer semantics: `38cfe49`. PGlite migration backfill regression: `d6be17e`; local demo credential reset was separately reviewed and run only against the verified loopback DB in `926162a`.
- AC02/AC03/AC04 jsou částečné dle `docs/ACCEPTANCE.md`: default+immutable snapshot a editor/copy fungují; question-type destruktivní změna potvrzuje ztrátu možností/číselných metadat; preview podmínek/required větví funguje; promotion-level type/material-change proposal, workflow odpovědí, UI type mapping automation tests and visual E2E remain open.
- `npm test`: 94/94 ve 13 souborech; focused questionnaire editor/preview cases included. `npm run typecheck`, `npm run lint`, `git diff --check` a izolovaný Next 16 webpack production build prošly po posledním fixu. Browser automation/screenshot nebyly dostupné.
- Ponechané necommitnuté cizí změny: `.env.example`, `tsconfig.json`, `vitest.config.ts`; nebyly čteny/upravovány/staged v rámci této editor práce. Žádný production deploy ani push.
- Další: questionnaire UI HTTP/browser regression pokud bude dostupná automatizace; poté schvalování klientem, agency acceptance/material-change, bezpečný XLSX export/import, attachments, observations/issues. AI runtime/forecast/UI zůstávají mimo rozsah.

## Historický checkpoint — 2026-10-14, před questionnaire editor
- Questionnaire backend je v `cd29e83`, promotion draft binding a frozen questionnaire version/definition snapshot v `877d87b`, legacy migration-007 backfill regression v `d6be17e` (QUALITY uzavřel P3 bez nálezů) a demo login sync v `926162a`. Published versions jsou immutable; AUTO řeší workspace-over-global mapping, explicit NONE a Tichá zůstává UNCONFIGURED.
- AC02/AC04 jsou částečně ověřené: published shared/workspace versiony, mapping precedence, promotion questionnaire snapshot a safe condition graph validation fungují; editor, interactive conditional preview/evaluation zatím chybí. AC17 je částečné, protože promotion draft zmrazuje panel/store scope, ale schválení/přijetí a návrh material change ještě nejsou implementované.
- `npm test`: 78/78 v 11 souborech; questionnaire focused 15/15 a promotion snapshot focused 8/8; typecheck, lint a izolovaný Next 16 webpack build prošly. Disposable PostgreSQL 17/HTTP smoke aplikoval migrace 001–007 a ověřil default CDU snapshot, workspace override snapshot, explicit NONE, Tichá UNCONFIGURED a zobrazení možností ve formu; testovací volume/server/copy byly odstraněny.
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

## Akceptační stav
- AC01 částečně ověřeno pro workspace/promotion, chain/store, panel a promotion snapshot membership-scoped access, composite FK a reader permissions. `tests/tenant-promotions.test.ts` (5), `tests/reference-data.test.ts` (7), `tests/store-panels.test.ts` (12), `tests/promotion-store-snapshots.test.ts` (9), `tests/promotion-form-state.test.ts` (1); HTTP smoke ověřil promotion snapshot API, `400` bez acknowledgmentu a foreign/reader přístup v dřívějších slices. Soubory/export/import/comments zatím nejsou.
- AC17 částečně ověřeno: promotion draft ukládá přesnou sealed panel revision a frozen normalized store members; PGlite/HTTP smoke ověřil, že další panel revision nezmění akční snapshot. Explicitní approval/acceptance flow pro „přijatou akci“ zatím chybí.
- AC15 částečně ověřeno: chain-scoped paste parser a preview vypíše duplicates/unknown/unserviceable a blokuje final save, pokud zůstávají duplicity/neznámé kódy; test `store-code-preview.test.ts` 2/2. Status import/unknown status chyby zůstávají otevřené.
- AI-D01 částečně ověřeno trigery proti UPDATE/DELETE, panel/store snapshots a action-time active/serviceability, cross-tenant FK a PGlite regrese včetně 4 682 store members. Širší strukturované AI/analytics fields a kontrakty zůstávají otevřené.
- AC24 částečně ověřeno izolovaným syntetickým smoke: first setup/repair skriptu v dočasných `.env`, migrace 001, dvou-tenant seed, custom-format backup a restore do nové DB se 7 tabulkami; samostatný Next.js server ověřil login stránku, credentials provider, CSRF callback (200), session, jeden membership-scoped workspace, promo akci a anonymní API 401. První HTTP harness neměl předaný `NEXTAUTH_SECRET`, vrátil 401 a byl uklizen; opravený harness nastavil secrets v témže procesu a prošel. Testovací projekty/volume/dumpy i kopie aplikace odstraněny; původní PostgreSQL zůstal healthy a nezměněn. Čistý `npm install` ani kompletní onboarding na novém stroji ověřeny nebyly.
- Ostatní AC01–AC24 a AI-D01–AI-D08 zůstávají plánované/neověřené dle `docs/ACCEPTANCE.md`, kromě částečných položek výše.
- Plná Vitest sada po AC17: standardní paralelní `npm test` 51/51 v 8 souborech. `npm run typecheck`, `npm run lint`, `git diff --check` a izolovaný production webpack build prošly; build zahrnul migration 005 a promotion snapshot UI/API bez zásahu do živé root `.next/dev` cache.
- Store code parser: `npm test -- tests/store-code-preview.test.ts` 2/2; oddělovače comma/semicolon/whitespace/newline, leading zeros, duplicate/unknown a chain-specific lookup.
- PowerShell `tests/db-local.test.ps1` prošel: endpoint guard, failed-copy cleanup, validace před atomickým backup rename, cleanup při chybě validace a izolovaný restore target. AST parser, `docker compose config --quiet` a `git check-ignore backups/` také prošly.
- Izolovaný PostgreSQL 17 AC17 smoke aplikoval migrace 001–005, vytvořil panel s 2 stores, ověřil promotion POST `400` bez acknowledgmentu a `201` s ním; po vytvoření další panel revision promotion GET stále vracel původní panel revision a oba frozen stores. Disposable project/volume/server/copy byly odstraněny; původní DB zůstala healthy. Migration 004 legacy backfill zůstává ověřen přes PGlite (neopakován na PG legacy DB).

## Další kroky
- DEVOPS připravil Windows runbook a backup/restore helper v `README-SETUP.md` a `scripts/db-local.ps1`; syntaxe helperu, Compose config a ignore pravidlo jsou ověřené. Izolovaný smoke test uvedený výše nezasáhl původní volume.
- Další: dotazníkové knihovna/verzování a bezpečný editor, potom klientské schvalování/agenturní přijetí a material-change workflow. Panel paste preview je dostupné; XLSX/CSV status import je stále otevřený. Změna panelu zatím nevytváří návrh nové promo revision, protože material-change workflow ještě chybí.
- Produkční Excel import, UPDATE/CANCEL kompatibilita, SalesApp, hosting, SSO, retence a obnova ze záloh zůstávají neověřené.
