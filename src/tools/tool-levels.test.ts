import { describe, it, expect } from "vitest";
import {
  LEVEL_SCALE,
  LEVEL_LEGEND_FR,
  LEVEL_NOTE_NEED,
  LEVEL_NOTE_FREETEXT_CAP,
  levelLabel,
  showcaseToBoondLevel,
  boondToShowcaseLevel,
  buildResolver,
  parseToolEntries,
  TECHDATA_LEVELS,
  mergeKeyed,
  normExistingTool,
  buildToolLabelMap,
  renderToolList,
  splitLevel,
  type DictEntry,
} from "./tool-levels.js";

const TOOLS: DictEntry[] = [
  { id: 1, value: "C#", isEnabled: true },
  { id: 2, value: "React", isEnabled: true },
  { id: 3, value: "Obsolète", isEnabled: false },
];

describe("LEVEL_SCALE reference", () => {
  it("covers 0–5 with the Versusmind labels and the ×20 Showcase mapping", () => {
    expect(LEVEL_SCALE).toHaveLength(6);
    expect(LEVEL_SCALE.map((l) => l.boond)).toEqual([0, 1, 2, 3, 4, 5]);
    for (const l of LEVEL_SCALE) expect(l.showcase).toBe(l.boond * 20);
    expect(levelLabel(0)).toBe("Non évalué");
    expect(levelLabel(5)).toBe("Encadre techniquement une équipe");
    expect(levelLabel(9)).toBe("");
  });

  it("legend text carries the full legend and the Showcase correspondence", () => {
    expect(LEVEL_LEGEND_FR).toContain("0 = non évalué");
    expect(LEVEL_LEGEND_FR).toContain("encadre techniquement une équipe");
    expect(LEVEL_LEGEND_FR).toContain("niveau × 20");
    expect(LEVEL_NOTE_NEED).toContain("ne stocke PAS de niveau");
    expect(LEVEL_NOTE_FREETEXT_CAP).toContain("ne pas dépasser 2");
  });
});

describe("Showcase ↔ Boond conversion (nearest, clamped)", () => {
  it("rounds to the nearest level (70 → 4, 60 → 3, 50 → 3)", () => {
    expect(showcaseToBoondLevel(70)).toBe(4);
    expect(showcaseToBoondLevel(60)).toBe(3);
    expect(showcaseToBoondLevel(50)).toBe(3);
    expect(showcaseToBoondLevel(80)).toBe(4);
    expect(showcaseToBoondLevel(0)).toBe(0);
  });
  it("clamps out-of-range Showcase values to 0–5", () => {
    expect(showcaseToBoondLevel(110)).toBe(5);
    expect(showcaseToBoondLevel(-20)).toBe(0);
  });
  it("maps Boond → Showcase as ×20, clamped", () => {
    expect(boondToShowcaseLevel(3)).toBe(60);
    expect(boondToShowcaseLevel(5)).toBe(100);
    expect(boondToShowcaseLevel(7)).toBe(100);
  });
});

describe("splitLevel", () => {
  it("splits on the LAST pipe (labels may contain a pipe)", () => {
    expect(splitLevel("Cloud: AWS|2")).toEqual({ label: "Cloud: AWS", level: "2" });
    expect(splitLevel("React")).toEqual({ label: "React" });
    expect(splitLevel("A|B|3")).toEqual({ label: "A|B", level: "3" });
  });
});

describe("parseToolEntries", () => {
  const resolver = buildResolver(TOOLS);

  it("with TECHDATA_LEVELS: missing level → 1, explicit 0 rejected (technical data accepts 1–5)", () => {
    const rejected: string[] = [];
    const out = parseToolEntries(["React", "c#|0"], resolver, rejected, TECHDATA_LEVELS);
    expect(out).toEqual([
      { tool: "2", level: 1 },
      { tool: "1", level: 1 },
    ]);
    expect(rejected).toEqual(['tools (niveau): "c#|0" (entier 1–5 attendu)']);
  });

  it("renderToolList prints bare ids (besoin) without a level", () => {
    const map = new Map([["2", "React"]]);
    expect(renderToolList(["2"], map)).toBe("  - React (2)");
  });

  it("resolves labels (case/accent-insensitive) and defaults missing level to 0", () => {
    const rejected: string[] = [];
    const out = parseToolEntries(["c#|3", "React"], resolver, rejected);
    expect(rejected).toEqual([]);
    expect(out).toEqual([
      { tool: "1", level: 3 },
      { tool: "2", level: 0 },
    ]);
  });

  it("rejects an unresolved label", () => {
    const rejected: string[] = [];
    parseToolEntries(["Snowflake|4"], resolver, rejected);
    expect(rejected).toContain('tools: "Snowflake"');
  });

  it("rejects a level outside 0–5", () => {
    const rejected: string[] = [];
    parseToolEntries(["React|7"], resolver, rejected);
    expect(rejected.some((r) => r.includes("niveau"))).toBe(true);
  });

  it("does not resolve a disabled dictionary entry", () => {
    const rejected: string[] = [];
    parseToolEntries(["Obsolète"], resolver, rejected);
    expect(rejected).toContain('tools: "Obsolète"');
  });
});

describe("mergeKeyed + normExistingTool", () => {
  it("merge keeps existing tools and lets a fresh level override", () => {
    const existing = [
      { tool: "1", level: 1 },
      { tool: "9", level: 2 },
    ];
    const fresh = [{ tool: "1", level: 4 }];
    const out = mergeKeyed(existing, fresh, "tool", normExistingTool, "merge");
    expect(out).toContainEqual({ tool: "1", level: 4 });
    expect(out).toContainEqual({ tool: "9", level: 2 });
    expect(out).toHaveLength(2);
  });

  it("replace drops the existing list", () => {
    const existing = [{ tool: "1", level: 1 }];
    const fresh = [{ tool: "2", level: 3 }];
    const out = mergeKeyed(existing, fresh, "tool", normExistingTool, "replace");
    expect(out).toEqual([{ tool: "2", level: 3 }]);
  });
});

describe("renderToolList", () => {
  it("renders id → label and the Versusmind level label", () => {
    const map = buildToolLabelMap(TOOLS);
    const rendered = renderToolList([{ tool: "2", level: 3 }], map);
    expect(rendered).toContain("React (2)");
    expect(rendered).toContain("niveau 3 (A pratiqué de façon significative)");
  });
});
