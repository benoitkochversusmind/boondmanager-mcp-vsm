import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CandidateTechnicalDataUpdateSchema, ResourceTechnicalDataUpdateSchema } from "../schemas/index.js";
import type { CandidateTechnicalDataUpdateInput, ResourceTechnicalDataUpdateInput } from "../schemas/index.js";
import { apiRequest, formatDetailResponse } from "../services/boond-client.js";
import { buildJsonApiBody } from "./crud-factory.js";
import { getDictionary, resolveDictionaryPath } from "../services/dictionary.js";
import {
  buildResolver,
  asArray,
  existingId,
  splitLevel,
  mergeKeyed,
  normExistingTool,
  parseToolEntries,
  LEVEL_LEGEND_FR,
  LEVEL_NOTE_TECHDATA,
  TECHDATA_LEVELS,
  LEVEL_NOTE_FREETEXT_CAP,
  type DictEntry,
  type Resolver,
} from "./tool-levels.js";
import type { JsonApiResponse, JsonApiResource } from "../types.js";

// ---- Candidate technical-data (Dossier Technique) write tool ----------------
//
// Updates a candidate's "Dossier Technique" (DT): tools, activity areas,
// expertise sectors, skills, experience, languages. Label→id resolution is
// done against the live BoondManager dictionaries (accent/case-insensitive),
// and ANY unresolved label is a hard error — no partial write.
//
// Verified live shapes:
//   - GET /candidates/{id}/technical-data → attributes.tdId (the DT id).
//   - PUT envelope resource type is `technicaldata` (GET /technical-datas/{id}).
//   - setting.tool          : flat list {id,value,isEnabled}.
//   - setting.activityArea  : hierarchical (groups with .option[] leaves) → flatten on leaves.
//   - setting.expertiseArea : restricted to the S1–S12 codified set (value matches /\[S\d+\]/) ;
//                             historical non-S entries are rejected (not resolvable).
//   - setting.experience    : flat list {id:number,value}.
//   - PUT write shapes differ per DT field (TAB_DT storage + live GET reads):
//       * tools          → `tool|level` pairs ⇒ array of { tool: <id>, level: <int 0-5> }
//                          (a flat id is rejected with 1017 on /tools/0/tool; level 0 = non évalué).
//       * activityAreas  → pipe-delimited ids ⇒ flat id array (as the GET returns).
//       * expertiseAreas → pipe-delimited ids ⇒ flat id array (as the GET returns).
//       * languages      → array of { language: <setting.languageSpoken id>, level: <setting.languageLevel CEFR id> }.

const S_CODE_RE = /\[S\d+\]/;

/** Flatten the hierarchical activityArea dictionary onto its leaves (group.option[]). */
function flattenActivityAreas(node: unknown): DictEntry[] {
  if (!Array.isArray(node)) return [];
  const leaves: DictEntry[] = [];
  for (const group of node) {
    if (!group || typeof group !== "object") continue;
    const opts = (group as DictEntry).option;
    if (Array.isArray(opts)) {
      for (const o of opts) if (o && typeof o === "object") leaves.push(o as DictEntry);
    }
  }
  return leaves;
}

/** Keep only the S1–S12 codified expertise sectors (value contains "[Sn]"). */
function sCodedExpertise(node: unknown): DictEntry[] {
  if (!Array.isArray(node)) return [];
  return (node as DictEntry[]).filter((e) => e && typeof e.value === "string" && S_CODE_RE.test(e.value));
}

/**
 * Merge (union, dedup) or replace a DT id-array, emitting the EXACT write shape
 * BoondManager expects for that field (verified against the TAB_DT storage spec
 * + live reads):
 *   - `tools` are stored as `tool|level` pairs → each entry is an object keyed
 *     by `tool` (`wrapKey = "tool"`); a flat id is rejected with 1017 on
 *     `/tools/0/tool`.
 *   - `activityAreas` / `expertiseAreas` are plain pipe-delimited ids → flat id
 *     arrays (no wrapKey), matching exactly how the GET tab returns them.
 * `newIds` are always string ids already resolved from the dictionary.
 */
function buildArray(existing: unknown[], newIds: string[], mode: "merge" | "replace", wrapKey?: string): unknown[] {
  const existingIds = existing.map((e) => existingId(e, wrapKey));
  const finalIds = mode === "replace" ? [...newIds] : Array.from(new Set([...existingIds, ...newIds]));
  return wrapKey ? finalIds.map((id) => ({ [wrapKey]: id })) : finalIds;
}

// `type` (not `interface`) so these satisfy the Record<string, unknown> constraint
// of mergeKeyed — interfaces can be augmented, so TS won't treat them as such.
type LanguageWrite = { language: string; level: string };

/** Coerce an existing DT languages element ({language,level} | flat "lang|level") to the writable shape. */
function normExistingLanguage(el: unknown): LanguageWrite | null {
  if (el && typeof el === "object") {
    const o = el as Record<string, unknown>;
    const language = o["language"] !== undefined ? String(o["language"]) : o["id"] !== undefined ? String(o["id"]) : "";
    if (!language) return null;
    return { language, level: o["level"] !== undefined && o["level"] !== null ? String(o["level"]) : "" };
  }
  const s = String(el ?? "");
  if (!s) return null;
  const i = s.indexOf("|");
  return i >= 0 ? { language: s.slice(0, i), level: s.slice(i + 1) } : { language: s, level: "" };
}

export interface TechnicalDataUpdateResult {
  response: JsonApiResponse;
  tdId: string;
  applied: string[];
}

/** The DT fields shared by candidates and resources (everything but the entity id). */
type TechnicalDataFields = Omit<CandidateTechnicalDataUpdateInput, "candidateId">;

/** A single professional-experience entry as accepted from the caller. */
type ReferenceInput = NonNullable<TechnicalDataFields["references"]>[number];

/**
 * Non-date string keys that stay present as "" on every reference (harmless — the
 * API accepts empty strings for these; verified: a 422 over references never cites
 * company/location/skills, only the date fields).
 */
const STRING_REF_KEYS = ["title", "company", "location", "skills", "description"] as const;

/**
 * The granular month/year keys (REF_*_MOIS/ANNEE). BoondManager's PUT treats these
 * as OPTIONAL numeric fields: a real value ("2020", "1") is accepted, absence is
 * accepted, but an EMPTY STRING "" is rejected with `1002 - Wrong or missing
 * attribute` — and one bad entry 422s the whole array. So these keys are emitted
 * ONLY when they hold a real value, and stripped whenever empty (verified in prod:
 * existing references stored with startMonth:"" 422'd until the empty keys were
 * dropped; a new entry with real dates passed).
 */
const DATE_REF_KEYS = ["startMonth", "startYear", "endMonth", "endYear"] as const;

/** A reference object of the DT payload — open shape (fields beyond the known ones are preserved). */
type ReferenceObject = Record<string, unknown>;

/** Split "YYYY-MM" / "YYYY-MM-DD" into { year, month } (month un-padded, 1–12); null-ish when absent. */
function splitYearMonth(d?: string): { year?: string; month?: string } {
  if (!d) return {};
  const m = /^(\d{4})-(\d{2})/.exec(d);
  if (!m) return {};
  return { year: m[1], month: String(Number(m[2])) };
}

/** Fill each non-date mandatory string key with "" when absent. Mutates & returns. */
function fillStringRefKeys(o: ReferenceObject): ReferenceObject {
  for (const k of STRING_REF_KEYS) {
    if (o[k] === undefined || o[k] === null) o[k] = "";
  }
  return o;
}

/** Drop any month/year key that is empty/absent — the API rejects "" for these. Mutates & returns. */
function stripEmptyDateKeys(o: ReferenceObject): ReferenceObject {
  for (const k of DATE_REF_KEYS) {
    const v = o[k];
    if (v === undefined || v === null || v === "") delete o[k];
  }
  return o;
}

/**
 * Build a reference from caller input. `base` (an existing reference read back
 * from the DT) is spread FIRST so that when updating an existing entry we PRESERVE
 * every field BoondManager returned — the API requires those fields back on update
 * and silently 422s the whole array if any is dropped. Input fields then override.
 * `startDate`/`endDate` are split into the granular month/year columns the API
 * persists (REF_*_MOIS/ANNEE); the non-persisted `startDate`/`endDate` are never
 * emitted. Empty month/year keys are stripped (the API rejects "" for them).
 */
function buildReferenceWrite(r: ReferenceInput, id: string, base?: ReferenceObject): ReferenceObject {
  const o: ReferenceObject = base ? { ...base } : {};
  o.id = id;
  o.title = r.title;
  o.description = r.description;
  if (r.company !== undefined) o.company = r.company;
  if (r.location !== undefined) o.location = r.location;
  if (r.skills !== undefined) o.skills = r.skills;
  if (r.startDate !== undefined) {
    const s = splitYearMonth(r.startDate);
    o.startMonth = s.month;
    o.startYear = s.year;
  }
  if (r.endDate !== undefined) {
    const e = splitYearMonth(r.endDate);
    o.endMonth = e.month;
    o.endYear = e.year;
  }
  fillStringRefKeys(o);
  return stripEmptyDateKeys(o);
}

/**
 * Re-serialize an EXISTING reference (read back from the DT) for a merge PUT.
 * Preserves EVERY field the read returned — no whitelist, no dropping — fills the
 * mandatory string keys, and strips empty month/year keys (BoondManager stores
 * dateless references with startMonth:"" but its PUT rejects that empty string).
 */
function normalizeExistingReference(el: unknown): ReferenceObject {
  const o: ReferenceObject = el && typeof el === "object" ? { ...(el as ReferenceObject) } : {};
  o.id = o.id !== undefined && o.id !== null ? String(o.id) : "";
  fillStringRefKeys(o);
  return stripEmptyDateKeys(o);
}

/**
 * Merge/replace the DT `references` array (professional experiences), keyed by id:
 *   - an input reference WITH `id` updates the matching existing entry (its stored
 *     fields are preserved, input overrides on top);
 *   - an input reference WITHOUT `id` is a new entry, assigned a temporary
 *     negative id (-1, -2, …) — BoondManager assigns the real id on write;
 *   - in `merge`, existing entries not cited by id are preserved in full (every
 *     stored field kept, mandatory keys filled); in `replace`, only the provided
 *     references survive.
 * Every emitted entry carries all mandatory keys so the API never 422s the array
 * over a missing (even empty) field.
 */
function buildReferences(
  existing: unknown[],
  provided: ReferenceInput[],
  mode: "merge" | "replace"
): ReferenceObject[] {
  const out: ReferenceObject[] = [];
  let temp = -1;

  if (mode === "replace") {
    for (const r of provided) out.push(buildReferenceWrite(r, r.id ?? String(temp--)));
    return out;
  }

  // merge: override existing entries by id, keep the rest, append id-less new ones.
  const overrides = new Map<string, ReferenceInput>();
  for (const r of provided) if (r.id) overrides.set(r.id, r);
  for (const el of existing) {
    const eid = existingId(el);
    const ov = overrides.get(eid);
    if (ov) {
      // Update: spread the existing stored reference, then apply input on top.
      const base = el && typeof el === "object" ? (el as ReferenceObject) : undefined;
      out.push(buildReferenceWrite(ov, eid, base));
      overrides.delete(eid);
    } else {
      out.push(normalizeExistingReference(el));
    }
  }
  // ids provided but not currently present → explicit upserts (no base to preserve).
  for (const [id, r] of overrides) out.push(buildReferenceWrite(r, id));
  // brand-new entries (no id).
  for (const r of provided) if (!r.id) out.push(buildReferenceWrite(r, String(temp--)));
  return out;
}

/** Parent entity carrying the DT — only the tdId-lookup path/label differs. */
interface TechnicalDataParent {
  apiPath: "candidates" | "resources";
  label: string;
  id: string;
}

/** Candidate wrapper — resolves the tdId via /candidates/{id}/technical-data. */
export async function updateCandidateTechnicalData(
  input: CandidateTechnicalDataUpdateInput
): Promise<TechnicalDataUpdateResult> {
  return updateEntityTechnicalData({ apiPath: "candidates", label: "candidat", id: input.candidateId }, input);
}

/** Resource wrapper — resolves the tdId via /resources/{id}/technical-data. */
export async function updateResourceTechnicalData(
  input: ResourceTechnicalDataUpdateInput
): Promise<TechnicalDataUpdateResult> {
  return updateEntityTechnicalData({ apiPath: "resources", label: "ressource", id: input.resourceId }, input);
}

/**
 * Core, reusable logic. Resolves labels → ids, reads the current DT, applies
 * merge/replace, and PUTs the shared `/technical-datas/{tdId}` endpoint. Throws
 * on any unresolved label (with the explicit list) before performing any write.
 * Only the tdId lookup depends on the parent entity (candidate vs resource).
 */
async function updateEntityTechnicalData(
  parent: TechnicalDataParent,
  input: TechnicalDataFields
): Promise<TechnicalDataUpdateResult> {
  const mode = input.mode ?? "merge";

  // 1. Load dictionaries once and build resolvers.
  const dict = await getDictionary();
  const toolResolver = buildResolver(asArray(resolveDictionaryPath(dict.payload, "setting.tool")) as DictEntry[]);
  const activityResolver = buildResolver(
    flattenActivityAreas(resolveDictionaryPath(dict.payload, "setting.activityArea"))
  );
  const expertiseResolver = buildResolver(
    sCodedExpertise(resolveDictionaryPath(dict.payload, "setting.expertiseArea"))
  );
  const experienceResolver = buildResolver(
    asArray(resolveDictionaryPath(dict.payload, "setting.experience")) as DictEntry[]
  );
  const languageResolver = buildResolver(
    asArray(resolveDictionaryPath(dict.payload, "setting.languageSpoken")) as DictEntry[]
  );
  const languageLevelResolver = buildResolver(
    asArray(resolveDictionaryPath(dict.payload, "setting.languageLevel")) as DictEntry[]
  );

  // 2. Resolve every provided label; collect rejected entries (no silent drop,
  //    no partial write — a single rejection blocks the whole call).
  const rejected: string[] = [];
  function resolveAll(labels: string[] | undefined, resolver: Resolver, field: string): string[] {
    if (!labels) return [];
    const ids: string[] = [];
    for (const label of labels) {
      const id = resolver.resolve(label);
      if (id === undefined) rejected.push(`${field}: "${label}"`);
      else ids.push(String(id));
    }
    return ids;
  }
  const activityIds = resolveAll(input.activityAreas, activityResolver, "activityAreas");
  const expertiseIds = resolveAll(input.expertiseAreas, expertiseResolver, "expertiseAreas");

  // tools: "<outil>" or "<outil>|<niveau 0-5>" → { tool: <id>, level: <int, défaut 0> }.
  const toolEntries = parseToolEntries(input.tools, toolResolver, rejected, TECHDATA_LEVELS);

  // languages: "<langue>|<niveau CEFR>" → { language: <id>, level: <CEFR id|""> }.
  const languageEntries: LanguageWrite[] = [];
  for (const raw of input.languages ?? []) {
    const { label, level } = splitLevel(raw);
    const langId = languageResolver.resolve(label);
    if (langId === undefined) rejected.push(`languages: "${label}"`);
    let levelId = "";
    if (level !== undefined && level !== "") {
      const lv = languageLevelResolver.resolve(level);
      if (lv === undefined) rejected.push(`languages (niveau CEFR A1–C2): "${level}"`);
      else levelId = String(lv);
    }
    if (langId !== undefined) languageEntries.push({ language: String(langId), level: levelId });
  }

  let experienceId: number | undefined;
  if (input.experience !== undefined) {
    const r = experienceResolver.resolve(input.experience);
    if (r === undefined) rejected.push(`experience: "${input.experience}"`);
    else experienceId = Number(r);
  }

  if (rejected.length > 0) {
    throw new Error(
      `Entrée(s) non résolue(s) ou invalide(s) — aucune écriture effectuée. Vérifiez l'orthographe ou utilisez ` +
        `boond_application_dictionary (setting.tool / setting.activityArea / setting.expertiseArea — secteurs ` +
        `restreints à S1–S12 / setting.experience / setting.languageSpoken / setting.languageLevel).\n  - ` +
        `${rejected.join("\n  - ")}`
    );
  }

  // 3. Resolve tdId via the parent's technical-data tab, then read the current DT
  //    (for merge union + element-shape detection). The tdId lookup is the ONLY
  //    parent-dependent step — the write below targets the shared /technical-datas.
  const tdLookup = await apiRequest(`/${parent.apiPath}/${parent.id}/technical-data`, "GET");
  const tdEntity = Array.isArray(tdLookup.data) ? tdLookup.data[0] : tdLookup.data;
  const tdId = (tdEntity?.attributes as Record<string, unknown> | undefined)?.["tdId"];
  if (tdId === undefined || tdId === null) {
    throw new Error(`Dossier technique introuvable pour ${parent.label} #${parent.id} (attribut tdId absent).`);
  }
  const tdIdStr = String(tdId);

  const current = await apiRequest(`/technical-datas/${tdIdStr}`, "GET");
  const currentEntity = (Array.isArray(current.data) ? current.data[0] : current.data) as JsonApiResource | undefined;
  const cur = (currentEntity?.attributes ?? {}) as Record<string, unknown>;

  // 4. Build the attributes to write (only fields the caller touched).
  const attrs: Record<string, unknown> = {};
  const applied: string[] = [];
  if (input.tools) {
    // tools carry a level (stored `tool|level`) → array of { tool: <id>, level: <int> }.
    attrs["tools"] = mergeKeyed(asArray(cur["tools"]), toolEntries, "tool", normExistingTool, mode);
    applied.push(`tools (${(attrs["tools"] as unknown[]).length})`);
  }
  if (input.activityAreas) {
    // Plain pipe-delimited ids → flat id array (matches the GET tab shape).
    attrs["activityAreas"] = buildArray(asArray(cur["activityAreas"]), activityIds, mode);
    applied.push(`activityAreas (${(attrs["activityAreas"] as unknown[]).length})`);
  }
  if (input.expertiseAreas) {
    // Plain pipe-delimited ids → flat id array (matches the GET tab shape).
    attrs["expertiseAreas"] = buildArray(asArray(cur["expertiseAreas"]), expertiseIds, mode);
    applied.push(`expertiseAreas (${(attrs["expertiseAreas"] as unknown[]).length})`);
  }
  if (input.languages) {
    // { language: <id>, level: <CEFR id|""> } objects, deduped by language.
    attrs["languages"] = mergeKeyed(asArray(cur["languages"]), languageEntries, "language", normExistingLanguage, mode);
    applied.push(`languages (${(attrs["languages"] as unknown[]).length})`);
  }
  if (input.skills !== undefined) {
    attrs["skills"] = input.skills;
    applied.push("skills");
  }
  if (experienceId !== undefined) {
    attrs["experience"] = experienceId;
    applied.push(`experience (${experienceId})`);
  }
  if (input.references) {
    // Professional experiences (TAB_REFERENCE) — free-text/date, no dictionary resolution.
    attrs["references"] = buildReferences(asArray(cur["references"]), input.references, mode);
    applied.push(`references (${(attrs["references"] as unknown[]).length})`);
  }

  if (Object.keys(attrs).length === 0) {
    throw new Error(
      "Rien à mettre à jour : fournir au moins un de tools/activityAreas/expertiseAreas/skills/experience/languages/references."
    );
  }

  // 5. PUT the shared /technical-datas/{tdId} endpoint (same for candidate & resource).
  const body = buildJsonApiBody("technicaldata", attrs, tdIdStr);
  const response = await apiRequest(`/technical-datas/${tdIdStr}`, "PUT", body);
  return { response, tdId: tdIdStr, applied };
}

/** Build the (identical-but-for-the-entity) tool description. */
function technicalDataDescription(entityLabel: string, idField: string, apiPath: string): string {
  return `Met à jour le Dossier Technique (DT) d'un(e) ${entityLabel} : compétences/outils, domaines, secteurs, expérience, langues, expériences professionnelles.

Paramètres :
- \`${idField}\` (requis) : ID du/de la ${entityLabel}.
- \`tools\` (string[]) : outils/technos, format \`"<outil>"\` ou \`"<outil>|<niveau>"\`. Outil = libellé OU id de \`setting.tool\`. Le libellé doit matcher la **value exacte** du dictionnaire (« C# » seul NE résout PAS → « .Net: C# » ou l'id « csharp »). ${LEVEL_LEGEND_FR}${LEVEL_NOTE_TECHDATA}${LEVEL_NOTE_FREETEXT_CAP} Ex: ["Cloud: AWS|2", "React"].
- \`activityAreas\` (string[]) : domaines (\`setting.activityArea\`, hiérarchique — feuilles « Profils »/« Certifications »).
- \`expertiseAreas\` (string[]) : secteurs, **restreints au jeu codifié S1–S12** (\`setting.expertiseArea\` dont la value contient [S1]…[S12]). Une valeur hors S1–S12 est rejetée.
- \`skills\` (string) : texte libre des compétences.
- \`experience\` (string) : niveau de séniorité, libellé résolu en id via \`setting.experience\` (à ne PAS confondre avec \`references\`).
- \`languages\` (string[]) : format \`"<langue>|<niveau>"\`. Langue = libellé/id de \`setting.languageSpoken\`. Niveau = CEFR via \`setting.languageLevel\` : "A1","A2","B1","B2","C1","C2" (ou la value "B1 - Indépendant-"). Ex: ["Anglais|B2"]. En merge, le niveau d'une langue déjà présente est écrasé.
- \`references\` (object[]) : **expériences professionnelles** (parcours). Chaque entrée : \`title\` + \`description\` requis ; \`company\`, \`location\`, \`startDate\`/\`endDate\` ("YYYY-MM" ou "YYYY-MM-DD"), \`skills\` optionnels. Fournir \`id\` pour **modifier** une expérience existante (id lu dans le DT), l'**omettre** pour en **créer** une. Pas de résolution dictionnaire (texte libre).
- \`mode\` : \`merge\` (défaut, union sans doublon ; dédoublonnage par outil/langue ; références fusionnées par \`id\`, existantes non citées conservées) ou \`replace\` (remplace les seuls champs fournis ; pour \`references\`, ne garde que celles passées).

Résolution libellé→id insensible casse/accents (match id exact OU value). **Tout libellé non résolu est une erreur bloquante** (aucune écriture partielle ; liste des libellés en échec). Stratégie read-modify-write : lecture du tdId via /${apiPath}/{id}/technical-data, lecture du DT courant, fusion/remplacement, PUT /technical-datas/{tdId}.

Returns : confirmation + payload mis à jour.`;
}

const DT_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export function registerCandidateTechnicalDataTools(server: McpServer): void {
  server.registerTool(
    "boond_candidates_technical_data_update",
    {
      title: "Modifier le dossier technique d'un candidat",
      description: technicalDataDescription("candidat", "candidateId", "candidates"),
      inputSchema: CandidateTechnicalDataUpdateSchema,
      annotations: DT_ANNOTATIONS,
    },
    async (params) => {
      try {
        const p = params as CandidateTechnicalDataUpdateInput;
        const { response, tdId, applied } = await updateCandidateTechnicalData(p);
        const text = [
          `✅ Dossier technique du candidat #${p.candidateId} mis à jour (tdId ${tdId}).`,
          `   Champs : ${applied.join(", ") || "(aucun)"}`,
          "",
          formatDetailResponse(response),
        ].join("\n");
        return { content: [{ type: "text" as const, text }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: "text" as const, text: message }], isError: true };
      }
    }
  );
}

export function registerResourceTechnicalDataTools(server: McpServer): void {
  server.registerTool(
    "boond_resources_technical_data_update",
    {
      title: "Modifier le dossier technique d'une ressource",
      description: technicalDataDescription("ressource", "resourceId", "resources"),
      inputSchema: ResourceTechnicalDataUpdateSchema,
      annotations: DT_ANNOTATIONS,
    },
    async (params) => {
      try {
        const p = params as ResourceTechnicalDataUpdateInput;
        const { response, tdId, applied } = await updateResourceTechnicalData(p);
        const text = [
          `✅ Dossier technique de la ressource #${p.resourceId} mis à jour (tdId ${tdId}).`,
          `   Champs : ${applied.join(", ") || "(aucun)"}`,
          "",
          formatDetailResponse(response),
        ].join("\n");
        return { content: [{ type: "text" as const, text }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: "text" as const, text: message }], isError: true };
      }
    }
  );
}
