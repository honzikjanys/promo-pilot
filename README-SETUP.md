# Lokální provoz PromoPilot (Windows)

## Předpoklady

- Windows 10/11, Node.js 24 a npm (ověřeno s Node.js 24.13.0 a npm 11.6.2; projekt verzi runtime v `package.json` nevynucuje).
- Docker Desktop se spuštěným Docker Compose pluginem; lokální databáze je PostgreSQL 17 v Compose službě `postgres`.
- Databázový port Compose se zveřejňuje pouze na `127.0.0.1`.
- PowerShell 7 (`pwsh`), pokud použiješ `scripts/db-local.ps1`.

V kořeni repozitáře spusť `npm install`. Příkaz respektuje existující `package-lock.json`.

## První lokální spuštění

1. Bez existujícího `.env` spusť `npm run local:setup`. Vytvoří lokální konfiguraci s náhodnými tajnými hodnotami a nic z nich nevypíše. Jestli `.env` existuje, příkaz skončí bez jeho změny.
2. Pro opravu již existující konfigurace spusť `npm run local:setup -- --repair-database-port`. Ověří `DATABASE_URL`, nastaví lokální port PostgreSQL na `55432` a doplní jen chybějící `DEMO_SEED_ENABLED`/`DEMO_SEED_PASSWORD`; existující hodnoty hesel zachová. Pokud `DATABASE_URL` chybí nebo není platná PostgreSQL URL, soubor nezmění. Oprava `.env` není potřeba, pokud konfigurace již odpovídá lokální Compose službě.
3. `npm run db:up` spustí lokální PostgreSQL a počká na healthcheck. Použije existující volume `promopilot-postgres`; před spuštěním ověř, že jde o tvoji lokální databázi.
4. `npm run db:migrate` aplikuje dosud nepoužité migrace.
5. `npm run db:seed` vloží syntetická demo data. Je povolen jen mimo `NODE_ENV=production`, s `DEMO_SEED_ENABLED=true` a lokální `DATABASE_URL` (`localhost`, `127.0.0.1` nebo `::1`). Výpis obsahuje demo e-maily, nikdy heslo.
6. `npm run dev` spustí Next.js; otevři `http://localhost:3000`.

### Průběžný smoke test UI

`npm run test:smoke` spustí Next.js a ověří přihlašovací obrazovku v Chromium. Používá pouze syntetickou lokální konfiguraci a stránku nepřihlašuje ani nemění databázi. Pro první běh nainstaluj prohlížeč příkazem `npx playwright install chromium`.

Pro přihlášený průchod vytvoř samostatnou syntetickou databázi. Následující PowerShell příkazy používají oddělený Compose projekt, port 55555 a náhodná hesla; nespouštěj je proti běžné vývojové ani produkční databázi:

```powershell
$dbBytes = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Fill($dbBytes)
$dbPassword = [Convert]::ToHexString($dbBytes)
$seedBytes = New-Object byte[] 32
[Security.Cryptography.RandomNumberGenerator]::Fill($seedBytes)
$seedPassword = [Convert]::ToHexString($seedBytes)
$env:POSTGRES_PORT = "55555"
$env:POSTGRES_PASSWORD = $dbPassword
$env:DATABASE_URL = "postgresql://promopilot:$dbPassword@127.0.0.1:55555/promopilot"
$env:NODE_ENV = "development"
$env:DEMO_SEED_ENABLED = "true"
$env:DEMO_SEED_PASSWORD = $seedPassword
$env:PROMOPILOT_E2E_DATABASE_URL = $env:DATABASE_URL
$env:PROMOPILOT_E2E_DEMO_PASSWORD = $seedPassword
docker compose -p promo-pilot-verification up -d --wait postgres
npm run db:migrate
npm run db:seed
npm run db:reset-demo-passwords
npm run db:seed-questionnaires
npm run test:smoke
```

DB-backed smoke ověří přihlášení syntetického účtu a zobrazení promo akce `NS-DEMO-001`. Konfigurace odmítne jiný host, port, databázi nebo uživatele; přesto používej pouze databázi vytvořenou výše. Po ověření lze odstranit pouze tento testovací projekt a jeho volume příkazem `docker compose -p promo-pilot-verification down --volumes`. Tento příkaz smaže data uvedeného testovacího projektu; nikdy jej nepoužívej pro běžný `promo-pilot` projekt.

Při opakování ve stejné PowerShell relaci znovu použij již nastavené proměnné a znovu spusť migrace, seed, reset demo hesla a smoke test. Nově vygenerované heslo nelze použít se starým PostgreSQL volume bez jeho explicitní rotace; pro čistý běh v nové relaci nejprve odstraň pouze testovací projekt příkazem uvedeným výše a pak vytvoř novou databázi.

Pokud se po změně `DEMO_SEED_PASSWORD` již vytvořené demo účty nepřihlásí novým heslem, spusť `npm run db:reset-demo-passwords`. Příkaz synchronizuje hash hesla pouze pro oba rezervované demo účty; vyžaduje `DEMO_SEED_ENABLED=true`, neprázdné `DEMO_SEED_PASSWORD`, prostředí mimo produkci a PostgreSQL na loopback adrese. Před změnou ověří oba účty i jejich členství v přesně určených demo workspaces v jedné transakci. Nemění ostatní data ani účty. Heslo ani jeho hash se nevypisují. Před spuštěním ověř, že jde o tvoji lokální databázi.

### Sdílené výchozí dotazníky

Po aplikaci migrací lze explicitně vložit nebo ověřit sdílené výchozí šablony příkazem `npm run db:seed-questionnaires`. Příkaz přijímá pouze `DATABASE_URL` směřující na `localhost`, `127.0.0.1` nebo `::1` a odmítá `NODE_ENV=production`; při opakování nepřepisuje existující sdílená mapování. Seed vytvoří publikované CDU/CDU s POS, pracovní koncepty Letákové akce a Úkolu a explicitní `NONE` pro Info o letáku. Tichou promoci nemapuje. Metodiku Letákové akce musí před publikací potvrdit agentura.

**Pozor:** kroky 3–5 mění lokální databázový volume. Tento runbook je zde nespouští. Nespouštěj migraci ani seed proti databázi, jejíž obsah nebo účel nemáš ověřený; seed není určen pro produkci.

### Demo přihlašovací údaje

Demo e-maily jsou `kam@northstar.local` a `kam@morning.local`; oběma odpovídá `DEMO_SEED_PASSWORD` z lokálního `.env`. Heslo si zobraz pouze lokálně otevřením `.env` v editoru a přečtením příslušné hodnoty při přihlašování. Nevypisuj `.env` příkazem, do terminálu, logu ani screenshotu a nikomu ho neposílej. Seed při opakování existujícím účtům heslo nemění; změna hodnoty v `.env` sama o sobě již vytvořené účty nepřihlásí novým heslem.

## Agenturní portál a XLSX export

Export vyžaduje migrace 001–012. Před jejich aplikací ověř lokální databázi a vytvoř zálohu postupem níže. V této etapě vývoje nebyly migrace aplikovány na uživatelský volume.

Prvního správce agentury lze jednorázově nastavit pro existující účet příkazem `npm run db:bootstrap-agency-admin -- --email existujici@uzivatel.cz`. Příkaz mění oprávnění daného účtu, nikoli jeho heslo; odmítá produkční prostředí, vzdálenou PostgreSQL i již existujícího prvního správce. Spusť jej pouze po ověření cílové lokální DB a identity účtu. Demo účty se automaticky nepovyšují. Bootstrap zde nebyl spuštěn.

Správce v `/agency/admin` přiřadí existujícího uživatele jako koordinátora konkrétnímu workspace podle jeho slugu. Správce tím sám nezíská právo číst ani exportovat klientské zadání. Koordinátor v `/agency` pracuje jen s přiřazenými prostory.

Pro klientem schválenou a agenturou přijatou účinnou revizi lze vytvořit jednu dávku **PromoPilot kanonický XLSX v1**. Sešit obsahuje listy `Promotion Revision` a `Store Snapshot`: přesnou revizi, operaci CREATE/CHANGE/CANCEL, důvod, dotazník a zmrazené prodejny. Jde o vlastní datový kontrakt PromoPilot, ne potvrzený importní formát SalesApp. **Referenční promoplán — neověřený** je viditelný, ale generování je zablokované.

Dávka ukládá původní bytes a SHA-256 do neveřejné DB; opětovné autorizované stažení vrací stejný soubor i po změně akce. Stažení mění pouze dávku na `DOWNLOADED`. Následné ruční potvrzení nahrání je tvrzení koordinátora v PromoPilot, nikoli ověření stavu SalesApp. Potvrzení starší dávky neoznačí novější revizi za předanou.

Limity exportu: jedna revize na dávku, 1–10 000 prodejen, nejvýše 32 767 jednotek UTF-16 na textovou buňku a 10 MiB textu i výsledného souboru. Nepřenosný obsah se odmítne bez zkrácení a bez uložení dávky. Hromadný/rozdílový export, samostatný průvodce náhledem exportu a přenos příloh zatím chybí. Samostatný status import je popsán níže.

## Import výsledných statusů

Import v `/agency/imports` vyžaduje migrace 001–013 a koordinátora výslovně přiřazeného ke zvolenému pracovnímu prostoru. Workspace určuje uživatel v autorizovaném výběru, nikoli obsah souboru. Migrace 013 zde nebyla aplikována na uživatelskou DB.

Vyber soubor, pojmenuj zdrojový systém (např. `manual-control`) a načti sloupce. CSV přijímá UTF-8 včetně BOM, čárku, středník nebo tabulátor a uvozované hodnoty; nejednoznačný oddělovač zvol ručně. U XLSX nejprve vyber konkrétní list a znovu načti sloupce. Potom přiřaď hlavičky polím a každou hodnotu zdrojového statusu výslovně mapuj na `OK`, `PARTIAL`, `ISSUE`, `UNKNOWN` nebo `NOT_APPLICABLE`.

Minimální syntetický příklad (kódy musí existovat ve zmrazeném přijatém rozsahu):

```csv
promotion_code;chain_code;store_code;observed_at;status;source_record_id
DEMO-001;BIL;00123;2026-01-12T10:00:00+01:00;OK;control-001
```

Čas přijímá pouze ISO text s explicitním offsetem nebo `Z`; samotné datum `YYYY-MM-DD` se ukládá s přesností data, nikoli jako přesná půlnoc. V XLSX musí být všechny buňky textové; excelová čísla/datumové buňky a lokální datumové formáty se odmítají. Kódy prodejen uchovávej jako text s úvodními nulami.

Vytvoření náhledu ještě nevkládá pozorování. Náhled ukáže chyby, duplicity a kontroly mimo termín. Celá dávka se potvrdí atomicky až bez chyb; kontroly mimo termín navíc vyžadují potvrzení a zdůvodnění. Budoucí čas je chyba. Bez `promotion_revision` je výsledek označen „Revize výsledku neověřena“ a rozsah se ověřuje proti právě přijaté revizi; změna rozsahu mezi náhledem a potvrzením vyžaduje nový náhled.

`source_record_id` je unikátní v rámci workspace a zdroje. Stejný obsah je duplicita beze změny; jiný obsah pod stejným ID vyžaduje dosud nepodporovanou opravu a import se zablokuje. Bez ID se používá SHA-256 uspořádaných, oříznutých původních polí, zdroje a normalizovaného času/statusu; hash nezahrnuje dávku, čas nahrání ani odvozenou revizi. Rozporné výsledky ve stejném čase či nejednoznačném dni se neslučují náhodně. Poslední pozorování se vybírá podle času kontroly, nikoli pořadí importu. `NOT_APPLICABLE` samo o sobě není schválená výjimka pro metriky.

V přehledu je poslední pozorování i celá historie, zdroj, přesnost kontroly, důvod a bezpečný odkaz. Odkazy na důkazy musí být HTTP(S) bez přihlašovacích údajů, query i fragmentu; server je nestahuje.

Limity: 5 MiB soubor, 1 000 datových řádků, 32 sloupců a 4 000 znaků v buňce. XLSX preflight kontroluje všechny listy; odmítá makra, formule, rich text, sloučené buňky, externí objekty, neplatné rozsahy a ID listů mimo 1–32. ZIP má nejvýše 256 položek a 20 MiB rozbaleného obsahu. Částečné importy, aktualizační opravy a uložené opakovaně použitelné profily zatím nejsou dostupné; mapování každé dávky je neměnné.

## Lokální záloha a obnova pro ověření

Záloha čte pouze databázi lokální Compose služby `postgres`. Helper nepoužívá `npm`, nespouští službu, migraci ani seed. Zálohy mohou obsahovat citlivá lokální data; ukládej je chráněně. Složka `backups/` je ignorována Gitem.

**Bezpečnost obnovy:** restore-check není sandbox. `pg_restore` běží jako nakonfigurovaný PostgreSQL superuser. Obnovuj pouze dumpy, které jsi sám vytvořil nebo jim plně důvěřuješ; tento postup nečiní škodlivé archivy bezpečnými. Obnova vždy používá novou náhodně pojmenovanou databázi a nikdy nemaže ani nepřepisuje existující databázi.

Helper ověřuje endpoint právě zvoleného Docker CLI kontextu před jakýmkoli Compose příkazem. Přijímá pouze lokální Windows named pipe nebo lokální Unix socket; kontext zvolený přes `DOCKER_CONTEXT` je podporován jen tehdy, pokud jeho endpoint projde touto kontrolou. Jakékoli nastavené `DOCKER_HOST` helper odmítne, i kdyby ukazovalo na loopback; TCP endpointy nejsou podporovány. Vzdálený nebo nečitelný kontext skončí pevnou obecnou chybou bez výpisu endpointu.

V kořeni repozitáře, když už lokální PostgreSQL běží:

```powershell
pwsh -NoProfile -File .\scripts\db-local.ps1 -Action backup
```

Helper vytvoří `backups/promopilot-<čas>-<id>.dump` ve formátu PostgreSQL custom (`pg_dump -Fc`); neukládá heslo do souboru ani výstupu. Obnova pro ověření vyžaduje cestu k dumpu:

```powershell
pwsh -NoProfile -File .\scripts\db-local.ps1 -Action restore-check -DumpPath .\backups\promopilot-<čas>-<id>.dump
```

Restore-check vytvoří novou databázi s náhodným názvem `promopilot_restore_check_<id>`, obnoví do ní dump a ověří počet tabulek. Nikdy nepřijímá cílový název databáze, nemaže databáze a neobnovuje do `promopilot`. Dočasná databáze po ověření zůstane pro inspekci; jméno vypíše helper. Odstraň ji až po kontrole, pouze pod přesně vypsaným názvem, například:

```powershell
$temporaryDatabase = 'promopilot_restore_check_<id-vypsané-helperem>'
docker compose exec -T postgres sh -c "PGPASSWORD=`\"`$POSTGRES_PASSWORD`\" dropdb -h 127.0.0.1 -U promopilot $temporaryDatabase"
```

Před tímto úklidem zkontroluj název proti výstupu helperu; nikdy jej nenahrazuj `promopilot`. Dump je záloha jedné databáze, neobsahuje globální role PostgreSQL. Tento postup zde nebyl spuštěn proti stávající databázi.

# Parta agentů pro VS Code + GitHub Copilot
Připraveno 12. 10. 2026. Výchozí setup: jeden LEAD a tři specialisté. Soubory `.agent.md` obsahují zároveň konfiguraci i „soul“ (roli, zásady, pracovní postup a formát výsledku). Samostatný `SOUL.md` není nutný a VS Code jej automaticky nepřebírá jako definici agenta.

## Lokální demo data
`npm run local:setup` vytvoří nový `.env` s náhodným lokálním `DEMO_SEED_PASSWORD` a `DEMO_SEED_ENABLED=true`. Příkaz tajné hodnoty nevypisuje. Pokud `.env` už existuje a potřebujete opravit port databáze, spusťte `npm run local:setup -- --repair-database-port`. Repair zachová stávající řádky a hodnoty; chybějící `DEMO_SEED_ENABLED=true` a náhodné `DEMO_SEED_PASSWORD` doplní, ale již nastavené demo hodnoty nepřepíše.

Pro zapnutí seede ve stávající instalaci otevřete `.env` v editoru, nastavte `DEMO_SEED_ENABLED=true` (přepište případné `false`) a uložte. Heslo najdete jako hodnotu `DEMO_SEED_PASSWORD` ve stejném lokálním `.env`; přečtěte ho přímo v editoru při přihlášení, nevypisujte ho příkazem ani jej nesdílejte.

`npm run db:seed` vyžaduje `NODE_ENV` jiné než `production`, `DEMO_SEED_ENABLED=true`, neprázdné `DEMO_SEED_PASSWORD` a PostgreSQL na `localhost`, `127.0.0.1` nebo `::1`. Seed vypíše e-mail demo účtů, nikoli heslo. Opakovaný seed existujícím účtům heslo nezmění.

## 1. Instalace ve Windows
1. Aktualizuj VS Code a dostupné Copilot rozšíření. Přihlas se stejným GitHub účtem, na kterém máš Copilot Pro+. V účtu ověř, že Copilot funguje a nabízí modely.
2. Nainstaluj Git, pokud ho nemáš. Otevři ve VS Code složku skutečného projektu (File → Open Folder), ideálně kořen Git repozitáře. Používej vývojovou větev.
3. Rozbal balíček mimo projekt. Obsah `agent-party` zkopíruj do kořene projektu: `.github` a `docs/ai`. Pokud stejné soubory již existují, sluč pravidla ručně; nepřepisuj týmové nastavení. Nezakládej novou `.github` uvnitř existující `.github`.
4. Vyplň `docs/ai/PROJECT.md`. Přesné příkazy může nejprve zjistit LEAD v bootstrap úkolu níže. Tajné hodnoty sem nepatří.
5. Ulož soubory. Pokud se agenti neobjeví, spusť Ctrl+Shift+P → Developer: Reload Window.
6. Ctrl+Shift+P → Chat: Open Agents window. New Session → vyber složku projektu. V Session Target vyber Copilot; v nabídce agentů LEAD. V Customizations → Agents ověř čtyři definice.
7. Pokud Agents Window není v tvé instalaci dostupné, použij Chat vedle editoru. Pro přesně definované VS Code nástroje zvol Local harness, pokud jej tvoje verze nabízí. Názvy a dostupnost ovládacích prvků závisejí na verzi a harnessu.

## 2. Nástroje a rozdíly mezi harnessy
Balíček používá VS Code skupiny nástrojů `read`, `search`, `edit`, `execute`, `agent`. Nejvýslovněji je lze kontrolovat v Local session. LEAD má delegování; specialisté další agenty nespouštějí. QUALITY má terminál a editaci pro testy; DEVELOPER pro implementaci; jejich omezení na konkrétní soubory jsou instrukce, nikoli systémová izolace.
V Local otevři Configure Tools a ověř Run Subagent (`agent/runSubagent`), čtení, hledání, editaci a terminál. Pokud chybí terminál, přidej skutečný nástroj z nabídky daného harnessu do frontmatteru přes editor Customizations; názvy nevymýšlej. Nedostupné nástroje VS Code ignoruje.
Copilot v Agents Window deleguje přes Copilot SDK. Podpora konfigurace/nástrojů se může lišit od Local; proveď smoke test. Při chybě použij Local pro toto orchestrace schéma, nebo vytvoř agentovi konfiguraci přes Customizations z aktuálně nabízených nástrojů. Nezapínej historické experimentální přepínače z náhodných návodů. Tento balíček nevyžaduje CLI, MCP, další API klíče ani automatické schvalování příkazů.
Soubor `.github/copilot-instructions.md` poskytuje společná pravidla. Agentní těla je navíc výslovně požadují přečíst. Automatické zohlednění ověř bootstrapem; při potřebě připoj soubor jako kontext.

## 3. Modely a náklady
V agentních souborech záměrně není `model`: použij model dostupný v tvém pickeru. Pro LEAD zvol schopný model pro uvažování, pro implementaci model pro kód, pro review můžeš vybrat jiný dostupný model. Dostupnost a účtování ověř ve svém účtu; Pro+ neznamená neomezenou agentní práci.
Pokud chceš model fixovat, přidej do YAML např. `model: 'PŘESNÝ NÁZEV Z PICKERU'` a nahraď zástupný text. Ověř samostatně i subagentní běh. V Local může být volba omezena cenovou třídou hlavního modelu.
Volitelně v Local nastav `chat.subagents.showCreditUsage` na true pro viditelnost využití. `chat.subagents.allowInvocationsFromSubagents` ponech false; pro tento setup rekurze nemá přínos. Settings JSON slučuj s existujícím nastavením, ne nahrazuj celý soubor.
Pro drobnou opravu stačí LEAD. Pro běžnou funkci použij LEAD + DEVELOPER + QUALITY. Nepovolávej všechny čtyři ke každému úkolu.

## 4. První ověření konfigurace
Vyber LEAD a vlož:
```
Ověř bootstrap této party. Zatím neměň produkční kód.
Přečti společné instrukce a PROJECT.md. Zjisti skutečný stack a příkazy.
Použij DEVELOPER jako skutečného subagenta k read-only mapě projektu.
Použij QUALITY jako skutečného subagenta ke kontrole současného rozsahu testů.
Vrať jejich jména a konkrétní výsledky. Pokud delegování není dostupné,
přiznej to a uveď chybějící nástroj. Po jejich dokončení doplň PROJECT.md
jen ověřenými fakty a označ neznámé hodnoty.
```
Úspěch: vidíš skutečná volání subagentů, vrácené soubory odpovídají repozitáři a plán obsahuje reálné příkazy. Samotné tvrzení „zapojil jsem architekta“ nestačí. Následně zadej malou funkci na vývojové větvi a sleduj diff i provedené kontroly.

## 5. Každodenní zadání
```
LEAD, implementuj [funkci]. Uživatel musí být schopen [výsledek].
Akceptační kritéria: [3–5 konkrétních bodů].
Omezení: [kompatibilita, rozsah, rozpočet].
Použij relevantní specialisty, testy a nezávislé review.
Ve společném stromu implementuj postupně. Dokonči lokální ověření,
vrať přehled změn a omezení. Bez push, merge a deploy.
```
Pro SalesApp Vision například: „Přidej ruční opravu rozpoznaného produktu u označeného boxu na fotografii regálu. Ověř nejprve existující datový model a API. Výběr musí zachovat box, změna se má uložit, chyba uložení nesmí ztratit původní stav a nesmí dovolit přístup do jiného projektu.“ Doplnit skutečné akceptační podmínky produktu.
Pro chybu napiš reprodukci, očekávané/chybné chování a log bez tajných údajů. Pro SQL přidej schéma, verzi MySQL, velikost tabulek a dostupné EXPLAIN.

## 6. Spolupráce a souběžné sessions
Výchozí tok: LEAD upřesní zadání a navrhne kontrakty → DEVELOPER implementuje → QUALITY otestuje a zkontroluje → DEVELOPER opraví nálezy → LEAD ověří integraci. DEVOPS vstupuje při změně prostředí či vydání.
Role nejsou čtyři trvale běžící procesy. Agent je instrukční konfigurace; LEAD spouští specialisty podle úkolu. Handoffs jsou tlačítka pro přepnutí role, ne autonomní koordinace. Balíček proto nespoléhá na jejich automatické řetězení.
Pro paralelní implementaci použij samostatné worktrees. Příklad v terminálu z čistého hlavního repozitáře (názvy musí být volné):
```powershell
git worktree add ../project-ui -b ai/ui
git worktree add ../project-api -b ai/api
```
Nejprve měj konfiguraci party v commitnutém výchozím stavu, jinak ji nové worktrees nezdědí. V každé session vyber její skutečnou složku. Každé větvi dej jednoho vlastníka, přesný rozsah a stejný API kontrakt. Nesdílej worklog se stejným ID. Po dokončení zkontroluj diff, proveď lokální commity a integruj větve do integrační větve pomocí Git merge nebo cherry-pick; konflikty řeš před další prací. Po spojení spusť integrační kontroly. Ani různé větve v jednom adresáři neposkytují izolaci.

## 7. Řešení problémů
| Problém | Postup |
|---|---|
| Agenti se nezobrazují | Ověř kořen workspace, `.github/agents/*.agent.md`, vybraný harness, YAML a reload. |
| LEAD nedeleguje | V Local ověř Run Subagent a požádej o konkrétního specialistu. Zkontroluj přesná velká jména v `agents`. V Copilot ověř SDK delegování smoke testem. |
| Nástroj nefunguje | Dostupné názvy zjisti v Configure Tools/Customizations dané session. Nedostupný nástroj je ignorován. |
| Model odmítá běh | Použij nabídnutý model nebo odstraň pevný `model`; ověř účet a limity. |
| Agent přepisuje cizí soubory | Zastav zápis, prohlédni diff a vrať jen jeho změny. Přiděl jeden zapisující proces nebo samostatný worktree. |
| QUALITY hlásí úspěch bez příkazu | Vyžádej skutečný výstup ověření; neprovedené kontroly označ jako neověřené. |
| Chat ztratil kontext | Dej LEAD přečíst PROJECT.md a worklog; při novém delegování předávej kompletní stručný kontrakt. |

## 8. Zdroje a omezení ověření
Konfigurace vychází z aktuální oficiální dokumentace. Balíček byl strukturálně ověřen; nemohl být spuštěn ve tvé instalaci VS Code ani na tvém projektu. Bootstrap ověřuje skutečnou kompatibilitu.
- https://code.visualstudio.com/docs/agent-customization/custom-agents
- https://code.visualstudio.com/docs/agents/run/subagents
- https://code.visualstudio.com/docs/agents/run/agents-window

## Přechod z předchozího setupu se sedmi agenty
Nahraď starý `lead.agent.md` novým. Odstraň staré definice `architect.agent.md`, `frontend.agent.md`, `backend.agent.md`, `qa.agent.md` a `reviewer.agent.md` z `.github/agents`; pokud je chceš archivovat, přesuň je mimo tuto složku. Přidej `developer.agent.md` a `quality.agent.md`. DEVOPS můžeš nahradit přiloženou verzí. Zachovej vyplněný PROJECT.md a existující worklog; šablony nesmějí přepsat tvoje data. Společná pravidla sluč. Potom reloadni okno a vytvoř novou session LEAD. Jinak by VS Code dál nabízel staré agenty.

## Rozdělení odpovědností
| Agent | Co vlastní |
|---|---|
| LEAD | Zadání, architekturu, delegování a integraci |
| DEVELOPER | Frontend, backend, databázi a opravy |
| QUALITY | Nezávislé akceptační testy, review a bezpečnost |
| DEVOPS | Prostředí, CI a přípravu vydání podle potřeby |
