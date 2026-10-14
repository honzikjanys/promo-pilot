# PromoPilot — worklog

## Zadání a akceptační kritéria
- Autoritativní produktové zadání: `docs/ai/PROJECT.md`, verze 1.2, kapitoly 1–21. Samostatný `PromoPilot-Zadani-pro-AI-agenty.md` není v dostupném workspace.
- Průběžná matice: `docs/ACCEPTANCE.md`, AC01–AC24 a AI-D01–AI-D08. Kritéria se označují jako ověřená pouze po konkrétním důkazu.
- SalesApp API ani cílový produkční XLSX kontrakt nejsou dodány. Produkční kompatibilita zůstává neověřená; pracovní profil se nesmí vydávat za potvrzený.
- Bez veřejného/produkčního nasazení. Nejsou dostupná referenční klientská XLSX data; testy používají syntetické hodnoty.

## Ověřený kontext
- Stack: Next.js 16.4.0, React 19.3.0, TypeScript 5.9.3, NextAuth 4.24.15, PostgreSQL 17 Alpine, Docker Compose; npm skripty jsou v `package.json`.
- Aplikace obsahuje přihlášení, workspace membership, konceptovou promo akci, řetězce/prodejny a append-only store panel revisions, scoped workspace/promotion/reference/panel endpointy, migrace 001–003 a dvě oddělená demo klientská data. Promotion revision zatím panel snapshot nereferencuje. Workflow, dotazníky, bulk store-code import, soubory, export/import, výsledky a issues ještě implementované nejsou.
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

## Akceptační stav
- AC01 částečně ověřeno pro workspace/promotion, chain/store a panel membership-scoped access, composite FK a reader permissions. `tests/tenant-promotions.test.ts` (5), `tests/reference-data.test.ts` (7), `tests/store-panels.test.ts` (6), parser tests (2), HTTP smoke: requester create 201/201, `00017` preservation, duplicate 409, cross-tenant 404, reader 403, anonymous 401. Soubory/export/import/comments zatím nejsou.
- AC17 částečně ověřeno immutable store panel revisions: update vytvoří další revizi a nemění historický frozen store snapshot. Promotion revision zatím panel revision nereferencuje, proto accepted-action snapshot chybí.
- AI-D01 částečně ověřeno trigery proti změně/smazání promotion a store panel revisions; další číselníkové klasifikace a vazby do promotion snapshots chybí.
- AC24 částečně ověřeno izolovaným syntetickým smoke: first setup/repair skriptu v dočasných `.env`, migrace 001, dvou-tenant seed, custom-format backup a restore do nové DB se 7 tabulkami; samostatný Next.js server ověřil login stránku, credentials provider, CSRF callback (200), session, jeden membership-scoped workspace, promo akci a anonymní API 401. První HTTP harness neměl předaný `NEXTAUTH_SECRET`, vrátil 401 a byl uklizen; opravený harness nastavil secrets v témže procesu a prošel. Testovací projekty/volume/dumpy i kopie aplikace odstraněny; původní PostgreSQL zůstal healthy a nezměněn. Čistý `npm install` ani kompletní onboarding na novém stroji ověřeny nebyly.
- Ostatní AC01–AC24 a AI-D01–AI-D08 zůstávají plánované/neověřené dle `docs/ACCEPTANCE.md`, kromě částečných položek výše.
- Plná Vitest sada: 35/35 při `npm test -- --maxWorkers=1`; v default paralelním běhu jedno seed PGlite testování překročilo 5s timeout (34/35), samostatně jeho suite prošla 13/13. `npm run typecheck` a `npm run lint` prošly; izolovaný production webpack build zahrnul oba panelové routy a `/stores` bez zásahu do živé root `.next/dev` cache.
- PowerShell `tests/db-local.test.ps1` prošel: endpoint guard, failed-copy cleanup, validace před atomickým backup rename, cleanup při chybě validace a izolovaný restore target. AST parser, `docker compose config --quiet` a `git check-ignore backups/` také prošly.
- Izolovaný end-to-end DB + HTTP smoke, dočasný first-setup/repair smoke a panel workflow smoke prošly na syntetických datech. Panel HTTP ověřil `400` bez acknowledgmentu neservisovatelné prodejny, create `201`, revision 2/history, stale `409`, reader `403`, foreign tenant `404` a `/stores` `200`. Test volumes a kopie aplikace byly odstraněny; původní DB zůstala healthy. Smoke nepokrývá čistou instalaci závislostí ani celý onboarding postup.

## Další kroky
- DEVOPS připravil Windows runbook a backup/restore helper v `README-SETUP.md` a `scripts/db-local.ps1`; syntaxe helperu, Compose config a ignore pravidlo jsou ověřené. Izolovaný smoke test uvedený výše nezasáhl původní volume.
- Další: přidat panely a immutable snapshot prodejen na promotion revision (AC17), hromadné vložení kódů s viditelnými neznámými/neservisovanými prodejnami, a potom dotazníkové verzování a schvalovací workflow.
- Produkční Excel import, UPDATE/CANCEL kompatibilita, SalesApp, hosting, SSO, retence a obnova ze záloh zůstávají neověřené.
