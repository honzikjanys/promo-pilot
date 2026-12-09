import { describe, expect, it, vi } from "vitest";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import { importLimits, parseImportFile } from "@/lib/status-import-parser";
import { normalizeImportTime } from "@/lib/status-import-service";
import { safeImportEvidenceUrl } from "@/lib/status-import-contract";

describe("bounded status file parser", () => {
  it("only displays credential-free HTTP(S) evidence without query or fragment", () => {
    expect(safeImportEvidenceUrl("https://example.test/evidence/123")).toBe("https://example.test/evidence/123");
    expect(safeImportEvidenceUrl("http://example.test")).toBe("http://example.test/");
    for (const value of [null, undefined, "", "not a URL", "//example.test/path", "javascript:alert(1)", "data:text/html,unsafe", "file:///private", "ftp://example.test/file", "https://user:secret@example.test/path", "https://user@example.test/path", "https://example.test/?token=secret", "https://example.test/#token=secret", "https://example.test/?%74oken=secret"]) {
      expect(safeImportEvidenceUrl(value)).toBeNull();
    }
  });
  it("rejects allocation-driving metadata on every sheet before ExcelJS loads", async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("Statusy").addRows([["store_code", "status"], ["00123", "OK"]]);
    workbook.addWorksheet("Other").addRow(["unused"]);
    const template = Buffer.from(await workbook.xlsx.writeBuffer());
    const loader = vi.spyOn(ExcelJS.Workbook.prototype, "xlsx", "get").mockImplementation(() => {
      throw new Error("Unsafe ExcelJS load reached");
    });
    try {
      for (const declaration of [
        '<mergeCells><mergeCell ref="A1:XFD1048576"/></mergeCells>',
        '<mergeCells><mergeCell ref="A1:B2"/></mergeCells>',
        ...["0", "-1", "1.5", "33", "16384", "2147483647", "NaN"].map((maximum) => `<cols><col min="1" max="${maximum}"/></cols>`),
        '<cols><col min="0" max="2"/></cols>',
        '<cols><col min="3" max="2"/></cols>',
        '<cols><col min="1"/></cols>',
        '<cols><col max="2"/></cols>',
        '<dimension/>',
        ...["A1:XFD1048576", "A0:B2", "B2:A1", "A1:AF1002", "invalid"].map((reference) => `<dimension ref="${reference}"/>`),
        '<autoFilter ref="A1:XFD1048576"/>',
        '<conditionalFormatting sqref="A1 XFD1048576"/>',
        '<dataValidations><dataValidation sqref="A1:XFD1048576"/></dataValidations>',
        '<dataValidations><dataValidation sqref="A1:AF1001 A1:AF1001"/></dataValidations>',
        '<definedNames><definedName name="Huge">Other!$A$1:$XFD$1048576</definedName></definedNames>',
        '<sheetData><row r="1"><c r="A1:B2"/></row></sheetData>',
        '<sheetData><row r="1" spans="1:16384"/></sheetData>',
      ]) {
        const zip = await JSZip.loadAsync(template);
        if (declaration.startsWith("<definedNames>")) {
          const workbookXml = await zip.file("xl/workbook.xml")!.async("string");
          zip.file("xl/workbook.xml", workbookXml.replace("</workbook>", `${declaration}</workbook>`));
        } else {
          zip.file("xl/worksheets/sheet2.xml", `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${declaration}</worksheet>`);
        }
        const bytes = await zip.generateAsync({ type: "nodebuffer" });
        for (const worksheet of [undefined, "Statusy"]) {
          await expect(parseImportFile(bytes, { format: "XLSX", worksheet })).rejects.toThrow(/Sloučené|Rozsah|rozsah|Souřadnice|souřadnice/);
        }
      }
      expect(loader).not.toHaveBeenCalled();
    } finally { loader.mockRestore(); }
  });
  it.each([",", ";", "\t"] as const)("preserves BOM, quoted newlines, Unicode and leading zeros with %s", async (delimiter) => {
    const text = `\ufeffstore_code${delimiter}reason_text\n00123${delimiter}"Žluťoučký${delimiter}kůň\nnový řádek"`;
    expect(await parseImportFile(Buffer.from(text), { format: "CSV" })).toMatchObject({ rows: [["00123", `Žluťoučký${delimiter}kůň\nnový řádek`]] });
  });
  it("rejects invalid or duplicate sheet IDs before allocating ExcelJS worksheets", async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("Statusy").addRows([["store_code", "status"], ["00123", "OK"]]);
    workbook.addWorksheet("Other").addRow(["unused"]);
    const template = Buffer.from(await workbook.xlsx.writeBuffer());
    const loader = vi.spyOn(ExcelJS.Workbook.prototype, "xlsx", "get").mockImplementation(() => {
      throw new Error("Unsafe ExcelJS load reached");
    });
    try {
      for (const sheetId of ["0", "-1", "1.5", "33", "2147483647", "4294967295", "NaN", "1"]) {
        const zip = await JSZip.loadAsync(template);
        const xml = await zip.file("xl/workbook.xml")!.async("string");
        zip.file("xl/workbook.xml", xml.replace('sheetId="2"', `sheetId="${sheetId}"`));
        const bytes = await zip.generateAsync({ type: "nodebuffer" });
        for (const worksheet of [undefined, "Statusy"]) {
          await expect(parseImportFile(bytes, { format: "XLSX", worksheet })).rejects.toThrow("ID a počet listů");
        }
      }
      expect(loader).not.toHaveBeenCalled();
    } finally { loader.mockRestore(); }
  });
  it("rejects invalid UTF8, tenant columns and oversized files/rows", async () => {
    await expect(parseImportFile(Buffer.from([0xff]), { format: "CSV" })).rejects.toThrow("UTF-8");
    await expect(parseImportFile(Buffer.from("tenant_id;status\na;OK"), { format: "CSV" })).rejects.toThrow("klienta");
    await expect(parseImportFile(Buffer.alloc(importLimits.bytes + 1), { format: "XLSX" })).rejects.toThrow("5 MiB");
    await expect(parseImportFile(Buffer.from("a;b\n" + "x;y\n".repeat(1001)), { format: "CSV", delimiter: ";" })).rejects.toThrow("1 000");
  });
  it("reads only the selected sheet and rejects numeric identifiers, formulas and dates", async () => {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("Other").addRow(["unused"]);
    const sheet = workbook.addWorksheet("Statusy");
    sheet.getColumn(2).width = 24;
    sheet.addRow(["store_code", "observed_at"]);
    sheet.addRow(["00123", "2026-01-01"]);
    const bytes = async () => Buffer.from(await workbook.xlsx.writeBuffer());
    expect(await parseImportFile(await bytes(), { format: "XLSX" })).toMatchObject({ sheets: ["Other", "Statusy"], rows: [] });
    expect(await parseImportFile(await bytes(), { format: "XLSX", worksheet: "Statusy" })).toMatchObject({ rows: [["00123", "2026-01-01"]] });
    for (const value of [123, new Date(), { formula: "1+1", result: 2 }, { richText: [{ text: "00123" }] }]) {
      sheet.getCell("A2").value = value;
      await expect(parseImportFile(await bytes(), { format: "XLSX", worksheet: "Statusy" })).rejects.toThrow("text");
    }
  });
  it("interprets only mapped Excel dates with explicit precision and offset", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Statusy");
    sheet.addRows([["id", "when"], ["00123", 46034], ["00456", new Date("2026-01-12T10:30:00Z")]]);
    const bytes = async () => Buffer.from(await workbook.xlsx.writeBuffer());
    const options = { format: "XLSX" as const, worksheet: "Statusy" };
    const context = { observedAtHeader: "when", xlsxTime: { precision: "TIMESTAMP" as const, offset: "+02:00" } };
    const result = await parseImportFile(await bytes(), options, context);
    expect(result.rows).toEqual([["00123", "2026-01-12T00:00:00.000+02:00"], ["00456", "2026-01-12T10:30:00.000+02:00"]]);
    expect(normalizeImportTime(result.rows[1][1], new Date("2026-10-16"))).toMatchObject({ precision: "TIMESTAMP", observedAt: "2026-01-12T08:30:00.000Z", originalTimezone: "+02:00" });
    await expect(parseImportFile(await bytes(), options, { observedAtHeader: "when" })).rejects.toThrow("explicitní");
    await expect(parseImportFile(await bytes(), options, { observedAtHeader: "when", xlsxTime: { precision: "DATE" } })).rejects.toThrow("obsahuje čas");
    sheet.getCell("B3").value = new Date("2026-01-13T00:00:00Z");
    const date = await parseImportFile(await bytes(), options, { observedAtHeader: "when", xlsxTime: { precision: "DATE" } });
    expect(date.rows[0][1]).toBe("2026-01-12");
    expect(normalizeImportTime(date.rows[0][1], new Date("2026-10-16"))).toMatchObject({ precision: "DATE", observedAt: null });
    sheet.getCell("A2").value = 123;
    await expect(parseImportFile(await bytes(), options, context)).rejects.toThrow("úvodní nuly");
    sheet.getCell("A2").value = "00123";
    sheet.getCell("B2").value = 46034.000000001;
    sheet.getCell("B2").numFmt = "yyyy-mm-dd";
    await expect(parseImportFile(await bytes(), options, { observedAtHeader: "when", xlsxTime: { precision: "DATE" } })).rejects.toThrow("obsahuje čas");
    await expect(parseImportFile(await bytes(), options, context)).rejects.toThrow("milisekundu");
    sheet.getCell("B2").numFmt = "General";
    sheet.getCell("B2").value = 60;
    await expect(parseImportFile(await bytes(), options, context)).rejects.toThrow("rozsah");
    workbook.properties.date1904 = true;
    sheet.getCell("B2").value = 1;
    expect((await parseImportFile(await bytes(), options, context)).rows[0][1]).toBe("1904-01-02T00:00:00.000+02:00");
  });
  it("rejects malformed archives", async () => {
    await expect(parseImportFile(Buffer.from("PK-invalid"), { format: "XLSX" })).rejects.toThrow("ZIP");
  });
  it("rejects macros, external relationships and archive bombs before ExcelJS", async () => {
    for (const [path, text] of [
      ["xl/vbaProject.bin", "macro"],
      ["xl/_rels/workbook.xml.rels", '<Relationship TargetMode="External" Target="https://example.test"/>'],
      ["xl/worksheets/sheet1.xml", "x".repeat(11 * 1024 * 1024)],
    ]) {
      const zip = new JSZip();
      zip.file(path, text);
      await expect(parseImportFile(await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }), { format: "XLSX", worksheet: "Statusy" })).rejects.toThrow(/makra|Externí|ZIP limity/);
    }
    const zip = new JSZip();
    for (let index = 0; index < 257; index++) zip.file(`item${index}.xml`, "<x/>");
    await expect(parseImportFile(await zip.generateAsync({ type: "nodebuffer" }), { format: "XLSX" })).rejects.toThrow("ZIP limity");
  });
  it("keeps date precision, validates calendars and rejects future/local times", () => {
    const now = new Date("2026-10-16T12:00:00Z");
    expect(normalizeImportTime("2026-02-28", now)).toMatchObject({ observedAt: null, observedDate: "2026-02-28", precision: "DATE" });
    expect(normalizeImportTime("2026-01-01T12:00:00+02:00", now)).toMatchObject({ observedAt: "2026-01-01T10:00:00.000Z", originalTimezone: "+02:00" });
    for (const text of ["0000-01-01", "2026-02-30", "2026-10-17", "2026-10-16T13:00:00Z", "2026-01-01T12:00:00", "2026-01-01T12:00:00.0001Z", "01. 01. 2026", "46000"]) expect(() => normalizeImportTime(text, now)).toThrow();
  });
  it("uses the business calendar date across a midnight boundary regardless of workspace timezone", () => {
    // At this instant Kiritimati is already Jan 2, while Europe/Prague is still Jan 1.
    expect(normalizeImportTime("2026-01-01T22:30:00Z", new Date("2026-01-02T00:00:00Z")))
      .toMatchObject({ observedAt: "2026-01-01T22:30:00.000Z", observedDate: "2026-01-01", precision: "TIMESTAMP" });
  });
  it("validates decoded XML relationships and coordinates before loading the workbook", async () => {
    for (const xml of ['<Relationships><Relationship TargetMode="Ex&#116;ernal"/></Relationships>', '<worksheet><sheetData><row r="2147483647"/></sheetData></worksheet>', '<!DOCTYPE x [<!ENTITY ext SYSTEM "file:///etc/hostname">]><x/>']) {
      const zip = new JSZip();
      zip.file("xl/worksheets/sheet1.xml", xml);
      await expect(parseImportFile(await zip.generateAsync({ type: "nodebuffer" }), { format: "XLSX", worksheet: "Statusy" })).rejects.toThrow(/Externí|Souřadnice|DTD/);
    }
  });
});