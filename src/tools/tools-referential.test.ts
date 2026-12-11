import { describe, it, expect, vi, beforeEach } from "vitest";
import * as boondClient from "../services/boond-client.js";
import * as dictionary from "../services/dictionary.js";
import { logger } from "../services/logger.js";
import { addToolsToReferential, buildToolsAddPlan } from "./tools-referential.js";
import { ApplicationToolsAddSchema } from "../schemas/index.js";

const SETTINGS = [
  { id: "datassas", isEnabled: true },
  { id: "oldtool", isEnabled: false }, // disabled: must be sent back unchanged
];
const DICT = {
  fr: [
    { id: "datassas", value: "Data : SSAS" },
    { id: "oldtool", value: "Old tool" },
  ],
  en: [
    { id: "datassas", value: "Data: SSAS" },
    { id: "oldtool", value: "Old tool" },
  ],
  es: [
    { id: "datassas", value: "Data: SSAS" },
    { id: "oldtool", value: "Old tool" },
  ],
};

const ITEM_INVOICE = {
  fr: { monthly: [{ id: "1", value: "Prestation [BILL_PERIOD_MONTH]" }], schedule: [{ id: "1", value: "[X]" }] },
  en: { monthly: [{ id: "1", value: "Service [BILL_PERIOD_MONTH]" }], schedule: [{ id: "1", value: "[X]" }] },
  es: { monthly: [{ id: "1", value: "Servicio [BILL_PERIOD_MONTH]" }], schedule: [{ id: "1", value: "[X]" }] },
};

const NEW = [
  { id: "datasnowflake", label: "Data : Snowflake" },
  { id: "dataalteryx", label: "Data : Alteryx" },
];

type Call = [string, string, unknown?, Record<string, unknown>?];

interface MockOpts {
  settings?: unknown[];
  dict?: Record<"fr" | "en" | "es", unknown[]>;
  failOn?: (path: string, method: string, query?: Record<string, unknown>) => Error | undefined;
}

function mockApi(opts: MockOpts = {}) {
  const settings = opts.settings ?? SETTINGS;
  const dict = opts.dict ?? DICT;
  const api = vi.spyOn(boondClient, "apiRequest");
  api.mockReset();
  api.mockImplementation(async (path, method = "GET", _body, query) => {
    const err = opts.failOn?.(path, method, query as Record<string, unknown>);
    if (err) throw err;
    if (path === "/application/settings" && method === "GET") return { data: { setting: { tool: settings } } } as never;
    if (path === "/application/dictionary" && method === "GET") {
      const lang = (query as { language: keyof typeof DICT }).language;
      return {
        data: { setting: { tool: dict[lang], itemInvoice: ITEM_INVOICE[lang], civility: [{ id: "1", value: lang }] } },
      } as never;
    }
    return { data: {} } as never; // PUT / POST
  });
  return api;
}

/** getDictionary(force) after the write → pretend the new tools are now readable. */
function mockRefreshedDictionary(tools: { id: string; value: string }[]) {
  return vi.spyOn(dictionary, "getDictionary").mockResolvedValue({
    payload: { data: { setting: { tool: [...DICT.fr, ...tools] } } },
    fetchedAt: 0,
    language: "fr",
  } as never);
}

const calls = (api: ReturnType<typeof mockApi>) => api.mock.calls as unknown as Call[];
const writes = (api: ReturnType<typeof mockApi>) => calls(api).filter((c) => c[1] !== "GET");

describe("buildToolsAddPlan", () => {
  it("classifies new, already present, label-only, and conflicts", () => {
    const plan = buildToolsAddPlan(
      [
        { id: "datasnowflake", label: "Data : Snowflake" }, // new
        { id: "datassas", label: "data : ssas" }, // present (normalized label match)
        { id: "oldtool", label: "Autre libellé" }, // id exists with another label → conflict
        { id: "newid", label: "old TOOL" }, // label owned by existing "oldtool" → conflict
      ],
      [...SETTINGS, { id: "declaredonly" }],
      DICT.fr
    );
    expect(plan.toAdd.map((t) => t.id)).toEqual(["datasnowflake"]);
    expect(plan.alreadyPresent.map((t) => t.id)).toEqual(["datassas"]);
    expect(plan.conflicts).toHaveLength(2);
    expect(plan.conflicts.join(" ")).toContain('id "oldtool" existe déjà');
    expect(plan.conflicts.join(" ")).toContain('déjà utilisé par l\'outil existant "oldtool"');
  });

  it("puts a declared-but-unlabelled id in labelOnly (repair of an interrupted run)", () => {
    const plan = buildToolsAddPlan([{ id: "declaredonly", label: "Declared" }], [{ id: "declaredonly" }], DICT.fr);
    expect(plan.labelOnly.map((t) => t.id)).toEqual(["declaredonly"]);
  });

  it("flags duplicates inside the request", () => {
    const plan = buildToolsAddPlan(
      [
        { id: "abc", label: "A" },
        { id: "abc", label: "B" },
      ],
      SETTINGS,
      DICT.fr
    );
    expect(plan.conflicts[0]).toContain("plusieurs fois");
  });
});

describe("addToolsToReferential", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("preview (no confirm): reads only, writes nothing, shows the plan", async () => {
    const api = mockApi();
    const text = await addToolsToReferential(NEW, false);
    expect(writes(api)).toHaveLength(0);
    expect(text).toContain("APERÇU");
    expect(text).toContain("datasnowflake → « Data : Snowflake »");
    expect(text).toContain("confirm: true");
  });

  it("confirm: backup first, then FULL settings list + additions, then FULL dictionary list per language", async () => {
    const api = mockApi();
    const refresh = mockRefreshedDictionary(NEW.map((t) => ({ id: t.id, value: t.label })));
    const text = await addToolsToReferential(NEW, true);

    const w = writes(api);
    // Order: backup → settings → dictionary fr/en/es
    expect(w.map((c) => `${c[1]} ${c[0]}`)).toEqual([
      "POST /application/backup-dictionary",
      "PUT /application/settings",
      "PUT /application/dictionary",
      "PUT /application/dictionary",
      "PUT /application/dictionary",
    ]);

    const settingsBody = w[1][2] as { data: { setting: { tool: unknown[] } } };
    expect(settingsBody.data.setting.tool).toEqual([
      { id: "datassas", isEnabled: true },
      { id: "oldtool", isEnabled: false }, // existing entry preserved as-is
      { id: "datasnowflake", isEnabled: true },
      { id: "dataalteryx", isEnabled: true },
    ]);

    const frPut = w.find((c) => c[0] === "/application/dictionary" && c[3]?.language === "fr")!;
    expect((frPut[2] as { data: { setting: { tool: unknown[] } } }).data.setting.tool).toEqual([
      ...DICT.fr,
      { id: "datasnowflake", value: "Data : Snowflake" },
      { id: "dataalteryx", value: "Data : Alteryx" },
    ]);
    const enPut = w.find((c) => c[0] === "/application/dictionary" && c[3]?.language === "en")!;
    expect((enPut[2] as { data: { setting: { tool: unknown[] } } }).data.setting.tool).toHaveLength(4);

    expect(refresh).toHaveBeenCalledWith({ force: true });
    expect(text).toContain("✅ datasnowflake → « Data : Snowflake »");
    expect(text).toContain("fr : 2 libellé(s) écrit(s)");
  });

  it("does nothing when every requested tool is already present", async () => {
    const api = mockApi();
    const text = await addToolsToReferential([{ id: "datassas", label: "Data : SSAS" }], true);
    expect(writes(api)).toHaveLength(0);
    expect(text).toContain("Rien à écrire");
  });

  it("blocks all writes on a conflict", async () => {
    const api = mockApi();
    await expect(addToolsToReferential([{ id: "oldtool", label: "Renamed" }], true)).rejects.toThrow(/Conflit/);
    expect(writes(api)).toHaveLength(0);
  });

  it("refuses to write when the current referential reads back empty (would risk wiping it)", async () => {
    const api = mockApi({ settings: [] });
    await expect(addToolsToReferential(NEW, true)).rejects.toThrow(/vide ou illisible/);
    expect(writes(api)).toHaveLength(0);
  });

  it("aborts before any write when the backup fails", async () => {
    const api = mockApi({
      failOn: (p, m) => (p === "/application/backup-dictionary" && m === "POST" ? new Error("500 boom") : undefined),
    });
    await expect(addToolsToReferential(NEW, true)).rejects.toThrow(/Sauvegarde des libellés impossible/);
    expect(writes(api).some((c) => c[1] === "PUT")).toBe(false);
  });

  it("backup-dictionary 405 (route not exposed): logs a chunked full snapshot, then writes", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined as never);
    const api = mockApi({
      failOn: (p, m) =>
        p === "/application/backup-dictionary" && m === "POST"
          ? new Error("BoondManager API 405 Method Not Allowed: 405: HTTP 405")
          : undefined,
    });
    mockRefreshedDictionary(NEW.map((t) => ({ id: t.id, value: t.label })));
    const text = await addToolsToReferential(NEW, true);

    // Snapshot reads en + es before any PUT
    const firstPut = calls(api).findIndex((c) => c[1] === "PUT");
    const enRead = calls(api).findIndex((c) => c[1] === "GET" && c[3]?.language === "en");
    expect(enRead).toBeGreaterThanOrEqual(0);
    expect(enRead).toBeLessThan(firstPut);

    const snaps = info.mock.calls.filter((c) => String(c[1]).includes("pre-write snapshot"));
    const lists = snaps.map((c) => (c[0] as { list: string }).list);
    expect(lists).toEqual(["settings", "dictionary.fr", "dictionary.en", "dictionary.es"]);
    const settingsSnap = snaps[0][0] as { items: unknown[]; snapshotId: string };
    expect(settingsSnap.items).toEqual(SETTINGS);
    expect(settingsSnap.snapshotId).toMatch(/^tools-snapshot-/);

    expect(writes(api).filter((c) => c[1] === "PUT")).toHaveLength(4);
    expect(text).toContain("instantané complet journalisé");
    expect(text).toContain(settingsSnap.snapshotId);
  });

  it("backup-dictionary 404 also falls back; a failed en/es read during fallback aborts with no write", async () => {
    vi.spyOn(logger, "info").mockImplementation(() => undefined as never);
    const api = mockApi({
      failOn: (p, m, q) => {
        if (p === "/application/backup-dictionary" && m === "POST") return new Error("BoondManager API 404 Not Found");
        if (p === "/application/dictionary" && m === "GET" && q?.language === "es") return new Error("500 boom");
        return undefined;
      },
    });
    await expect(addToolsToReferential(NEW, true)).rejects.toThrow(/instantané de secours impossible/);
    expect(writes(api).some((c) => c[1] === "PUT")).toBe(false);
  });

  it("echoes itemInvoice unchanged from the same language's GET (server-required on PUT)", async () => {
    const api = mockApi();
    mockRefreshedDictionary(NEW.map((t) => ({ id: t.id, value: t.label })));
    await addToolsToReferential(NEW, true);
    for (const lang of ["fr", "en", "es"] as const) {
      const put = writes(api).find((c) => c[0] === "/application/dictionary" && c[3]?.language === lang)!;
      const setting = (put[2] as { data: { setting: Record<string, unknown> } }).data.setting;
      expect(setting.itemInvoice).toEqual(ITEM_INVOICE[lang]);
      expect(Object.keys(setting).sort()).toEqual(["itemInvoice", "tool"]); // nothing else sent
    }
  });

  it("on a 422 naming another missing setting key, retries once echoing it from the GET", async () => {
    let frAttempts = 0;
    const api = mockApi({
      failOn: (p, m, q) => {
        if (p === "/application/dictionary" && m === "PUT" && q?.language === "fr" && ++frAttempts === 1)
          return new Error(
            "BoondManager API 422 Unprocessable Entity: 1017 - Missing required attribute (parameter: /data/setting/civility)"
          );
        return undefined;
      },
    });
    mockRefreshedDictionary(NEW.map((t) => ({ id: t.id, value: t.label })));
    const text = await addToolsToReferential(NEW, true);
    const frPuts = writes(api).filter((c) => c[0] === "/application/dictionary" && c[3]?.language === "fr");
    expect(frPuts).toHaveLength(2);
    expect((frPuts[1][2] as { data: { setting: Record<string, unknown> } }).data.setting.civility).toEqual([
      { id: "1", value: "fr" },
    ]);
    expect(text).toContain("fr : 2 libellé(s) écrit(s)");
  });

  it("repairs an interrupted run: tools declared without labels → no settings PUT, labels only", async () => {
    const api = mockApi({
      settings: [...SETTINGS, { id: "datasnowflake", isEnabled: true }, { id: "dataalteryx", isEnabled: true }],
    });
    mockRefreshedDictionary(NEW.map((t) => ({ id: t.id, value: t.label })));
    const text = await addToolsToReferential(NEW, true);
    expect(writes(api).some((c) => c[0] === "/application/settings")).toBe(false);
    expect(writes(api).filter((c) => c[0] === "/application/dictionary")).toHaveLength(3);
    expect(text).toContain("libellé à poser (2)");
  });

  it("treats BoondManager's __notTranslated__ placeholder as 'no label': replaced in place, others kept", async () => {
    const PH = "__notTranslated__";
    const withPh = (base: { id: string; value: string }[]) => [
      ...base,
      { id: "othertool", value: PH }, // unrelated placeholder: must be sent back untouched
      { id: "datasnowflake", value: PH },
      { id: "dataalteryx", value: PH },
    ];
    const api = mockApi({
      settings: [...SETTINGS, { id: "datasnowflake", isEnabled: true }, { id: "dataalteryx", isEnabled: true }],
      dict: { fr: withPh(DICT.fr), en: withPh(DICT.en), es: withPh(DICT.es) },
    });
    mockRefreshedDictionary(NEW.map((t) => ({ id: t.id, value: t.label })));
    const text = await addToolsToReferential(NEW, true);

    expect(writes(api).some((c) => c[0] === "/application/settings")).toBe(false);
    const frPut = writes(api).find((c) => c[0] === "/application/dictionary" && c[3]?.language === "fr")!;
    expect((frPut[2] as { data: { setting: { tool: unknown[] } } }).data.setting.tool).toEqual([
      ...DICT.fr,
      { id: "othertool", value: PH },
      { id: "datasnowflake", value: "Data : Snowflake" },
      { id: "dataalteryx", value: "Data : Alteryx" },
    ]);
    expect(text).toContain("libellé à poser (2)");
    expect(text).toContain("fr : 2 libellé(s) écrit(s)");
  });

  it("explains the admin requirement on a 403", async () => {
    mockApi({
      failOn: (p, m) =>
        p === "/application/settings" && m === "PUT" ? new Error("BoondManager API 403 Forbidden") : undefined,
    });
    await expect(addToolsToReferential(NEW, true)).rejects.toThrow(/réservé aux administrateurs/);
  });

  it("a non-fr label failure is a warning; the fr labels still succeed", async () => {
    mockApi({
      failOn: (p, m, q) =>
        p === "/application/dictionary" && m === "PUT" && q?.language === "es"
          ? new Error("422 language disabled")
          : undefined,
    });
    mockRefreshedDictionary(NEW.map((t) => ({ id: t.id, value: t.label })));
    const text = await addToolsToReferential(NEW, true);
    expect(text).toContain("es : ⚠️ non écrit");
    expect(text).toContain("fr : 2 libellé(s) écrit(s)");
  });

  it("a fr label failure after declaration reports the partial state and the idempotent retry", async () => {
    mockApi({
      failOn: (p, m, q) =>
        p === "/application/dictionary" && m === "PUT" && q?.language === "fr" ? new Error("500 boom") : undefined,
    });
    await expect(addToolsToReferential(NEW, true)).rejects.toThrow(
      /Outils déclarés, mais l'écriture des libellés fr a échoué/
    );
  });
});

describe("ApplicationToolsAddSchema", () => {
  it("rejects ids that are not 3–50 lowercase letters/digits", () => {
    for (const id of ["Snowflake", "data snowflake", "ab", "data-snowflake"]) {
      expect(ApplicationToolsAddSchema.safeParse({ tools: [{ id, label: "X" }] }).success).toBe(false);
    }
    expect(
      ApplicationToolsAddSchema.safeParse({ tools: [{ id: "datasnowflake", label: "Data : Snowflake" }] }).success
    ).toBe(true);
  });
});
