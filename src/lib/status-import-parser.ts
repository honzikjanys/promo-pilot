import ExcelJS from "exceljs";
import { parse } from "csv-parse/sync";
import yauzl from "yauzl";
import { SaxesParser } from "saxes";
import { xlsxTimeSchema, type XlsxTime } from "@/lib/status-import-contract";

export const importLimits = { bytes: 5 * 1024 * 1024, rows: 1000, columns: 32, text: 4000, inflated: 20 * 1024 * 1024 };
export class ImportInputError extends Error {}
export interface ImportTable {
  sheets: string[];
  headers: string[];
  rows: string[][];
  selection: ImportFileOptions;
  sourceTimes?: (string | null)[];
}
export type ImportFileOptions = { format: "CSV" | "XLSX"; delimiter?: "," | ";" | "\t"; worksheet?: string; xlsxTime?: XlsxTime };
type ParseContext = { inspect?: boolean; observedAtHeader?: string; xlsxTime?: XlsxTime };

function fail(message: string): never { throw new ImportInputError(message); }

function checkRange(value: string): number {
  const coordinates = value.split(":");
  if (coordinates.length > 2) fail("Neplatný rozsah XLSX.");
  const positions = coordinates.map((value) => {
    const coordinate = /^([A-Z]{1,3})([1-9]\d*)$/.exec(value);
    const column = coordinate?.[1].split("").reduce((total, character) => total * 26 + character.charCodeAt(0) - 64, 0);
    const row = Number(coordinate?.[2]);
    if (!column || column > importLimits.columns || !Number.isSafeInteger(row) || row > importLimits.rows + 1) fail("Souřadnice nebo rozsah XLSX překračuje limit.");
    return { column, row };
  });
  if (positions.length === 2 && (positions[0].column > positions[1].column || positions[0].row > positions[1].row)) fail("Neplatný rozsah XLSX.");
  const last = positions.at(-1)!;
  return (last.column - positions[0].column + 1) * (last.row - positions[0].row + 1);
}

function checkXml(xml: string, budget: { cells: number; expanded: number; sheetIds: Set<number> }): void {
  const parser = new SaxesParser({ xmlns: true });
  const stack: string[] = [];
  let rowCount = 0;
  let textLength = 0;
  parser.on("error", () => fail("Poškozené XML v XLSX."));
  parser.on("doctype", () => fail("XML entity a DTD nejsou podporovány."));
  parser.on("opentag", (tag) => {
    if (stack.length > 64) fail("XML překračuje limit vnoření.");
    if (tag.local === "sheet") {
      const textId = tag.attributes.sheetId?.value;
      const sheetId = Number(textId);
      if (!textId || !/^[1-9]\d*$/.test(textId) || !Number.isSafeInteger(sheetId)
          || sheetId > 32 || budget.sheetIds.size >= 32 || budget.sheetIds.has(sheetId)) {
        fail("ID a počet listů XLSX musí být jedinečné a v rozsahu 1 až 32.");
      }
      budget.sheetIds.add(sheetId);
    }
    if (tag.local === "mergeCell" || tag.local === "mergeCells") fail("Sloučené buňky nejsou podporovány.");
    if (tag.local === "definedName") fail("Pojmenované rozsahy nejsou podporovány.");
    if (tag.local === "dimension" && !tag.attributes.ref) fail("Neplatný rozsah listu XLSX.");
    if (tag.local === "f" || (tag.local === "r" && ["si", "is"].includes(stack.at(-1) ?? ""))) fail("Formule a rich text nejsou podporovány.");
    if (["c", "si"].includes(tag.local) && ++budget.cells > 64_000) fail("XLSX překračuje limit buněk a sdílených textů.");
    if (tag.local === "col" && ++budget.expanded > 64_000) fail("XLSX překračuje limit deklarovaných rozsahů.");
    if (tag.local === "row" && ++rowCount > importLimits.rows + 1) fail("List překračuje limit 1 000 řádků.");
    if (tag.local === "col") {
      const minimum = tag.attributes.min?.value;
      const maximum = tag.attributes.max?.value;
      if (!minimum || !maximum || !/^[1-9]\d*$/.test(minimum) || !/^[1-9]\d*$/.test(maximum)
          || Number(minimum) > Number(maximum) || Number(maximum) > importLimits.columns) fail("Rozsah sloupců překračuje limit.");
    }
    for (const attribute of Object.values(tag.attributes)) {
      if ((attribute.local === "TargetMode" && attribute.value.toLowerCase() === "external")
          || /macroEnabled|vbaProject/i.test(attribute.value)) fail("Externí odkazy a makra nejsou podporovány.");
      if (attribute.local === "r" && tag.local === "row" && (!/^[1-9]\d*$/.test(attribute.value) || Number(attribute.value) > importLimits.rows + 1)) fail("Souřadnice řádku překračuje limit.");
      if (attribute.local === "r" && tag.local === "c") {
        if (attribute.value.includes(":")) fail("Neplatná souřadnice buňky.");
        checkRange(attribute.value);
      }
      if (["ref", "sqref"].includes(attribute.local)) {
        for (const range of attribute.value.split(/\s+/)) {
          const area = checkRange(range);
          if (tag.local === "dataValidation" && (budget.expanded += area) > 64_000) fail("XLSX překračuje limit deklarovaných rozsahů.");
        }
      }
      if (attribute.local === "spans" && tag.local === "row"
          && (!/^[1-9]\d*:[1-9]\d*$/.test(attribute.value)
            || attribute.value.split(":").some((value) => Number(value) > importLimits.columns)
            || Number(attribute.value.split(":")[0]) > Number(attribute.value.split(":")[1]))) fail("Rozsah řádku překračuje limit.");
    }
    if (tag.local === "t") textLength = 0;
    stack.push(tag.local);
  });
  parser.on("closetag", () => { stack.pop(); });
  const text = (value: string) => {
    if (stack.at(-1) === "t") {
      textLength += value.length;
      if (textLength > importLimits.text) fail("Text buňky překračuje 4 000 znaků.");
    }
  };
  parser.on("text", text);
  parser.on("cdata", text);
  parser.write(xml).close();
}

async function checkArchive(bytes: Buffer): Promise<Map<string, string>> {
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true, autoClose: false, validateEntrySizes: true }, (error, archive) => {
      if (error || !archive) return reject(new ImportInputError("Neplatný ZIP/XLSX."));
      resolve(archive);
    });
  });
  try {
    const entries = await new Promise<yauzl.Entry[]>((resolve, reject) => {
      let total = 0;
      const metadata: yauzl.Entry[] = [];
      const names = new Set<string>();
      const abort = (message: string) => reject(new ImportInputError(message));
      zip.on("error", () => abort("Poškozený ZIP/XLSX."));
      zip.on("end", () => resolve(metadata));
      zip.on("entry", (entry: yauzl.Entry) => {
        total += entry.uncompressedSize;
        if (metadata.length >= 256 || total > importLimits.inflated || entry.uncompressedSize > 10 * 1024 * 1024
            || entry.uncompressedSize > Math.max(1024 * 1024, entry.compressedSize * 100)
            || (entry.generalPurposeBitFlag & 1) !== 0 || names.has(entry.fileName)
            || /vba|externalLinks|embeddings|activeX|\.bin$|\.\.\/|^\//i.test(entry.fileName)) {
          return abort("XLSX překračuje ZIP limity nebo obsahuje makra či externí objekty.");
        }
        names.add(entry.fileName);
        metadata.push(entry);
        zip.readEntry();
      });
      zip.readEntry();
    });
    let actualTotal = 0;
    const xmlFiles = new Map<string, string>();
    const budget = { cells: 0, expanded: 0, sheetIds: new Set<number>() };
    for (const entry of entries) {
      const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => zip.openReadStream(entry, (error, readable) => {
        if (error || !readable) reject(new ImportInputError("Nelze ověřit XLSX.")); else resolve(readable);
      }));
      const chunks: Buffer[] = [];
      let actual = 0;
      for await (const chunk of stream) {
        const buffer = Buffer.from(chunk);
        actual += buffer.length;
        actualTotal += buffer.length;
        if (actual > entry.uncompressedSize || actualTotal > importLimits.inflated) fail("Rozbalený XLSX překračuje limity.");
        if (/\.(xml|rels)$/i.test(entry.fileName)) chunks.push(buffer);
      }
      if (actual !== entry.uncompressedSize) fail("Nesouhlasí velikost ZIP položky.");
      if (chunks.length) {
        let xml: string;
        try { xml = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)); }
        catch { return fail("Neplatné XML kódování."); }
        checkXml(xml, budget);
        xmlFiles.set(entry.fileName, xml);
      }
    }
    return xmlFiles;
  } catch (error) {
    if (error instanceof ImportInputError) throw error;
    fail("Poškozený ZIP/XLSX.");
  } finally { zip.close(); }
}

function table(rows: string[][], selection: ImportFileOptions, sheets: string[] = []): ImportTable {
  if (rows.length < 2 || rows.length > importLimits.rows + 1) fail("Soubor musí obsahovat hlavičku a 1 až 1 000 řádků.");
  const headers = rows[0].map((value) => value.trim());
  if (!headers.length || headers.length > importLimits.columns || headers.some((header) => !header)
      || new Set(headers.map((header) => header.toLowerCase())).size !== headers.length) fail("Hlavičky musí být neprázdné a jedinečné, nejvýše 32 sloupců.");
  if (headers.some((header) => /^(tenant|workspace|client)(?:$|[_ -]|id$|code$|name$)/i.test(header))) fail("Soubor nesmí určovat klienta ani pracovní prostor.");
  for (const row of rows) {
    if (row.length !== headers.length) fail("Řádky musí mít stejný počet sloupců jako hlavička.");
    if (row.some((value) => value.length > importLimits.text || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value))) fail("Buňka překračuje limit 4 000 znaků nebo obsahuje řídicí znaky.");
  }
  return { sheets, headers, rows: rows.slice(1), selection };
}

function numericCells(files: Map<string, string>, sheetName: string): Map<string, number> {
  let relation = "";
  let matches = 0;
  const book = new SaxesParser({ xmlns: true });
  book.on("opentag", (tag) => {
    if (tag.local === "sheet" && tag.attributes.name?.value === sheetName) { matches++; relation = tag.attributes["r:id"]?.value ?? ""; }
  });
  book.write(files.get("xl/workbook.xml") ?? "").close();
  if (matches !== 1 || !relation) fail("List XLSX není jednoznačný.");
  let target = "";
  matches = 0;
  const rels = new SaxesParser({ xmlns: true });
  rels.on("opentag", (tag) => {
    if (tag.local === "Relationship" && tag.attributes.Id?.value === relation) { matches++; target = tag.attributes.Target?.value ?? ""; }
  });
  rels.write(files.get("xl/_rels/workbook.xml.rels") ?? "").close();
  const sheet = files.get(`xl/${target.replace(/^(\s|\/xl\/)+/, "")}`);
  if (matches !== 1 || !target || !sheet) fail("Nelze ověřit původní hodnoty vybraného listu XLSX.");
  const cells = new Map<string, number>();
  const parser = new SaxesParser({ xmlns: true });
  let address = "", type = "", inValue = false, raw = "";
  parser.on("opentag", (tag) => {
    if (tag.local === "c") { address = tag.attributes.r?.value ?? ""; type = tag.attributes.t?.value ?? "n"; raw = ""; }
    if (tag.local === "v" && address) inValue = true;
  });
  parser.on("text", (text) => { if (inValue) raw += text; });
  parser.on("closetag", (tag) => {
    if (tag.local === "v") inValue = false;
    if (tag.local === "c" && address && type === "n") {
      if (cells.has(address)) fail("Duplicitní souřadnice buňky XLSX.");
      cells.set(address, raw.trim() ? Number(raw) : NaN);
    }
  });
  parser.write(sheet).close();
  return cells;
}

function excelTime(value: number, date1904: boolean, choice: XlsxTime): string {
  // Excel's fictitious 1900-02-29 and earlier 1900-system dates are not accepted.
  if (!Number.isFinite(value) || value < (date1904 ? 0 : 61)) fail("Excelové datum je mimo podporovaný rozsah.");
  if (choice.precision === "DATE" && !Number.isInteger(value)) fail("Excelová hodnota obsahuje čas; nelze ji použít jako pouhé datum.");
  const exactMillis = (value - (date1904 ? 24107 : 25569)) * 86400000;
  const millis = Math.round(exactMillis);
  // Allow only floating-point representation error, not actual sub-millisecond precision.
  if (Math.abs(exactMillis - millis) > Math.max(0.0001, Math.abs(value) * Number.EPSILON * 86400000 * 2)) fail("Excelový čas má nepodporovanou přesnost pod milisekundu.");
  const date = new Date(millis);
  if (!Number.isFinite(millis) || !Number.isFinite(date.getTime())) fail("Neplatná excelová datová hodnota.");
  const iso = date.toISOString();
  if (!/^(?!0000)\d{4}-/.test(iso)) fail("Excelové datum je mimo podporovaný rozsah.");
  if (choice.precision === "DATE") {
    if (iso.slice(11) !== "00:00:00.000Z") fail("Excelová hodnota obsahuje čas; nelze ji použít jako pouhé datum.");
    return iso.slice(0, 10);
  }
  return `${iso.slice(0, -1)}${choice.offset}`;
}

export async function parseImportFile(bytes: Buffer, options: ImportFileOptions, context: ParseContext = {}): Promise<ImportTable> {
  if (!bytes.length || bytes.length > importLimits.bytes) fail("Limit souboru je 5 MiB.");
  if (options.format === "CSV") {
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { return fail("CSV musí být platné UTF-8."); }
    const candidates = options.delimiter ? [options.delimiter] : [",", ";", "\t"];
    const results: ImportTable[] = [];
    let lastError = "Neplatné CSV.";
    for (const delimiter of candidates) {
      try {
        let records = 0;
        const rows = parse(text, { delimiter, bom: true, skip_empty_lines: true, max_record_size: 128_000,
          on_record: (record: string[]) => {
            if (++records > importLimits.rows + 1) fail("Soubor překračuje limit 1 000 řádků.");
            return record;
          },
        }) as string[][];
        const parsed = table(rows, { format: "CSV", delimiter: delimiter as "," | ";" | "\t" });
        if (parsed.headers.length > 1) results.push(parsed);
      } catch (error) { lastError = error instanceof ImportInputError ? error.message : "Neplatné CSV nebo nestejné počty sloupců."; }
    }
    if (results.length !== 1) fail(results.length > 1 ? "Nejednoznačný oddělovač; vyberte jej výslovně." : lastError);
    return results[0];
  }
  const files = await checkArchive(bytes);
  const workbook = new ExcelJS.Workbook();
  try { await workbook.xlsx.load(Uint8Array.from(bytes).buffer); }
  catch { return fail("Neplatný XLSX."); }
  const sheets = workbook.worksheets.map((sheet) => sheet.name);
  if (!options.worksheet) return { sheets, headers: [], rows: [], selection: { format: "XLSX" } };
  const worksheet = workbook.getWorksheet(options.worksheet);
  if (!worksheet) fail("Vyberte existující list XLSX.");
  if (worksheet.rowCount > importLimits.rows + 1 || worksheet.columnCount > importLimits.columns) fail("List překračuje limit 1 000 řádků nebo 32 sloupců.");
  const rows: string[][] = [];
  const sourceTimes: (string | null)[] = [];
  const choice = context.xlsxTime === undefined ? undefined : xlsxTimeSchema.safeParse(context.xlsxTime);
  if (choice && !choice.success) fail("Neplatná volba interpretace excelového času nebo offsetu.");
  const rawCells = choice?.success ? numericCells(files, options.worksheet) : undefined;
  let observedColumn = -1;
  for (let rowIndex = 1; rowIndex <= worksheet.rowCount; rowIndex++) {
    const row: string[] = [];
    let sourceTime: string | null = null;
    for (let column = 1; column <= worksheet.columnCount; column++) {
      const value = worksheet.getCell(rowIndex, column).value;
      if (value === null || value === undefined) row.push("");
      else if (typeof value === "string") row.push(value);
      else if (rowIndex > 1 && (typeof value === "number" || value instanceof Date)) {
        if (context.inspect) row.push("");
        else if (column === observedColumn && choice?.success) {
          const raw = rawCells?.get(worksheet.getCell(rowIndex, column).address);
          if (raw === undefined) fail("Nelze ověřit původní excelovou hodnotu.");
          row.push(excelTime(raw, !!workbook.properties.date1904, choice.data));
          sourceTime = `XLSX serial ${raw} (${workbook.properties.date1904 ? "1904" : "1900"})`;
        }
        else fail(`Řádek ${rowIndex}, sloupec ${column}: použijte text; excelové datum je možné pouze v mapovaném observed_at s explicitní volbou. Čísla mohou ztratit úvodní nuly.`);
      }
      else fail(`Řádek ${rowIndex}, sloupec ${column}: použijte text; čísla mohou ztratit úvodní nuly. Datum zadejte jako ISO text, ne excelové datum. Formule a objekty nejsou podporovány.`);
    }
    if (rowIndex === 1 && context.observedAtHeader) observedColumn = row.findIndex((value) => value.trim() === context.observedAtHeader) + 1;
    if (row.some((value) => value !== "")) { rows.push(row); if (rowIndex > 1) sourceTimes.push(sourceTime); }
  }
  return { ...table(rows, { format: "XLSX", worksheet: options.worksheet, ...(choice?.success ? { xlsxTime: choice.data } : {}) }, sheets), ...(choice?.success ? { sourceTimes } : {}) };
}