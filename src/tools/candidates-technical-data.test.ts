import { describe, it, expect, vi, beforeEach } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  registerCandidateTechnicalDataTools,
  registerResourceTechnicalDataTools,
  updateCandidateTechnicalData,
  updateResourceTechnicalData,
} from "./candidates-technical-data.js";
import * as dictionary from "../services/dictionary.js";
import * as boondClient from "../services/boond-client.js";

// ---- Shared fixtures ---------------------------------------------------

/** Mirrors the live `data.setting.*` shapes verified against BoondManager. */
const DICT_PAYLOAD = {
  data: {
    setting: {
      tool: [
        { id: 1, value: "C#", isEnabled: true },
        { id: 2, value: "React", isEnabled: true },
        { id: 3, value: "Obsolète", isEnabled: false }, // disabled → must not resolve
      ],
      activityArea: [
        {
          id: "g1",
          value: "Profils",
          option: [
            { id: 10, value: "Développeur" },
            { id: 11, value: "Architecte" },
          ],
        },
        {
          id: "g2",
          value: "Certifications",
          option: [{ id: 20, value: "AWS Certified" }],
        },
      ],
      expertiseArea: [
        { id: 100, value: "Banque [S1]" },
        { id: 101, value: "Assurance [S2]" },
        { id: 102, value: "Secteur historique sans code" }, // no [Sn] → rejected
      ],
      experience: [
        { id: 1, value: "Junior" },
        { id: 5, value: "Senior" },
      ],
      languageSpoken: [
        { id: "anglais", value: "Anglais", isEnabled: true }, // lowercase id
        { id: "allemand", value: "Allemand", isEnabled: true },
        { id: "Italien", value: "Italien", isEnabled: true }, // capitalized id (heterogeneous)
      ],
      languageLevel: [
        { id: "A1", value: "A1 - Elémentaire-", isEnabled: true },
        { id: "A2", value: "A2 - Elémentaire+", isEnabled: true },
        { id: "B1", value: "B1 - Indépendant-", isEnabled: true },
        { id: "B2", value: "B2 - Indépendant+", isEnabled: true },
        { id: "C1", value: "C1 - Expérimenté-", isEnabled: true },
        { id: "C2", value: "C2 - Expérimenté+", isEnabled: true },
      ],
    },
  },
};

function mockDictionary() {
  vi.spyOn(dictionary, "getDictionary").mockResolvedValue({
    payload: DICT_PAYLOAD,
    fetchedAt: 0,
    language: "fr",
  } as never);
}

/**
 * Mocks apiRequest for the read-modify-write cycle:
 *   GET /candidates/{id}/technical-data → tdId
 *   GET /technical-datas/{tdId}         → current DT attributes
 *   PUT /technical-datas/{tdId}         → echoes the written attributes
 * `currentAttrs` lets each test control the existing DT (for merge/shape tests).
 */
function mockApi(currentAttrs: Record<string, unknown> = {}, tdId: number | string = 29489) {
  return vi
    .spyOn(boondClient, "apiRequest")
    .mockImplementation(async (path: string, method: string, body?: unknown) => {
      if (method === "GET" && path.endsWith("/technical-data")) {
        return { data: { type: "candidate", attributes: { tdId } } } as never;
      }
      if (method === "GET" && path.startsWith("/technical-datas/")) {
        return { data: { type: "technicaldata", id: String(tdId), attributes: currentAttrs } } as never;
      }
      if (method === "PUT" && path.startsWith("/technical-datas/")) {
        const attrs = (body as { data?: { attributes?: unknown } } | undefined)?.data?.attributes ?? {};
        return { data: { type: "technicaldata", id: String(tdId), attributes: attrs } } as never;
      }
      throw new Error(`unexpected apiRequest ${method} ${path}`);
    });
}

/** Pull the attributes from the PUT call (the actual write). */
function putAttrs(spy: ReturnType<typeof vi.spyOn>): Record<string, unknown> {
  const putCall = spy.mock.calls.find((c) => c[1] === "PUT");
  expect(putCall, "a PUT write should have happened").toBeTruthy();
  return (putCall![2] as { data: { attributes: Record<string, unknown> } }).data.attributes;
}

describe("updateCandidateTechnicalData — label→id resolution", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("resolves tools by value AND by id, writes string ids, PUTs /technical-datas/{tdId}", async () => {
    mockDictionary();
    const api = mockApi({ tools: [] });

    const res = await updateCandidateTechnicalData({
      candidateId: "29514",
      tools: ["C#", "2"], // one by value, one by raw id
      mode: "merge",
    });

    const [path, method] = api.mock.calls.find((c) => c[1] === "PUT")!;
    expect(path).toBe("/technical-datas/29489");
    expect(method).toBe("PUT");
    // tools are wrapped as { tool: <id>, level: <int> } objects (BoondManager rejects
    // flat ids with 1017 on /tools/0/tool because tools carry a level; default 1: the API accepts 1–5).
    expect(putAttrs(api)["tools"]).toEqual([
      { tool: "1", level: 1 },
      { tool: "2", level: 1 },
    ]);
    expect(res.tdId).toBe("29489");
    // untouched fields are NOT sent
    expect(putAttrs(api)).not.toHaveProperty("activityAreas");
    expect(putAttrs(api)).not.toHaveProperty("skills");
  });

  it("writes tools as { tool: id } objects but activityAreas/expertiseAreas as flat ids", async () => {
    mockDictionary();
    const api = mockApi({ tools: [], activityAreas: [], expertiseAreas: [] });
    await updateCandidateTechnicalData({
      candidateId: "29514",
      tools: ["React"],
      activityAreas: ["Développeur"],
      expertiseAreas: ["Banque [S1]"],
      mode: "merge",
    });
    const attrs = putAttrs(api);
    expect(attrs["tools"]).toEqual([{ tool: "2", level: 1 }]); // wrapped + default level 1 (Boond accepts 1–5)
    expect(attrs["activityAreas"]).toEqual(["10"]); // flat
    expect(attrs["expertiseAreas"]).toEqual(["100"]); // flat
  });

  it("parses an explicit tool level (<outil>|<niveau>)", async () => {
    mockDictionary();
    const api = mockApi({ tools: [] });
    await updateCandidateTechnicalData({ candidateId: "29514", tools: ["C#|4", "React"], mode: "merge" });
    expect(putAttrs(api)["tools"]).toEqual([
      { tool: "1", level: 4 }, // explicit level
      { tool: "2", level: 1 }, // no level → 1
    ]);
  });

  it("is accent- and case-insensitive on labels", async () => {
    mockDictionary();
    const api = mockApi({ expertiseAreas: [] });
    await updateCandidateTechnicalData({
      candidateId: "29514",
      expertiseAreas: ["banque [s1]", "ASSURANCE [S2]"],
    });
    expect(putAttrs(api)["expertiseAreas"]).toEqual(["100", "101"]);
  });

  it("flattens the hierarchical activityArea dictionary onto its leaves", async () => {
    mockDictionary();
    const api = mockApi({ activityAreas: [] });
    await updateCandidateTechnicalData({
      candidateId: "29514",
      activityAreas: ["Développeur", "AWS Certified"], // leaves of distinct groups
    });
    expect(putAttrs(api)["activityAreas"]).toEqual(["10", "20"]);
  });

  it("resolves an experience label to its integer id", async () => {
    mockDictionary();
    const api = mockApi({});
    await updateCandidateTechnicalData({ candidateId: "29514", experience: "Senior" });
    expect(putAttrs(api)["experience"]).toBe(5);
  });
});

describe("updateCandidateTechnicalData — blocking errors (no partial write)", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("throws and performs NO write when any label is unresolved", async () => {
    mockDictionary();
    const api = mockApi({ tools: [] });
    await expect(updateCandidateTechnicalData({ candidateId: "29514", tools: ["C#", "InconnuXYZ"] })).rejects.toThrow(
      /InconnuXYZ/
    );
    expect(api).not.toHaveBeenCalled(); // resolution happens before any GET/PUT
  });

  it("rejects expertise labels outside the S1–S12 codified set", async () => {
    mockDictionary();
    const api = mockApi({ expertiseAreas: [] });
    await expect(
      updateCandidateTechnicalData({
        candidateId: "29514",
        expertiseAreas: ["Secteur historique sans code"],
      })
    ).rejects.toThrow(/Secteur historique sans code/);
    expect(api).not.toHaveBeenCalled();
  });

  it("does not resolve disabled (isEnabled:false) dictionary entries", async () => {
    mockDictionary();
    mockApi({ tools: [] });
    await expect(updateCandidateTechnicalData({ candidateId: "29514", tools: ["Obsolète"] })).rejects.toThrow(
      /Obsolète/
    );
  });

  it("lists every unresolved label across fields in one error", async () => {
    mockDictionary();
    mockApi({});
    const err = await updateCandidateTechnicalData({
      candidateId: "29514",
      tools: ["NopeTool"],
      expertiseAreas: ["NopeSector"],
      experience: "NopeXp",
    }).catch((e: Error) => e.message);
    // all three rejected entries are surfaced together (order-agnostic)
    expect(err).toContain("NopeTool");
    expect(err).toContain("NopeSector");
    expect(err).toContain("NopeXp");
  });
});

describe("updateCandidateTechnicalData — merge vs replace", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("merge: unions with the existing array, deduplicating (tools wrapped, level preserved)", async () => {
    mockDictionary();
    const api = mockApi({ tools: [{ tool: "1", level: 3 }] }); // C# already present with a level
    await updateCandidateTechnicalData({
      candidateId: "29514",
      tools: ["React"], // 2 (new)
      mode: "merge",
    });
    expect(putAttrs(api)["tools"]).toEqual([
      { tool: "1", level: 3 }, // existing level preserved
      { tool: "2", level: 1 },
    ]);
  });

  it("merge: a fresh tool entry overrides the existing one's level (new wins)", async () => {
    mockDictionary();
    const api = mockApi({ tools: [{ tool: "1", level: 1 }] });
    await updateCandidateTechnicalData({ candidateId: "29514", tools: ["C#|5"], mode: "merge" });
    expect(putAttrs(api)["tools"]).toEqual([{ tool: "1", level: 5 }]);
  });

  it("merge: also tolerates flat existing tool ids when extracting", async () => {
    mockDictionary();
    const api = mockApi({ tools: ["1"] }); // defensive: flat existing
    await updateCandidateTechnicalData({ candidateId: "29514", tools: ["React"], mode: "merge" });
    expect(putAttrs(api)["tools"]).toEqual([
      { tool: "1", level: 1 },
      { tool: "2", level: 1 },
    ]);
  });

  it("replace: keeps only the provided entries (tools wrapped)", async () => {
    mockDictionary();
    const api = mockApi({
      tools: [
        { tool: "1", level: 2 },
        { tool: "99", level: 4 },
      ],
    });
    await updateCandidateTechnicalData({
      candidateId: "29514",
      tools: ["React"],
      mode: "replace",
    });
    expect(putAttrs(api)["tools"]).toEqual([{ tool: "2", level: 1 }]);
  });

  it("defaults to merge when mode is omitted", async () => {
    mockDictionary();
    const api = mockApi({ tools: [{ tool: "1", level: 0 }] });
    await updateCandidateTechnicalData({ candidateId: "29514", tools: ["React"] });
    expect(putAttrs(api)["tools"]).toEqual([
      { tool: "1", level: 1 },
      { tool: "2", level: 1 },
    ]);
  });

  it("merge on activityAreas/expertiseAreas unions flat ids (no wrapper)", async () => {
    mockDictionary();
    const api = mockApi({ activityAreas: ["11"], expertiseAreas: ["101"] });
    await updateCandidateTechnicalData({
      candidateId: "29514",
      activityAreas: ["Développeur"], // → 10, unions with existing 11
      expertiseAreas: ["Banque [S1]"], // → 100, unions with existing 101
      mode: "merge",
    });
    expect(putAttrs(api)["activityAreas"]).toEqual(["11", "10"]);
    expect(putAttrs(api)["expertiseAreas"]).toEqual(["101", "100"]);
  });

  it("writes skills verbatim", async () => {
    mockDictionary();
    const api = mockApi({});
    await updateCandidateTechnicalData({ candidateId: "29514", skills: "C#, microservices" });
    expect(putAttrs(api)["skills"]).toBe("C#, microservices");
  });
});

describe("updateCandidateTechnicalData — languages (CEFR)", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("serializes { language: <id>, level: <CEFR id> }, resolving label/level by id OR value", async () => {
    mockDictionary();
    const api = mockApi({ languages: [] });
    await updateCandidateTechnicalData({
      candidateId: "29514",
      languages: ["Anglais|B2", "allemand|B1 - Indépendant-"], // level by id, then by value
    });
    expect(putAttrs(api)["languages"]).toEqual([
      { language: "anglais", level: "B2" }, // canonical lowercase id emitted
      { language: "allemand", level: "B1" },
    ]);
  });

  it("emits the exact canonical id for heterogeneous-cased languages", async () => {
    mockDictionary();
    const api = mockApi({ languages: [] });
    await updateCandidateTechnicalData({ candidateId: "29514", languages: ["italien|C1"] });
    expect(putAttrs(api)["languages"]).toEqual([{ language: "Italien", level: "C1" }]); // capitalized canonical id
  });

  it("allows a language with no level (empty level)", async () => {
    mockDictionary();
    const api = mockApi({ languages: [] });
    await updateCandidateTechnicalData({ candidateId: "29514", languages: ["Anglais"] });
    expect(putAttrs(api)["languages"]).toEqual([{ language: "anglais", level: "" }]);
  });

  it("merge: converts existing {language,level} objects and dedups (new level wins)", async () => {
    mockDictionary();
    const api = mockApi({
      languages: [
        { language: "anglais", level: "A1" },
        { language: "français", level: "" }, // legacy id absent from current dict → preserved
      ],
    });
    await updateCandidateTechnicalData({ candidateId: "29514", languages: ["Anglais|C1"], mode: "merge" });
    expect(putAttrs(api)["languages"]).toEqual([
      { language: "anglais", level: "C1" }, // overridden
      { language: "français", level: "" }, // preserved untouched
    ]);
  });

  it("rejects an unknown language (blocking, no write)", async () => {
    mockDictionary();
    const api = mockApi({ languages: [] });
    await expect(updateCandidateTechnicalData({ candidateId: "29514", languages: ["Klingon|B2"] })).rejects.toThrow(
      /Klingon/
    );
    expect(api).not.toHaveBeenCalled();
  });

  it("rejects an unknown CEFR level (blocking, no write)", async () => {
    mockDictionary();
    const api = mockApi({ languages: [] });
    await expect(
      updateCandidateTechnicalData({ candidateId: "29514", languages: ["Anglais|courant"] })
    ).rejects.toThrow(/courant/);
    expect(api).not.toHaveBeenCalled();
  });
});

describe("updateCandidateTechnicalData — references (professional experiences)", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("creates a new experience (no id) with a temporary negative id, splitting dates into month/year", async () => {
    mockDictionary();
    const api = mockApi({ references: [] });
    await updateCandidateTechnicalData({
      candidateId: "29514",
      references: [
        {
          title: "Développeur backend",
          company: "ACME",
          location: "Paris",
          startDate: "2021-03",
          endDate: "2023-06-15",
          skills: "Node, PostgreSQL",
          description: "Conception d'API.",
        },
      ],
    });
    // Full round-trip shape: every field present (no startDate/endDate — not persisted).
    expect(putAttrs(api)["references"]).toEqual([
      {
        id: "-1",
        title: "Développeur backend",
        company: "ACME",
        location: "Paris",
        skills: "Node, PostgreSQL",
        startYear: "2021",
        startMonth: "3",
        endYear: "2023",
        endMonth: "6",
        description: "Conception d'API.",
      },
    ]);
  });

  it("OMITS the month/year keys on a dateless entry (the API rejects '' for them)", async () => {
    mockDictionary();
    const api = mockApi({ references: [] });
    await updateCandidateTechnicalData({
      candidateId: "29514",
      references: [{ title: "Sans dates", description: "d" }],
    });
    // Empty string is rejected (1002 Wrong attribute) — the date keys must be absent, not "".
    // Non-date strings stay "" (the API accepts those).
    expect(putAttrs(api)["references"]).toEqual([
      {
        id: "-1",
        title: "Sans dates",
        company: "",
        location: "",
        skills: "",
        description: "d",
      },
    ]);
  });

  it("gives each new (id-less) experience its own decreasing temp id", async () => {
    mockDictionary();
    const api = mockApi({ references: [] });
    await updateCandidateTechnicalData({
      candidateId: "29514",
      references: [
        { title: "Poste A", description: "desc A" },
        { title: "Poste B", description: "desc B" },
      ],
    });
    const refs = putAttrs(api)["references"] as Array<{ id: string }>;
    expect(refs.map((r) => r.id)).toEqual(["-1", "-2"]);
  });

  it("merge: updates the existing experience matching an id and keeps the others verbatim", async () => {
    mockDictionary();
    const existing = [
      { id: "500", title: "Ancien titre", description: "ancienne desc" },
      { id: "501", title: "Autre", description: "autre desc" },
    ];
    const api = mockApi({ references: existing });
    await updateCandidateTechnicalData({
      candidateId: "29514",
      references: [{ id: "500", title: "Titre mis à jour", description: "nouvelle desc" }],
      mode: "merge",
    });
    const refs = putAttrs(api)["references"] as Array<Record<string, unknown>>;
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({ id: "500", title: "Titre mis à jour", description: "nouvelle desc" });
    // untouched entry: string keys filled to "", empty date keys stripped (not sent as "")
    expect(refs[1]).toEqual({
      id: "501",
      title: "Autre",
      company: "",
      location: "",
      skills: "",
      description: "autre desc",
    });
  });

  it("merge: appends a new experience after the preserved existing ones", async () => {
    mockDictionary();
    const api = mockApi({ references: [{ id: "500", title: "Existant", description: "d" }] });
    await updateCandidateTechnicalData({
      candidateId: "29514",
      references: [{ title: "Nouveau poste", description: "nd" }],
      mode: "merge",
    });
    const refs = putAttrs(api)["references"] as Array<{ id: string; title: string }>;
    expect(refs.map((r) => r.id)).toEqual(["500", "-1"]);
    expect(refs[1].title).toBe("Nouveau poste");
  });

  it("replace: keeps only the provided experiences", async () => {
    mockDictionary();
    const api = mockApi({
      references: [
        { id: "500", title: "A", description: "a" },
        { id: "501", title: "B", description: "b" },
      ],
    });
    await updateCandidateTechnicalData({
      candidateId: "29514",
      references: [{ id: "501", title: "B updated", description: "b2" }],
      mode: "replace",
    });
    const refs = putAttrs(api)["references"] as Array<Record<string, unknown>>;
    expect(refs).toEqual([
      {
        id: "501",
        title: "B updated",
        company: "",
        location: "",
        skills: "",
        description: "b2",
      },
    ]);
  });

  it("never emits startDate/endDate (not persisted), only granular month/year", async () => {
    mockDictionary();
    const api = mockApi({ references: [] });
    await updateCandidateTechnicalData({
      candidateId: "29514",
      references: [{ title: "Avec dates", startDate: "2020-01", endDate: "2021-12", description: "d" }],
    });
    const ref = (putAttrs(api)["references"] as Array<Record<string, unknown>>)[0];
    expect(ref).not.toHaveProperty("startDate");
    expect(ref).not.toHaveProperty("endDate");
    expect(ref).toMatchObject({ startYear: "2020", startMonth: "1", endYear: "2021", endMonth: "12" });
  });

  it("strips the stored empty '' month/year keys on an existing entry (the API rejects them)", async () => {
    mockDictionary();
    // Real prod shape (candidate #18560): dateless references stored with startMonth:"".
    const api = mockApi({
      references: [{ id: "48457", title: "Formateur", startMonth: "", startYear: "", description: "x" }],
    });
    await updateCandidateTechnicalData({
      candidateId: "29514",
      references: [{ title: "Nouveau", description: "n" }],
      mode: "merge",
    });
    const refs = putAttrs(api)["references"] as Array<Record<string, unknown>>;
    // the empty date keys are dropped; non-date string keys are filled to ""
    expect(refs[0]).toEqual({
      id: "48457",
      title: "Formateur",
      company: "",
      location: "",
      skills: "",
      description: "x",
    });
    expect(refs[0]).not.toHaveProperty("startMonth");
    expect(refs[0]).not.toHaveProperty("startYear");
  });

  it("PRESERVES non-whitelisted fields the API returned on an existing reference (merge, untouched)", async () => {
    mockDictionary();
    // The raw /technical-datas GET can carry fields beyond the known set; dropping
    // them makes the API 422 the whole array. They must survive the round-trip.
    const api = mockApi({
      references: [
        { id: "48457", title: "Dev", description: "x", startDate: "2020-01-01", contractType: "5", nbMonths: "12" },
      ],
    });
    await updateCandidateTechnicalData({
      candidateId: "29514",
      references: [{ title: "Nouveau", description: "n" }],
      mode: "merge",
    });
    const refs = putAttrs(api)["references"] as Array<Record<string, unknown>>;
    // extra fields preserved verbatim; empty/absent date keys stay absent
    expect(refs[0]).toMatchObject({
      id: "48457",
      startDate: "2020-01-01",
      contractType: "5",
      nbMonths: "12",
    });
    expect(refs[0]).not.toHaveProperty("startMonth");
    expect(refs[0]).not.toHaveProperty("endMonth");
  });

  it("PRESERVES an existing reference's stored fields when UPDATING it by id (merge)", async () => {
    mockDictionary();
    const api = mockApi({
      references: [
        {
          id: "48457",
          title: "Ancien",
          description: "x",
          company: "ACME",
          startMonth: "3",
          startYear: "2019",
          customField: "keep-me",
        },
      ],
    });
    await updateCandidateTechnicalData({
      candidateId: "29514",
      references: [{ id: "48457", title: "Nouveau titre", description: "y" }],
      mode: "merge",
    });
    const refs = putAttrs(api)["references"] as Array<Record<string, unknown>>;
    // title/description overridden by input; every other stored field preserved
    expect(refs[0]).toMatchObject({
      id: "48457",
      title: "Nouveau titre",
      description: "y",
      company: "ACME",
      startMonth: "3",
      startYear: "2019",
      customField: "keep-me",
    });
  });
});

describe("updateCandidateTechnicalData — tool level validation", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("rejects a tool level outside 1–5 (blocking, no write)", async () => {
    mockDictionary();
    const api = mockApi({ tools: [] });
    await expect(updateCandidateTechnicalData({ candidateId: "29514", tools: ["C#|9"] })).rejects.toThrow(/1–5/);
    expect(api).not.toHaveBeenCalled();
  });

  it("rejects an explicit level 0 (technical data accepts 1–5 only), no write", async () => {
    mockDictionary();
    const api = mockApi({ tools: [] });
    await expect(updateCandidateTechnicalData({ candidateId: "29514", tools: ["C#|0"] })).rejects.toThrow(/1–5/);
    expect(api).not.toHaveBeenCalled();
  });

  it("rejects a non-integer tool level (blocking, no write)", async () => {
    mockDictionary();
    const api = mockApi({ tools: [] });
    await expect(updateCandidateTechnicalData({ candidateId: "29514", tools: ["C#|abc"] })).rejects.toThrow(/1–5/);
    expect(api).not.toHaveBeenCalled();
  });
});

describe("updateCandidateTechnicalData — guards", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("throws when nothing is provided to update", async () => {
    mockDictionary();
    mockApi({});
    await expect(updateCandidateTechnicalData({ candidateId: "29514" })).rejects.toThrow(/Rien à mettre à jour/);
  });

  it("throws when the candidate has no technical data (tdId absent)", async () => {
    mockDictionary();
    vi.spyOn(boondClient, "apiRequest").mockImplementation(async (path: string, method: string) => {
      if (method === "GET" && path.endsWith("/technical-data")) {
        return { data: { type: "candidate", attributes: {} } } as never; // no tdId
      }
      throw new Error(`unexpected ${method} ${path}`);
    });
    await expect(updateCandidateTechnicalData({ candidateId: "29514", tools: ["C#"] })).rejects.toThrow(/tdId/);
  });
});

describe("updateResourceTechnicalData — same logic, resource lookup path", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("resolves the tdId via /resources/{id}/technical-data, then PUTs the shared /technical-datas/{tdId}", async () => {
    mockDictionary();
    const api = mockApi({ tools: [] });
    await updateResourceTechnicalData({
      resourceId: "113",
      tools: ["C#"],
      expertiseAreas: ["Banque [S1]"],
      mode: "merge",
    });

    // tdId lookup hits the RESOURCE path, not /candidates
    const lookup = api.mock.calls.find((c) => c[1] === "GET" && String(c[0]).endsWith("/technical-data"));
    expect(lookup![0]).toBe("/resources/113/technical-data");
    // the write targets the shared technical-datas endpoint
    const [path, method] = api.mock.calls.find((c) => c[1] === "PUT")!;
    expect(path).toBe("/technical-datas/29489");
    expect(method).toBe("PUT");
    expect(putAttrs(api)["tools"]).toEqual([{ tool: "1", level: 1 }]);
    expect(putAttrs(api)["expertiseAreas"]).toEqual(["100"]);
  });

  it("blocks on an unresolved label (no write), like the candidate tool", async () => {
    mockDictionary();
    const api = mockApi({ tools: [] });
    await expect(updateResourceTechnicalData({ resourceId: "113", tools: ["InconnuXYZ"] })).rejects.toThrow(
      /InconnuXYZ/
    );
    expect(api).not.toHaveBeenCalled();
  });
});

describe("registerResourceTechnicalDataTools", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("registers boond_resources_technical_data_update as a write tool", () => {
    const server = { registerTool: vi.fn() } as unknown as McpServer;
    registerResourceTechnicalDataTools(server);
    const call = vi
      .mocked(server.registerTool)
      .mock.calls.find((c) => c[0] === "boond_resources_technical_data_update");
    expect(call).toBeTruthy();
    expect(call![1].annotations?.readOnlyHint).toBe(false);
  });
});

describe("registerCandidateTechnicalDataTools", () => {
  function createMockServer() {
    return { registerTool: vi.fn() } as unknown as McpServer;
  }

  beforeEach(() => vi.restoreAllMocks());

  it("registers boond_candidates_technical_data_update as a write tool", () => {
    const server = createMockServer();
    registerCandidateTechnicalDataTools(server);
    const call = vi
      .mocked(server.registerTool)
      .mock.calls.find((c) => c[0] === "boond_candidates_technical_data_update");
    expect(call).toBeTruthy();
    expect(call![1].annotations?.readOnlyHint).toBe(false);
  });

  it("handler returns isError (not a throw) on an unresolved label", async () => {
    mockDictionary();
    const api = mockApi({ tools: [] });
    const server = createMockServer();
    registerCandidateTechnicalDataTools(server);
    const handler = vi
      .mocked(server.registerTool)
      .mock.calls.find((c) => c[0] === "boond_candidates_technical_data_update")![2] as (
      p: Record<string, unknown>
    ) => Promise<{ isError?: boolean; content: { text: string }[] }>;

    const res = await handler({ candidateId: "29514", tools: ["InconnuXYZ"], mode: "merge" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/InconnuXYZ/);
    expect(api).not.toHaveBeenCalled();
  });
});
