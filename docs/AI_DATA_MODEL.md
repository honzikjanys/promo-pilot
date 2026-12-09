# PromoPilot: datový základ a budoucí analytické kontrakty

## Účel a hranice

Dokument odděluje provozní data první verze od kontraktů pro případnou budoucí analytiku. Provozní schéma zachovává historii zadání, rozsah prodejen, výsledky a jejich původ. `SalesFact`, `CostFact`, `CalendarContext`, `PredictionRun`, `Recommendation` a `AnalysisRun` jsou pouze budoucí logické entity popsané pro návrh; nejsou vytvořeny migrace, importéry, obrazovky ani AI runtime.

Zde popsaná analytická pole se nesmějí domýšlet z názvů, komentářů nebo dnešního stavu číselníků. Volitelná hodnota zůstává prázdná, pokud ji zdroj neposkytuje. Neznámá hodnota, nula, neaplikovatelnost a chybějící report jsou rozdílné stavy.

## ER model

Diagram ukazuje existující provozní vztahy i budoucí, zatím pouze dokumentované analytické entity. Tečkované vztahy jsou budoucí; `PRODUCT_FUTURE` ani analytické entity zatím nejsou současným databázovým schématem.

```mermaid
erDiagram
  CLIENT_WORKSPACE ||--o{ PROMOTION : owns
  PROMOTION ||--o{ PROMOTION_REVISION : versions
  PROMOTION_REVISION ||--o{ REVISION_STORE : snapshots
  STORE ||--o{ REVISION_STORE : included
  PROMOTION_REVISION ||--o{ STATUS_OBSERVATION : scoped_by
  STORE ||--o{ STATUS_OBSERVATION : observed_at
  STATUS_IMPORT_BATCH ||--o{ STATUS_OBSERVATION : receives
  STATUS_OBSERVATION ||--o{ STATUS_OBSERVATION : correction_lineage
  OBSERVATION_REASON_CATALOG_VERSION ||--|{ OBSERVATION_REASON_CATALOG_ENTRY : defines
  STATUS_OBSERVATION ||--o{ STATUS_OBSERVATION_REASON : classifies
  OBSERVATION_REASON_CATALOG_ENTRY ||--o{ STATUS_OBSERVATION_REASON : snapshots
  STATUS_OBSERVATION ||--o| ISSUE : may_open
  ISSUE ||--o{ ISSUE_EVENT : audits
  PROMOTION_REVISION ||--o{ ISSUE : scopes
  STORE ||--o{ ISSUE : scopes
  CLIENT_WORKSPACE ||--o{ IMPORT_PROFILE : configures

  CLIENT_WORKSPACE ||..o{ SALES_FACT : "future: tenant"
  STORE ||..o{ SALES_FACT : "future: store"
  PRODUCT_FUTURE ||..o{ SALES_FACT : "future: product"
  CLIENT_WORKSPACE ||..o{ COST_FACT : "future: tenant"
  PROMOTION_REVISION ||..o{ COST_FACT : "future: action scope"
  STORE o|..o{ COST_FACT : "future: optional store"
  CLIENT_WORKSPACE ||..o{ CALENDAR_CONTEXT : "future: market scope"
  CLIENT_WORKSPACE ||..o{ PREDICTION_RUN : "future: tenant"
  PREDICTION_RUN ||..o{ RECOMMENDATION : "future: proposes"
  CLIENT_WORKSPACE ||..o{ ANALYSIS_RUN : "future: tenant"
```

`CLIENT_WORKSPACE` is the tenant boundary for client-owned data. Future facts must reference stable internal store/product/promotion identifiers where available and retain source identifiers separately. A reference to a promotion uses its exact revision, not the mutable current pointer. A product catalogue is not part of the current migrations.

## Provozní model a čas

Provozní entity a jejich tenantové vazby jsou definované v `migrations/`. Identita akce je stabilní; neměnná `promotion_revision` obsahuje snapshot zadání včetně platného období a rozsahu. Změna panelu nepřepisuje snapshot prodejen v revizi.

Výsledky jsou append-only záznamy `status_observations`. Oprava vytvoří navázané pozorování a zachová předchůdce; původní výsledek nemění. Řetězec oprav dovoluje jen jednoho přímého následníka a efektivní přehled vynechává nahrazené předchůdce. Importní dávka uchovává snapshot mapování/parseru a čas přijetí; uložený profil je konfigurace pracovního prostoru, která nepřepisuje existující dávky.

Migrace 019 přidává publikované neměnné verze číselníku důvodů a normalizovanou vazbu `status_observation_reasons`. Každá vazba zachová explicitní verzi, kód, snapshot labelu, autora a čas; kompozitní FK ji váže na přesný tenant/akci/revizi/prodejnu/status pozorování. Osm labelů v1 je výslovně provizorních a čeká na potvrzení agenturou. Původní skalární `reason_code` a `reason_text` zůstávají nedotčeny a nikdy se automaticky nepřevádějí na kódy katalogu. Změna významu vyžaduje novou verzi. Opakované připojení stejného kódu ve stejné verzi je idempotentní a nevytvoří další pozorování.

`issue` je samostatný agregát navázaný kompozitními tenant/revize/prodejna/observation FK na existující pozorování statusu `ISSUE`. `observation_id` je unikátní, takže jedno pozorování může otevřít nejvýše jeden problém. Agregát kopíruje `observed_at`, `observed_date` a přesnost, ale nikdy nemění status pozorování. Stavové příkazy používají zámek řádku a expected version; append-only `issue_events` ukládají aktéra, typ aktéra, čas, viditelnost, tenant/akci/revizi/prodejnu/pozorování a payload. Přiřazení, termín, zásah, návrh řešení a explicitní potvrzení příčiny jsou oddělené event types; zásah ani návrh samy o sobě nepotvrzují příčinu.

| Pole / koncept | Význam a jednotka | Nullable / chybění | Grain | Čas a původ |
|---|---|---|---|---|
| `workspace_id` | Klientský pracovní prostor; tenant identity, nikoli hodnota převzatá ze souboru | Ne | Jeden tenant objektu | Určuje scope autorizace |
| `promotion_id`, `revision_id` | Stabilní akce a přesná revize zadání | Ne u pozorování | Akce / revize | Revize je ta, kterou pozorování výslovně zná; neznámá revize se označí |
| `store_id` | Stabilní interní prodejna | Ne u pozorování | Prodejna ve snapshotu revize | Kód prodejny a řetězce jsou textové identifikátory; úvodní nuly se zachovávají |
| `status` | Kanonický výsledek: `OK`, `PARTIAL`, `ISSUE`, `UNKNOWN`, `NOT_APPLICABLE` | Ne | Jedno pozorování pro zdrojový řádek | Není odvozen z chybějícího řádku |
| `source_status` | Původní hodnota statusu před explicitním mapováním | Ne | Jedno pozorování | Zdrojový text/kód zachován vedle kanonického statusu |
| `observed_date` | Kalendářní datum kontroly | Ne | Jeden výsledek kontroly | Lokální datum ze zdroje, bez vymyšleného času |
| `observed_at` | Skutečný okamžik kontroly, UTC timestamp | Ano při přesnosti `DATE` | Jeden výsledek kontroly | Čas události; není to čas importu |
| `time_precision` | `DATE` nebo `TIMESTAMP` | Ne | Jeden výsledek kontroly | `DATE` neznamená půlnoc; `TIMESTAMP` vyžaduje známý offset |
| `original_time`, `original_timezone` | Původní časový zápis a jeho offset, pokud existuje | Časový text ne; timezone ano jen pro `DATE` podle DB kontraktu | Jeden výsledek kontroly | Zachovává interpretaci vstupu a auditní původ |
| `received_at` | Přijetí souboru/batche systémem, UTC timestamp | Ne | Jedna importní dávka / její pozorování | Čas dostupnosti systému; nemění `observed_at` |
| `imported_at` | Zápis pozorování při commitu, UTC timestamp | Ne | Jedno pozorování | Systémový čas záznamu |
| `source_system`, `source_record_id` | Systém původu a jeho identifikátor záznamu | Zdroj ne; ID ano | Zdrojový záznam v tenant scope | Deduplikace používá zdrojové ID, jinak obsahový klíč |
| `correction_of`, `correction_reason` | Předchůdce opravy a povinné zdůvodnění | Ano pouze pro kořenové pozorování | Jedna hrana lineage | Původní observation zůstává beze změny; autor a čas jsou dohledatelné přes batch |
| `reason_code`, `reason_text` | Původní skalární zdrojový kód a volný text | Ano | Jeden výsledek | Kompatibilita; žádné implicitní mapování do katalogu |
| `status_observation_reasons` | Explicitní vícehodnotové zařazení s FK na publikovanou verzi/kód a snapshot labelu | Nula nebo více | Jedna vazba observation × katalogová verze × reason code | Uchovává aktéra/čas; nevytváří ani nepočítá další observation |
| katalog důvodů/verze a entries | Verzovaný význam kódu a label; publikované záznamy jsou neměnné | Verze/kód/label nejsou nullable | Jeden význam kódu v publikované verzi | v1 je provizorní; agency confirmation čeká, změny se vydávají jako nová verze |
| `issue` | Provozní následná práce k jednomu existujícímu `ISSUE` observation | Nejvýše jeden na observation | Jeden issue × observation | Uchovává přesnou tenant/revizi/prodejnu a kopii času pozorování; status observation nemění |
| `issue_events` | Append-only lifecycle/audit událost s visibility a explicitním aktérem/časem | Událost v každé verzi | Jeden event | Odděluje stav, assignment, due-date, action, proposed solution a explicitní cause confirmation |
| `evidence_url` | Odkaz na autorizovaný externí důkaz, nikoli kopie fotografie | Ano | Jeden výsledek | Aplikace odkaz automaticky nestahuje |
| data-quality flags | Transparentní příznaky jako `missing_revision`, `date_only`, `missing_reason`, `unmapped_product` | Ano, pouze když je příznak pravdivý | Záznam nebo konkrétní pole | Technický význam; nejde o skóre, příčinu ani AI confidence |

Budoucí změny provozních polí, jako značka/kategorie, typ vystavení, servisovatelnost prodejny, důvody a životní cyklus nápravy, musí být verzované nebo časově platné. Historický výsledek se nikdy nepřepočítá z aktuální klasifikace. Pozorovaný problém je odlišný od potvrzené příčiny; textová hypotéza není příčina.

## Budoucí kontrakty dat

Následující tabulky jsou logické kontrakty, nikoli aktuální DB tabulky. `source_record_id` je externí identita a nesmí nahradit interní ID. Každý importovaný externí záznam zachovává systém původu a čas přijetí; interní analytický běh ukládá čas vytvoření a verze vstupů.

### SalesFact

**Grain:** klient × zdroj × prodejna × produkt × metrika/prodejní tok × granularita × období × zdrojový záznam. Denní, týdenní a jiné periody se neslučují bez výslovného pravidla.

| Pole | Význam / jednotka | Nullable | Čas a pravidla |
|---|---|---|---|
| `client` | `workspace_id` nebo stabilní klientská reference | Ne | Tenant scope |
| `source` | Systém původu | Ne | Verzovaný konektor/kontrakt |
| `store` | Stabilní interní ID prodejny, případně autorizovaná externí reference | Podle dostupnosti mapování | Historická vazba; nesmí se odvodit jen z názvu |
| `product` | Stabilní `product_id`, případně externí kód/EAN jako text | Může chybět při agregaci za skupinu | Zachovat přesnost mapování; skupinové zadání není SKU |
| `period_start`, `period_end` | Začátek a konec sledovaného období | Ne | Doporučený interval `[start, end)`; datumová granularita musí být explicitní |
| `time_granularity` | Např. den/týden/měsíc nebo explicitní interval | Ne | Neodvozovat týdenní údaj ze součtu denních řádků |
| `flow` | `SELL_IN` nebo `SELL_OUT` | Ne | Nezaměňovat ani nesčítat do jednoho ukazatele |
| `quantity` | Podepsaná číselná hodnota | Ano, pokud zdroj dodává pouze obrat | Jednotka je v samostatném poli; záporná hodnota může znamenat vratku |
| `unit` | Explicitní jednotka množství | Ano, když množství chybí | Bez implicitního přepočtu balení, kusů či hmotnosti |
| `revenue` | Peněžní částka | Ano, pokud ji zdroj nezná | Měna vždy samostatně |
| `currency` | ISO kód měny | Ano jen pokud není dostupná částka | Přepočet vyžaduje uložený kurz, čas kurzu a pravidlo |
| `price_basis` | `INCL_VAT` / `EXCL_VAT` / `UNKNOWN` nebo verzované rozšíření | Ano | Základ ceny se nesmí předpokládat |
| `observed_availability` / `oos` | Dostupnost nebo out-of-stock, pouze pokud je přímo dodána | Ano | Neodvozovat OOS z nulového prodeje |
| `received_at` | Kdy záznam získal systém, UTC timestamp | Ne | Bitemporální dostupnost; odděleno od obchodního období |
| `source_record_reference` | Původní record ID a případně bezpečná externí reference | ID dle kontraktu zdroje | Umožňuje dohledání a idempotenci |

Zdrojová oprava/přepis musí být verzován, aby bylo možné obnovit, co systém věděl k historickému okamžiku. Nulový prodej není důkaz nulové dostupnosti nebo chybějícího reportu.

### CostFact

**Grain:** klient × zdrojový řádek nákladu × akce/revize × případná prodejna × kategorie × planned/actual × období. Detailní řádek a souhrnný total stejného nákladu se nesmí započíst současně.

| Pole | Význam / jednotka | Nullable | Čas a pravidla |
|---|---|---|---|
| `client`, `source` | Tenant a zdroj nákladového údaje | Ne | Tenant scope a provenance |
| `promotion`, `revision` | Akce a přesná revize | Ano pro obecný náklad mimo akci | Použít stabilní ID, ne pouze aktuální kód |
| `store` | Prodejna, pokud je náklad na ni rozpadnut | Ano | Souhrnný náklad nesmí být duplikován po prodejnách |
| `cost_category` | Stabilní verzovaný kód kategorie | Ne | Historický kód si zachovává původní význam |
| `basis` | `PLANNED` nebo `ACTUAL` | Ne | Plán a skutečnost jsou oddělené řádky |
| `amount`, `currency` | Částka a explicitní měna | Ne | Měna se nepřevádí bez zaznamenaného kurzu a pravidla |
| `period_start`, `period_end` | Období, ke kterému se náklad vztahuje | Dle zdroje | Nezaměňovat datum záznamu a období nákladu |
| `cost_scope` | Rozsah částky: celkem, za prodejnu, kus apod. | Ne | Jednotka/rozsah součástí kontraktu |
| `source_record_reference`, `received_at` | ID zdroje a čas přijetí | ID dle zdroje; čas ne | Opravy zachovají předchozí verzi |

### CalendarContext

**Grain:** trh/region × událost × období/datum × původ. Pole zahrnují `market_or_region`, `period_start/end`, `event_type`, `source` a `received_at`. Kód trhu, časová zóna, granularita a význam události musí být explicitní. V MVP se kalendáře nestahují a nevznikají externí závislosti.

### Analytické běhy a doporučení

Tyto entity vzniknou až při schválené etapě analytiky. Jejich minimální verzovaný kontrakt:

| Entita | Grain a metadata |
|---|---|
| `PredictionRun` | Jeden běh pro klienta a scope. Ukládá model/prompt verzi, `created_at`, `as_of_cutoff`, verzi/reference vstupního datasetu, cílovou metriku a horizont, předpoklady, případný interval/nejistotu a autora/reviewer status. |
| `Recommendation` | Jeden návrh navázaný na konkrétní běh a autorizovanou akci/revizi nebo jiný scope; obsahuje podklady/reference, stav návrhu a lidské posouzení. Nikdy automaticky nemění schválené zadání. |
| `AnalysisRun` | Jeden reprodukovatelný analytický běh pro klienta a scope; ukládá stejné provenance/as-of informace a použitou definici výpočtu. |

Budoucí analytický grain je klient × akce/revize × prodejna × čas, případně produkt, pokud existují SKU data. Pro každou proměnnou se odděluje čas události/období od času, kdy byla dostupná systému. Výpočet k cutoff `T` může použít pouze data a opravy přijaté nejpozději v `T`; pozdější observation nebo correction nesmí proniknout do historické predikce (data leakage). Souhrny respektují platnost revize, výjimky prodejen, korekce a dostupnost reportů.

## Migrace a implementační stav

Provozní migrační řada je verzována soubory v `migrations/` a registrována v `scripts/migrate.ts`. Níže uvedené migrace patří do běžného schématu; jejich uvedení nepotvrzuje aplikaci na konkrétní lokální databázi.

| Migrace | Provozní oblast |
|---|---|
| [001_stage1.sql](../migrations/001_stage1.sql) | Organizace, pracovní prostory, uživatelé, promoce a revize |
| [002_store_reference_data.sql](../migrations/002_store_reference_data.sql) | Řetězce a prodejny |
| [003_store_panels.sql](../migrations/003_store_panels.sql) | Verze panelů a členství |
| [004_store_panel_sealing_upgrade.sql](../migrations/004_store_panel_sealing_upgrade.sql) | Zapečetění verzí panelů |
| [005_promotion_store_snapshots.sql](../migrations/005_promotion_store_snapshots.sql) | Snapshot rozsahu prodejen v revizi akce |
| [006_questionnaires.sql](../migrations/006_questionnaires.sql) | Šablony/verze dotazníků a mapování typu |
| [007_promotion_questionnaire_snapshots.sql](../migrations/007_promotion_questionnaire_snapshots.sql) | Snapshot dotazníku pro revizi akce |
| [008_preserve_promotion_store_snapshots.sql](../migrations/008_preserve_promotion_store_snapshots.sql) | Zachování historických snapshotů prodejen |
| [009_client_approval_workflow.sql](../migrations/009_client_approval_workflow.sql) | Verze schvalovacích pravidel, žádosti a rozhodnutí |
| [010_agency_acceptance.sql](../migrations/010_agency_acceptance.sql) | Agenturní přiřazení a přijetí přesné revize |
| [011_revision_operations.sql](../migrations/011_revision_operations.sql) | Operace a změnový/zrušovací workflow revizí |
| [012_versioned_exports.sql](../migrations/012_versioned_exports.sql) | Verzované exportní profily a neměnné dávky |
| [013_status_imports.sql](../migrations/013_status_imports.sql) | Importní dávky/řádky a append-only pozorování s časem a původem |
| [014_status_observation_corrections.sql](../migrations/014_status_observation_corrections.sql) | Korekční lineage, důvod a integrita předchůdce |
| [015_status_import_profiles.sql](../migrations/015_status_import_profiles.sql) | Workspace-scoped profily importního mapování a parseru |
| [019_reason_catalog_and_issues.sql](../migrations/019_reason_catalog_and_issues.sql) | Neměnný publikovaný číselník, normalizované vícečetné důvody a issue lifecycle |

Význam konkrétních tabulek a kontrol je určen migračním SQL, nikoli pouze tímto přehledem. Rollback migrace, která přidala auditní historii, vyžaduje zálohu a explicitní rozhodnutí o zachování dat.

## Odloženo

- `SalesFact`, `CostFact`, `CalendarContext` tabulky/importéry, mapování a analytické výpočty.
- `PredictionRun`, `Recommendation`, `AnalysisRun`, model serving, LLM, embeddingy, feature store, trénování, forecast a automatická doporučení.
- Významy/labely reason v1 jsou provizorní; agentura je musí potvrdit, než budou považovány za finální business taxonomii. Import parser zatím nepřijímá více reason codes; autorizovaná observation-reasons API ukládá explicitní vazby odděleně.
- Issue lifecycle API existuje bez UI. Klientské čtení vyžaduje workspace membership a chain scope přes přesnou frozen revision; všechny klientské mutace důvodů a issue navíc vyžadují `requester` nebo `client_admin`. Agenturní čtení/příkazy vyžadují aktivní membership koordinátora a přesné workspace assignment. Stavové přechody jsou vždy `CLIENT`; klientská timeline vynechá `AGENCY_INTERNAL` eventy a payload, používá souvislé veřejné pořadí a veřejná verze se při interních změnách nemění. Agentura používá samostatnou globální verzi.
- Externí kalendáře, prodejní datové feedy, kompletní SalesApp odpovědi a fotografie.

Každá budoucí implementace vyžaduje schválený datový kontrakt, oprávnění a retenční pravidla, tenant/visibility testy, migraci, provenance a kontrolu reprodukovatelnosti. Tento dokument neslibuje dostupnost dat ani přesnost budoucího modelu.
