// ─────────────────────────────────────────────────────────────────────────────
// Tool levels & tool-write helpers (shared, single source of truth)
//
// BoondManager stores a tool proficiency as an integer 0–5. Versusmind's
// reference is the legend of the Showcase "dossiers de compétences" (0–100).
// This module defines that scale ONCE (LEVEL_SCALE) and the reusable machinery
// to resolve tool labels → ids and merge/replace `{ tool, level }` arrays, so
// candidates, resources and besoins (opportunities) all read and write levels
// the same way and stay comparable.
// ─────────────────────────────────────────────────────────────────────────────

export const MIN_LEVEL = 0;
export const MAX_LEVEL = 5;

export interface ToolLevel {
  /** BoondManager stored level (0–5). */
  boond: number;
  /** Versusmind label. */
  label: string;
  /** Meaning on a besoin: the minimum level expected. */
  meaning: string;
  /** Showcase equivalent (0–100). */
  showcase: number;
}

/** The Versusmind tool-level reference, aligned on the Showcase DC legend. */
export const LEVEL_SCALE: readonly ToolLevel[] = [
  { boond: 0, label: "Non évalué", meaning: "Outil cité, niveau non précisé", showcase: 0 },
  { boond: 1, label: "A des notions", meaning: "Connaissance suffisante, montée en compétence possible", showcase: 20 },
  { boond: 2, label: "A pratiqué ponctuellement", meaning: "Déjà utilisé sur au moins une mission", showcase: 40 },
  {
    boond: 3,
    label: "A pratiqué de façon significative",
    meaning: "Autonome, pratique régulière sur plusieurs missions",
    showcase: 60,
  },
  { boond: 4, label: "Est capable de former", meaning: "Référent technique attendu sur l'outil", showcase: 80 },
  { boond: 5, label: "Encadre techniquement une équipe", meaning: "Lead technique attendu sur l'outil", showcase: 100 },
] as const;

/** Boond level → Versusmind label (empty string if out of range). */
export function levelLabel(boond: number): string {
  return LEVEL_SCALE.find((l) => l.boond === boond)?.label ?? "";
}

/** The shared legend embedded in every tool-level description so writers note the same way. */
export const LEVEL_LEGEND_FR =
  "Niveau = entier 0–5, référentiel Versusmind (légende des dossiers de compétences Showcase) : " +
  "0 = non évalué ; 1 = a des notions ; 2 = a pratiqué ponctuellement ; " +
  "3 = a pratiqué de façon significative ; 4 = est capable de former ; " +
  "5 = encadre techniquement une équipe. Correspondance Showcase : niveau × 20.";

/** Besoin-specific addendum: on a besoin the level is the minimum expected. */
/**
 * BoondManager stores a besoin's tools as a flat list of ids (RAML
 * opportunities/informationBodyPut: `tools: string[]`, column AO_OUTILS) —
 * there is NO level on a besoin, unlike technical data (`{ tool, level }`).
 */
export const LEVEL_NOTE_NEED =
  " Sur un besoin, BoondManager ne stocke PAS de niveau (liste d'outils seule) : un niveau fourni est contrôlé (0–5) mais non enregistré, et le retour le signale.";

/** Technical data (candidates/resources): the API only accepts levels 1–5 (RAML technicalDatas/bodyPut). */
export const LEVEL_NOTE_TECHDATA =
  " Dossier technique : BoondManager n'accepte que les niveaux 1–5 ; un outil sans niveau est écrit au niveau 1, un niveau 0 est refusé.";

/** Level bounds accepted by the technical-data endpoint. */
export const TECHDATA_LEVELS = { minLevel: 1, defaultLevel: 1 } as const;

/** Candidate/resource addendum: a tool only cited in free-text (no mission) caps at 2. */
export const LEVEL_NOTE_FREETEXT_CAP =
  " Règle de notation : ne pas dépasser 2 pour un outil qui n'apparaît que dans les compétences en texte libre, sans mission qui l'atteste.";

function clampLevel(n: number): number {
  if (n < MIN_LEVEL) return MIN_LEVEL;
  if (n > MAX_LEVEL) return MAX_LEVEL;
  return n;
}

/** Showcase (0–100) → Boond (0–5): nearest integer, clamped. (70 → 4, 60 → 3, 50 → 3.) */
export function showcaseToBoondLevel(showcase: number): number {
  return clampLevel(Math.round(showcase / 20));
}

/** Boond (0–5) → Showcase (0–100). (3 → 60.) */
export function boondToShowcaseLevel(boond: number): number {
  return clampLevel(Math.round(boond)) * 20;
}

// ─── Generic tool-write helpers (shared by DT candidate/resource + besoin) ────

export interface DictEntry {
  id: string | number;
  value?: string;
  isEnabled?: boolean;
  option?: unknown[];
}

/** A label→id resolver built from a dictionary node. Matches id exact OR value (normalized). */
export interface Resolver {
  resolve(label: string): string | number | undefined;
}

/** Accent + case insensitive normalization for forgiving label matching. */
export function norm(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
}

export function buildResolver(entries: DictEntry[]): Resolver {
  const byNormValue = new Map<string, string | number>();
  const byNormId = new Map<string, string | number>();
  for (const e of entries) {
    if (!e || e.isEnabled === false) continue;
    if (e.id === undefined || e.id === null) continue;
    byNormId.set(norm(String(e.id)), e.id);
    if (typeof e.value === "string") byNormValue.set(norm(e.value), e.id);
  }
  return {
    resolve(label: string) {
      const n = norm(label);
      return byNormId.get(n) ?? byNormValue.get(n);
    },
  };
}

export function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/**
 * Extract the dictionary id from an existing array element, tolerating every
 * shape BoondManager may return: a flat id string, a typed-key object
 * ({ tool: "aws" } / { tool: { id } }), or a generic { id } object.
 */
export function existingId(el: unknown, wrapKey?: string): string {
  if (el && typeof el === "object") {
    const o = el as Record<string, unknown>;
    if (wrapKey && o[wrapKey] !== undefined && o[wrapKey] !== null) {
      const v = o[wrapKey];
      return v !== null && typeof v === "object" ? String((v as { id?: unknown }).id) : String(v);
    }
    if (o["id"] !== undefined && o["id"] !== null) return String(o["id"]);
  }
  return String(el);
}

/** Split a `"<label>|<level>"` entry into its label and optional level suffix (split on the LAST `|`). */
export function splitLevel(raw: string): { label: string; level?: string } {
  const i = raw.lastIndexOf("|");
  if (i < 0) return { label: raw.trim() };
  return { label: raw.slice(0, i).trim(), level: raw.slice(i + 1).trim() };
}

// `type` (not `interface`) so this satisfies the Record<string, unknown>
// constraint of mergeKeyed — interfaces can be augmented, so TS won't treat them as such.
export type ToolWrite = { tool: string; level: number };

/** Coerce an existing tools element ({tool,level} | {id} | flat id) to the writable shape. */
/**
 * Existing technical-data tool → writable `{ tool, level }`. The endpoint only
 * accepts levels 1–5, so a missing/0/out-of-range level is written back as 1 —
 * otherwise one legacy entry would make BoondManager reject the whole PUT.
 */
export function normExistingTool(el: unknown): ToolWrite | null {
  const id = existingId(el, "tool");
  if (!id || id === "undefined" || id === "null") return null;
  let level: number = TECHDATA_LEVELS.defaultLevel;
  if (el && typeof el === "object") {
    const n = Number((el as Record<string, unknown>)["level"]);
    if (Number.isInteger(n) && n >= TECHDATA_LEVELS.minLevel && n <= MAX_LEVEL) level = n;
  }
  return { tool: id, level };
}

/**
 * Merge/replace a keyed object-array (e.g. tools keyed by `tool`): fresh entries
 * win on key conflicts; in merge mode, existing entries (normalized to the
 * writable shape) are kept unless overridden. Dedups by key.
 */
export function mergeKeyed<T extends Record<string, unknown>>(
  existing: unknown[],
  fresh: T[],
  keyField: keyof T & string,
  normalize: (el: unknown) => T | null,
  mode: "merge" | "replace"
): T[] {
  const map = new Map<string, T>();
  if (mode === "merge") {
    for (const el of existing) {
      const n = normalize(el);
      if (n) map.set(String(n[keyField]), n);
    }
  }
  for (const f of fresh) map.set(String(f[keyField]), f);
  return [...map.values()];
}

/**
 * Parse caller tool inputs (`"<outil>"` or `"<outil>|<niveau 0-5>"`) into
 * `{ tool: <id>, level: <int 0-5> }`, resolving labels via `resolver`. Unresolved
 * labels and out-of-range levels are pushed to `rejected` (caller decides to
 * block) — a resolved entry is still emitted only when its label resolved.
 */
export function parseToolEntries(
  raws: string[] | undefined,
  resolver: Resolver,
  rejected: string[],
  opts: { minLevel?: number; defaultLevel?: number } = {}
): ToolWrite[] {
  const minLevel = opts.minLevel ?? MIN_LEVEL;
  const defaultLevel = opts.defaultLevel ?? MIN_LEVEL;
  const out: ToolWrite[] = [];
  for (const raw of raws ?? []) {
    const { label, level } = splitLevel(raw);
    const id = resolver.resolve(label);
    if (id === undefined) rejected.push(`tools: "${label}"`);
    let lvl = defaultLevel;
    if (level !== undefined && level !== "") {
      const n = Number(level);
      if (!Number.isInteger(n) || n < minLevel || n > MAX_LEVEL)
        rejected.push(`tools (niveau): "${raw}" (entier ${minLevel}–${MAX_LEVEL} attendu)`);
      else lvl = n;
    }
    if (id !== undefined) out.push({ tool: String(id), level: lvl });
  }
  return out;
}

/** Build an id→value map from a `setting.tool` dictionary node (for label rendering on read). */
export function buildToolLabelMap(entries: DictEntry[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const e of entries) {
    if (!e || e.id === undefined || e.id === null) continue;
    if (typeof e.value === "string") map.set(String(e.id), e.value);
  }
  return map;
}

/**
 * Render a `{ tool, level }[]` array as human-readable lines with the tool label
 * (from `labelMap`) and the Versusmind level label, e.g.
 *   - .Net: C# (csharp) — niveau 3 (A pratiqué de façon significative)
 */
export function renderToolList(tools: unknown[], labelMap: Map<string, string>): string {
  const lines: string[] = [];
  for (const t of tools) {
    const id = existingId(t, "tool");
    if (!id || id === "undefined" || id === "null") continue;
    const label = labelMap.get(id) ?? id;
    // A besoin's tools are bare ids (no level stored): print the label only.
    const rawLevel = t && typeof t === "object" ? (t as Record<string, unknown>)["level"] : undefined;
    if (rawLevel === undefined || rawLevel === null) {
      lines.push(`  - ${label} (${id})`);
      continue;
    }
    const n = Number(rawLevel);
    const level = Number.isInteger(n) ? n : 0;
    const lvl = levelLabel(level);
    lines.push(`  - ${label} (${id}) — niveau ${level}${lvl ? ` (${lvl})` : ""}`);
  }
  return lines.join("\n");
}
