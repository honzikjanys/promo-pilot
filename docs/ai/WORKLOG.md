# PromoPilot — worklog

## Zadání a akceptační kritéria
- Autoritativní produktové zadání: `docs/ai/PROJECT.md`, verze 1.2, kapitoly 1–21.
- Samostatný `PromoPilot-Zadani-pro-AI-agenty.md` a `AGENTS.md` nejsou v repozitáři. Dostupné společné instrukce a agentní profily byly přečteny.
- Průběžná matice: `docs/ACCEPTANCE.md`, kritéria AC01–AC24 a AI-D01–AI-D08.
- SalesApp API a produkční XLSX kontrakt chybí; pracovní XLSX profil musí být označen jako neověřený.

## Ověřený kontext a předpoklady
- Repo původně obsahovalo jen `.github/`, `docs/ai/` a `README-SETUP.md`; žádný aplikační kód ani závislosti.
- Git: `main`, bez existujících commitů a bez dosažitelného `origin/main`; všechny původní soubory jsou necommitnuté a byly zachovány.
- Dostupné: Node.js, npm, Docker CLI. `rg` není dostupný. `docker info` selhal, protože Docker Desktop Linux engine/daemon neběží. PostgreSQL server ani `psql` nebyly nalezeny.
- Návrh: TypeScript/React/Node modulární monolit s PostgreSQL a Compose odpovídá návrhu zadání; lokální databázové ověření čeká na spuštění Dockeru.
- Nejsou k dispozici uživatelské referenční XLSX soubory; používají se pouze syntetická testovací data.

## Plán a vlastnictví souborů
- LEAD: `docs/ARCHITECTURE.md`, `docs/ACCEPTANCE.md`, tento worklog a integrace.
- DEVELOPER: aplikační zdroj, migrace, UI/API a jejich testy podle architektonického kontraktu.
- QUALITY: nezávislé review/test plán a pouze přidělená testovací dokumentace/fixtures.
- DEVOPS: runtime, Compose, CI a provozní dokumentace; bez produkčního nasazení.
- Etapy a gate jsou v `docs/ARCHITECTURE.md` (foundation → planning → workflow → delivery → results → release candidate).

## API / datové kontrakty
- Základní architektura, datové invarianty, stavy, scope/role, REST resource kontrakt a chyby: `docs/ARCHITECTURE.md`.
- Neměnné schválené revize, snapshoty, importní provenance, exportní batch a izolace klientů jsou povinné.
- AI datový základ se implementuje bez AI runtime, forecastu, automatického doporučování či AI UI.

## Implementace a předání
- Dokončeno: repository inventura a technický kontrakt (discovery dokumentace).
- Čeká na delegované vertikální implementační etapy a jednotlivá QUALITY předání.

## Testy — příkaz, výsledek, omezení
- `git status --short --branch`: čistý strom před úpravou; repo bez commitů, remote tracking branch nedostupná.
- `Get-Command node, npm, docker, psql`: Node/npm/Docker CLI dostupné; `psql` chybí.
- `docker info --format '{{.ServerVersion}}'`: selhalo; Docker daemon není spuštěný.
- Editor diagnostics pro `docs/ARCHITECTURE.md`: bez chyb.
- Zatím není k dispozici aplikace, proto žádné testy produktu nelze tvrdit jako provedené.

## Review a opravy
- QUALITY review zatím neprovedeno. Každá dokončená část vyžaduje oddělené ověření a případné opakování po opravách.

## Výsledek a zbývající kroky
- Implementováno: discovery/architektonické podklady a sledovací matice; aplikace zatím implementována není.
- Blokace lokálního runtime: spusťte Docker Desktop, aby šla ověřit databáze/Compose.
- Další: vytvořit runnable foundation, přidat syntetický dvouklientský seed, testovat tenant izolaci, a postupovat etapami. Produkční exportní kompatibilita, SalesApp, produkční hosting/SSO/retence zůstávají neověřené.
