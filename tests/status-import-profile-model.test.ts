import { describe, expect, it } from "vitest";
import { importProfileInputSchema, mergeProfileStatuses, profileFormValues, type ImportProfile } from "@/lib/status-import-contract";

const profile: ImportProfile = {
  id: "40000000-0000-4000-8000-000000000001", version: 1, name: "Český",
  mapping: { version: 1, sourceSystem: "source", mode: "ATOMIC", timeContract: "ISO_DATE_OR_OFFSET",
    columns: { promotion_code: "Akce", store_code: "Prodejna", chain_code: "Řetězec", observed_at: "Čas", status: "Stav" }, statuses: { Ano: "OK" } },
  fileSelection: { format: "XLSX", worksheet: "Statusy" },
};

describe("import profile form model", () => {
  it("restores selection and mapping without sharing mutable form objects", () => {
    const values = profileFormValues(profile);
    expect(values).toMatchObject({ format: "XLSX", worksheet: "Statusy", source: "source", columns: { status: "Stav" }, statuses: { Ano: "OK" } });
    values.columns.status = "Jiný";
    expect(profile.mapping.columns.status).toBe("Stav");
    expect(profileFormValues({ ...profile, fileSelection: { format: "CSV" } })).toMatchObject({ format: "CSV", delimiter: "auto", worksheet: "" });
  });
  it("keeps saved translations and exposes new values for explicit mapping", () => {
    expect(mergeProfileStatuses({ Ano: "OK" }, { Ano: "", Nový: "" })).toEqual({ Ano: "OK", Nový: "" });
  });
  it("rejects incomplete or dangerous reusable settings", () => {
    const input = { name: profile.name, mapping: profile.mapping, fileSelection: profile.fileSelection };
    expect(importProfileInputSchema.safeParse(input).success).toBe(true);
    expect(importProfileInputSchema.safeParse({ ...input, mapping: { ...profile.mapping, correction: {} } }).success).toBe(false);
    expect(importProfileInputSchema.safeParse({ ...input, fileSelection: { format: "CSV", worksheet: "Statusy" } }).success).toBe(false);
    expect(importProfileInputSchema.safeParse({ ...input, mapping: { ...profile.mapping, columns: { status: "Stav" } } }).success).toBe(false);
  });
  it("restores explicit Excel precision and offset and rejects incomplete choices", () => {
    const mapping = { ...profile.mapping, xlsxTime: { precision: "TIMESTAMP" as const, offset: "+02:00" } };
    expect(profileFormValues({ ...profile, mapping }).xlsxTime).toEqual(mapping.xlsxTime);
    expect(importProfileInputSchema.safeParse({ name: profile.name, mapping, fileSelection: { format: "CSV" } }).success).toBe(false);
    for (const xlsxTime of [{ precision: "TIMESTAMP" }, { precision: "TIMESTAMP", offset: "-00:00" }, { precision: "TIMESTAMP", offset: "+14:30" }, { precision: "DATE", offset: "Z" }, {}]) {
      expect(importProfileInputSchema.safeParse({ name: profile.name, mapping: { ...mapping, xlsxTime }, fileSelection: profile.fileSelection }).success).toBe(false);
    }
  });
});
