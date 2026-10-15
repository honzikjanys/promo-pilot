# Akceptační matice PromoPilot

Stav je průběžný. `Plánováno` znamená, že kritérium ještě není implementováno ani ověřeno. Ověření vyžaduje konkrétní testovací důkaz; plán nebo dokumentace se za splnění funkčního kritéria nepovažují.

| ID | Očekávaný výsledek | Implementace / test | Stav |
|---|---|---|---|
| AC01 | Klient A nemůže načíst detail, soubor, export, import ani komentář klienta B změnou ID. | Částečně: workspace/promotion i chain/store endpointy kontrolují membership; DB FK brání cross-workspace revision/chain vazbě. `tests/tenant-promotions.test.ts` (5) a `tests/reference-data.test.ts` (7); HTTP smoke ověřil requester chain/store 201/201, `00017` round-trip, duplicate 409, cross-tenant 404, reader 403 a anonymní API 401. Soubory, exporty, importy a komentáře zatím neexistují. | Částečně ověřeno |
| AC02 | CDU dostane výchozí dotazník; úprava kopie nemění šablonu. | Částečně: CDU shared default map, workspace override/NONE, promotion questionnaire snapshot, version library/editor, copy-to-workspace, draft/publish immutability jsou implementovány a PGlite-tested. Copy/editor nebyly ověřeny browser E2E a material promotion-change flow chybí. | Částečně ověřeno |
| AC03 | Změna typu nepřepíše vlastní otázky bez potvrzení. | Částečně: questionnaire question-type změna potvrzuje odstranění možností/číselných metadat a její helper je unit-tested. Změna typu existující promo akce a proposal/new revision flow nejsou implementované. | Částečně ověřeno |
| AC04 | Podmíněná povinnost funguje v náhledu a cyklus nelze publikovat. | Částečně: editor preview lokálně vyhodnocuje visibility/required větve včetně simulovaného foto a podmíněného textu; server schema odmítá unknown/forward/self refs a cykly při publish. PGlite/unit regression tests; interaktivní browser/E2E kontrola nebyla dostupná. | Částečně ověřeno |
| AC05 | Schválení patří revizi; změna prodejen vyžádá nové schválení a stará revize zůstane účinná. | Částečně: `CHANGE` i `CANCEL` vytvářejí novou immutable revizi s povinným důvodem a následným klientským schválením + agenturním přijetím; původní accepted pointer zůstává účinný během draftu, review, `NEEDS_INFORMATION`, `DECLINED` i vrácení. Při agency `ACCEPTED` pointer přejde na přesnou revizi. Explicitní whitelist drobných změn a cancellation export/notification chybí. | Částečně ověřeno |
| AC06 | Souběžní editoři tiše nepřepíší schválenou verzi. | Částečně: promotion draft append používá expected revision + řádkový lock; approval rozhodnutí používá `expectedVersion`, řádkový lock a vrací 409 při zastaralém požadavku. PGlite test ověřuje stale retry, nikoli paralelní DB klienty. Přijatá efektivní revize má samostatný monotónní pointer, který se mění až po přesném agenturním přijetí. | Částečně ověřeno |
| AC07 | Chybějící schvalovatel blokuje odeslání; autor neobchází zákaz samoschválení. | Částečně: verzovaná policy vyžaduje explicitní neprázdný chain set a linear ANY/ALL kroky; blokuje chybějící/neplatný scope, chybějící členy i krok bez schvalovatele odlišného od autora. Request zmrazí přesné řetězce revize; DB odmítne pozdější změnu. Přiřazený schvalovatel může rozhodovat za celou trasu; individuální chain scope, divize, částky a delegace nejsou implementované. | Částečně ověřeno |
| AC08 | Agentura nemůže exportovat neschválenou nebo nepřijatou revizi. | Exportní preview/generation/download workflow ani příslušné authorization guardy zatím nejsou implementované; agenturní acceptance je oddělená, ale export zatím nevytváří. | Plánováno |
| AC09 | Export zachová kódy, EAN, diakritiku, přesah měsíce a revizi dotazníku. | Versioned profiles and synthetic XLSX round-trip test. | Plánováno |
| AC10 | Stažení neznamená nahrání; potvrzení staré dávky neoznačí novější revizi. | Immutable export items and acknowledgement test. | Plánováno |
| AC11 | Historický export po změně akce vrací totožné bytes a hash. | Private immutable artifact + hash test. | Plánováno |
| AC12 | Nepodporovaná aktualizace/zrušení blokuje automatický export s vysvětlením. | Profile capability validation; tests. | Plánováno |
| AC13 | Identický import neduplikuje observations; starší kontrola nepřepíše novější. | Idempotency/current-state resolution tests. | Plánováno |
| AC14 | Oprava stejného externího ID zachová audit; konfliktní čas nemá náhodného vítěze. | Correction lineage and conflict tests. | Plánováno |
| AC15 | Neznámá prodejna/status a cizí klient jsou viditelné chyby před commitem. | Částečně: panel code paste preview chain-scopes kódy, zobrazuje duplicity/neznámé/neservisovatelné stores a blokuje save při duplicitě nebo neznámém kódu; `tests/store-code-preview.test.ts` 2/2. Výsledný XLSX/CSV status import a unknown-status validace ještě nejsou implementované. | Částečně ověřeno |
| AC16 | Absence/nula/UNKNOWN vedou k N/A či neověřeno, nikoli OK. | Metrics boundary tests. | Plánováno |
| AC17 | Změna panelu neovlivní snapshot přijaté akce. | Částečně: agency acceptance přijímá přesnou immutable CREATE/CHANGE/CANCEL revizi; CANCEL kopíruje původní accepted panel/store snapshot včetně historického `is_active`. `accepted_revision_id` se posune jen po přijetí a DB brání zpětnému pohybu či pozměněnému CANCEL snapshotu. Ověřeno PGlite; migrations 008–011 nebyly aplikovány na uživatelskou DB. | Částečně ověřeno |
| AC18 | Interní komentář není dostupný klientovi přes API, export, notifikaci ani vyhledávání. | Visibility authorization tests. | Plánováno |
| AC19 | Vypnutí integrace neblokuje plánování, schvalování, export ani import. | Integration-disabled end-to-end test. | Plánováno |
| AC20 | Mock integrace se nezobrazuje jako produkčně připojený SalesApp. | UI/configuration test and copy review. | Plánováno |
| AC21 | Uzavření problému bez nové kontroly nemění poslední pozorovaný status. | Issue/observation separation test. | Plánováno |
| AC22 | Frekvence při návštěvě bez dat návštěv nevytváří domyšlené porušení. | Frequency evaluation boundary test. | Plánováno |
| AC23 | Soubor je privátní; formule a malicious upload jsou bezpečně odmítnuty/ošetřeny. | Authorization, content validation, export injection tests. | Plánováno |
| AC24 | Lokální start, migrace, seed, záloha a obnova odpovídají dokumentaci. | Částečně: izolovaný syntetický smoke ověřil first setup/repair skript, migraci, seed, custom-format zálohu a restore do nové DB (7 tabulek), Next.js login/session, scoped workspace, promotion render a anonymní API 401. Čistý `npm install` a celý README onboarding na novém stroji nebyly ověřeny. | Částečně ověřeno |
| AI-D01 | Změna parametrů/panelu/klasifikace nezmění historický snapshot. | Částečně: immutable promotion/panel revisions a frozen store membership jsou kryté DB triggery, composite FK a PGlite testy; další strukturované AI parametry a analytické datové vazby zůstávají otevřené. | Částečně ověřeno |
| AI-D02 | Více důvodů a původní text se uchovají bez duplicitního počítání kontroly. | Observation/reason persistence test. | Plánováno |
| AI-D03 | observed_at a received_at jsou oddělené; oprava zachová původní záznam i pořadí dostupnosti. | Provenance/correction test. | Plánováno |
| AI-D04 | Absence, UNKNOWN, nula a NOT_APPLICABLE se liší; minimální import funguje. | Nullable/status/import compatibility tests. | Plánováno |
| AI-D05 | Náprava má historii a hypotéza není potvrzená příčina. | Issue event and cause labeling tests. | Plánováno |
| AI-D06 | Budoucí sales/cost datasety rozlišují grain, jednotky, měny a sell-in/out. | `docs/AI_DATA_MODEL.md` contract review. | Plánováno |
| AI-D07 | Rozšířená data respektují tenant a visibility, také u externích referencí. | Authorization tests and schema review. | Plánováno |
| AI-D08 | Není AI runtime, forecast, trénování, automatické doporučení ani AI UI. | Dependency/source/UI scan at release gate. | Plánováno |

## Externí kompatibilita

Produkční Excel importní kontrakt ani SalesApp API nejsou poskytnuty. Referenční profil je pracovní a musí zůstat viditelně označen jako neověřený. AC09/AC12 produkční kompatibilita zůstává neověřená do potvrzení provozovatelem cílového importu; lokální syntetické testy ověřují pouze náš kontrakt.