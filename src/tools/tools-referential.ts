import { apiRequest } from "../services/boond-client.js";
import { getDictionary, resolveDictionaryPath, type DictionaryLanguage } from "../services/dictionary.js";
import { generateCorrelationId, logger } from "../services/logger.js";
import { asArray, norm } from "./tool-levels.js";
import type { JsonApiResponse } from "../types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Admin: add new tools to the BoondManager tools referential (`setting.tool`)
//
// The API has no dedicated "create a tool" endpoint. A tool lives in two places
// (verified against the official RAML JSON schemas + the admin UI's own calls):
//   1. PUT /application/settings   → data.setting.tool = [{ id, isEnabled, delete? }]
//      declares the tool (the referential used by candidates, resources,
//      opportunities & contacts);
//   2. PUT /application/dictionary?language=xx → data.setting.tool = [{ id, value }]
//      sets its displayed label, per language (fr/en/es).
//
// Whether these PUTs merge or replace the array is NOT documented. We therefore
// always send the FULL current list plus the additions — correct under both
// semantics, and never touches an existing entry. A backup is taken first
// (POST /application/backup-dictionary, or our own logged snapshot when that
// route answers 404/405 — see takeBackup); the write is aborted if it fails.
// ─────────────────────────────────────────────────────────────────────────────

export interface ToolToAdd {
  id: string;
  label: string;
}

const LANGUAGES: DictionaryLanguage[] = ["fr", "en", "es"];
/** Entries per snapshot log line (keeps each line well under ~16 KB). */
const SNAPSHOT_CHUNK = 80;

type SettingsToolWrite = { id: string; isEnabled?: boolean };
type DictToolWrite = { id: string; value: string };

/** Read the `setting.tool` array from a settings/dictionary response (tolerates an `attributes` wrapper). */
export function readToolArray(resp: JsonApiResponse): unknown[] {
  const direct = resolveDictionaryPath(resp, "setting.tool");
  if (Array.isArray(direct)) return direct;
  return asArray(resolveDictionaryPath(resp, "attributes.setting.tool"));
}

/** Existing settings entry → writable `{ id, isEnabled? }` (isEnabled kept only if present). */
function toSettingsWrite(el: unknown): SettingsToolWrite | null {
  if (typeof el === "string" && el) return { id: el };
  if (!el || typeof el !== "object") return null;
  const o = el as Record<string, unknown>;
  if (o["id"] === undefined || o["id"] === null || o["id"] === "") return null;
  const out: SettingsToolWrite = { id: String(o["id"]) };
  if (typeof o["isEnabled"] === "boolean") out.isEnabled = o["isEnabled"];
  return out;
}

/**
 * BoondManager auto-creates this label when a tool is declared in settings
 * without a translation (observed in production). It means "no label yet".
 */
const NOT_TRANSLATED = "__notTranslated__";
export function isPlaceholderLabel(value: string): boolean {
  return value.trim() === "" || value.trim() === NOT_TRANSLATED;
}

/** Existing dictionary entry → writable `{ id, value }` (entries without a label are dropped). */
function toDictWrite(el: unknown): DictToolWrite | null {
  if (!el || typeof el !== "object") return null;
  const o = el as Record<string, unknown>;
  if (o["id"] === undefined || o["id"] === null) return null;
  if (typeof o["value"] !== "string" || o["value"].trim() === "") return null;
  return { id: String(o["id"]), value: o["value"] };
}

export interface ToolsAddPlan {
  /** Brand-new tools: declared in settings + labelled. */
  toAdd: ToolToAdd[];
  /** Already declared but without a fr label (e.g. an interrupted previous run): label only. */
  labelOnly: ToolToAdd[];
  /** Already present with the same label: nothing to do. */
  alreadyPresent: ToolToAdd[];
  /** Blocking conflicts — no write at all when non-empty. */
  conflicts: string[];
}

/** Compare the request with the current referential (settings ids + fr labels). */
export function buildToolsAddPlan(requested: ToolToAdd[], settingsTools: unknown[], frTools: unknown[]): ToolsAddPlan {
  const declared = new Set(
    settingsTools
      .map(toSettingsWrite)
      .filter((x): x is SettingsToolWrite => !!x)
      .map((x) => x.id)
  );
  const frLabel = new Map<string, string>();
  const labelOwner = new Map<string, string>();
  for (const el of frTools) {
    const d = toDictWrite(el);
    if (!d || isPlaceholderLabel(d.value)) continue;
    frLabel.set(d.id, d.value);
    if (!labelOwner.has(norm(d.value))) labelOwner.set(norm(d.value), d.id);
  }

  const plan: ToolsAddPlan = { toAdd: [], labelOnly: [], alreadyPresent: [], conflicts: [] };
  const seenIds = new Set<string>();
  const seenLabels = new Set<string>();
  for (const t of requested) {
    if (seenIds.has(t.id)) {
      plan.conflicts.push(`id "${t.id}" demandé plusieurs fois`);
      continue;
    }
    if (seenLabels.has(norm(t.label))) {
      plan.conflicts.push(`libellé "${t.label}" demandé plusieurs fois`);
      continue;
    }
    seenIds.add(t.id);
    seenLabels.add(norm(t.label));

    const owner = labelOwner.get(norm(t.label));
    if (owner && owner !== t.id) {
      plan.conflicts.push(`libellé "${t.label}" déjà utilisé par l'outil existant "${owner}"`);
      continue;
    }
    const existing = frLabel.get(t.id);
    if (existing !== undefined && norm(existing) !== norm(t.label)) {
      plan.conflicts.push(
        `id "${t.id}" existe déjà avec le libellé "${existing}" (cet outil ajoute, il ne renomme pas)`
      );
      continue;
    }
    if (declared.has(t.id)) {
      if (existing !== undefined) plan.alreadyPresent.push(t);
      else plan.labelOnly.push(t);
    } else {
      plan.toAdd.push(t);
    }
  }
  return plan;
}

function describePlan(plan: ToolsAddPlan): string[] {
  const fmt = (list: ToolToAdd[]) => list.map((t) => `   - ${t.id} → « ${t.label} »`).join("\n");
  const lines: string[] = [];
  if (plan.toAdd.length) lines.push(`➕ À ajouter (${plan.toAdd.length}) :`, fmt(plan.toAdd));
  if (plan.labelOnly.length)
    lines.push(`🏷️ Déjà déclarés, libellé à poser (${plan.labelOnly.length}) :`, fmt(plan.labelOnly));
  if (plan.alreadyPresent.length)
    lines.push(`✔️ Déjà présents, ignorés (${plan.alreadyPresent.length}) :`, fmt(plan.alreadyPresent));
  return lines;
}

function adminHint(err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b(401|403)\b/.test(msg)) {
    return new Error(
      `${msg}\n\nCet outil est réservé aux administrateurs BoondManager (droit de modifier les paramètres globaux).`
    );
  }
  return err instanceof Error ? err : new Error(msg);
}

/**
 * Dictionary keys the PUT rejects when absent (422, code 1017 "Missing required
 * attribute"), although the RAML marks them optional — observed in production
 * for `itemInvoice.monthly` / `itemInvoice.schedule`. They are echoed back
 * unchanged from the same language's GET.
 */
const DICT_ECHO_KEYS = ["itemInvoice"];

function readSettingKey(resp: JsonApiResponse, key: string): unknown {
  const direct = resolveDictionaryPath(resp, `setting.${key}`);
  return direct !== undefined ? direct : resolveDictionaryPath(resp, `attributes.setting.${key}`);
}

/** Top-level `setting` keys named in "Missing required attribute (parameter: /data/setting/<key>/…)" errors. */
export function missingSettingKeys(msg: string): string[] {
  const keys = new Set<string>();
  for (const m of msg.matchAll(/parameter: \/data\/setting\/([A-Za-z0-9_]+)/g)) keys.add(m[1]);
  return [...keys];
}

/**
 * PUT the full tool label list for one language. Server-required sibling keys
 * are echoed unchanged from `resp` (the same language's GET); if the API still
 * reports other missing keys, one retry echoes those too. Nothing is ever
 * invented: a key absent from the GET is never sent.
 */
async function putDictionaryTools(resp: JsonApiResponse, language: DictionaryLanguage, tools: DictToolWrite[]) {
  const setting: Record<string, unknown> = { tool: tools };
  for (const key of DICT_ECHO_KEYS) {
    const v = readSettingKey(resp, key);
    if (v !== undefined) setting[key] = v;
  }
  const put = () => apiRequest("/application/dictionary", "PUT", { data: { setting } }, { language });
  try {
    await put();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/\b422\b/.test(msg)) throw err;
    const echo = missingSettingKeys(msg)
      .filter((k) => !(k in setting))
      .map((k) => [k, readSettingKey(resp, k)] as const)
      .filter(([, v]) => v !== undefined);
    if (echo.length === 0) throw err;
    for (const [k, v] of echo) setting[k] = v;
    await put();
  }
}

/**
 * Pre-write safety backup.
 *
 * Preferred: POST /application/backup-dictionary (documented in the RAML). Some
 * tenants answer 404/405 on it (observed in production: 405) — the route is
 * simply not exposed. In that case we take our own snapshot instead: the full
 * `setting.tool` list + the fr/en/es labels, written to the structured log
 * (Log Analytics) under a snapshot id, so the pre-write state is recoverable.
 * Any other failure (403, 5xx, network) aborts the write.
 */
async function takeBackup(settingsTools: unknown[], frTools: unknown[]): Promise<string> {
  try {
    await apiRequest("/application/backup-dictionary", "POST");
    return "backup-dictionary BoondManager effectuée.";
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/\b(404|405)\b/.test(msg)) {
      const e = adminHint(err);
      throw new Error(`Sauvegarde des libellés impossible — aucune écriture effectuée.\n${e.message}`, { cause: err });
    }
  }

  // Fallback: own snapshot. en/es must be readable, or we abort (no blind write).
  let enTools: unknown[];
  let esTools: unknown[];
  try {
    const [en, es] = await Promise.all(
      (["en", "es"] as const).map((language) => apiRequest("/application/dictionary", "GET", undefined, { language }))
    );
    enTools = readToolArray(en);
    esTools = readToolArray(es);
  } catch (err) {
    const e = adminHint(err);
    throw new Error(
      `backup-dictionary indisponible et instantané de secours impossible — aucune écriture effectuée.\n${e.message}`,
      { cause: err }
    );
  }
  const snapshotId = `tools-snapshot-${new Date().toISOString()}-${generateCorrelationId()}`;
  // Chunked: container log collectors split lines around 16 KB, which would
  // break one big JSON record. Reassemble by (snapshotId, list, part).
  const lists: Record<string, unknown[]> = {
    settings: settingsTools,
    "dictionary.fr": frTools,
    "dictionary.en": enTools,
    "dictionary.es": esTools,
  };
  for (const [list, items] of Object.entries(lists)) {
    const parts = Math.max(1, Math.ceil(items.length / SNAPSHOT_CHUNK));
    for (let part = 0; part < parts; part++) {
      logger.info(
        {
          snapshotId,
          list,
          part: part + 1,
          parts,
          total: items.length,
          items: items.slice(part * SNAPSHOT_CHUNK, (part + 1) * SNAPSHOT_CHUNK),
        },
        "setting.tool pre-write snapshot (backup-dictionary unavailable)"
      );
    }
  }
  return (
    `backup-dictionary indisponible sur ce tenant (404/405) → instantané complet journalisé ` +
    `(${settingsTools.length} outils, libellés fr/en/es), id \`${snapshotId}\`.`
  );
}

/**
 * Preview (confirm !== true) or apply the addition of tools to `setting.tool`.
 * Returns the human-readable report; throws on conflicts or write failures.
 */
export async function addToolsToReferential(requested: ToolToAdd[], confirm: boolean): Promise<string> {
  // 1. Read the current referential (settings ids + fr labels), fresh — no cache.
  let settingsResp: JsonApiResponse;
  let frResp: JsonApiResponse;
  try {
    [settingsResp, frResp] = await Promise.all([
      apiRequest("/application/settings", "GET"),
      apiRequest("/application/dictionary", "GET", undefined, { language: "fr" }),
    ]);
  } catch (err) {
    throw adminHint(err);
  }
  const settingsTools = readToolArray(settingsResp);
  const frTools = readToolArray(frResp);
  if (settingsTools.length === 0) {
    throw new Error(
      "Le référentiel setting.tool lu via GET /application/settings est vide ou illisible — écriture refusée par sécurité " +
        "(renvoyer une liste vide pourrait effacer le référentiel)."
    );
  }

  const plan = buildToolsAddPlan(requested, settingsTools, frTools);
  if (plan.conflicts.length > 0) {
    throw new Error(
      `Conflit(s) — aucune écriture effectuée :\n  - ${plan.conflicts.join("\n  - ")}\n\n` +
        "Vérifiez le référentiel via boond_application_dictionary (setting.tool)."
    );
  }

  const work = [...plan.toAdd, ...plan.labelOnly];
  const header = `Référentiel actuel : ${settingsTools.length} outils.`;
  if (work.length === 0) {
    return [header, ...describePlan(plan), "", "Rien à écrire : tous les outils demandés sont déjà présents."].join(
      "\n"
    );
  }

  if (!confirm) {
    return [
      `🔍 APERÇU — aucune écriture effectuée. ${header}`,
      ...describePlan(plan),
      "",
      "Méthode : sauvegarde (backup-dictionary, ou à défaut instantané complet outils + libellés fr/en/es " +
        "journalisé), puis renvoi de la liste COMPLÈTE + ajouts " +
        "(PUT /application/settings, puis PUT /application/dictionary en fr/en/es), puis relecture. " +
        "Aucun outil existant n'est modifié ni supprimé.",
      "",
      "➡️ Relancer avec `confirm: true` pour écrire.",
    ].join("\n");
  }

  // 2. Safety backup — abort if it fails.
  const backupNote = await takeBackup(settingsTools, frTools);

  // 3. Declare the new tools: FULL current list + additions (labelOnly are already declared).
  if (plan.toAdd.length > 0) {
    const fullList: SettingsToolWrite[] = [
      ...settingsTools.map(toSettingsWrite).filter((x): x is SettingsToolWrite => !!x),
      ...plan.toAdd.map((t) => ({ id: t.id, isEnabled: true })),
    ];
    try {
      await apiRequest("/application/settings", "PUT", { data: { setting: { tool: fullList } } });
    } catch (err) {
      const e = adminHint(err);
      throw new Error(`Déclaration des outils échouée — aucune écriture effectuée.\n${e.message}`, { cause: err });
    }
  }

  // 4. Labels, per language: re-read that language's full list, append missing labels, PUT the full list.
  const langReport: string[] = [];
  for (const language of LANGUAGES) {
    try {
      const resp =
        language === "fr" ? frResp : await apiRequest("/application/dictionary", "GET", undefined, { language });
      const current = readToolArray(resp)
        .map(toDictWrite)
        .filter((x): x is DictToolWrite => !!x);
      const have = new Set(current.filter((d) => !isPlaceholderLabel(d.value)).map((d) => d.id));
      const additions = new Map(work.filter((t) => !have.has(t.id)).map((t) => [t.id, t.label]));
      if (additions.size === 0) {
        langReport.push(`${language} : déjà à jour`);
        continue;
      }
      // Replace a placeholder in place for our ids; keep every other entry (placeholders included) as-is.
      const next = current.map((d) =>
        additions.has(d.id) && isPlaceholderLabel(d.value) ? { id: d.id, value: additions.get(d.id)! } : d
      );
      const present = new Set(next.map((d) => d.id));
      for (const [id, value] of additions) if (!present.has(id)) next.push({ id, value });
      await putDictionaryTools(resp, language, next);
      langReport.push(`${language} : ${additions.size} libellé(s) écrit(s)`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (language === "fr") {
        throw new Error(
          `Outils déclarés, mais l'écriture des libellés fr a échoué :\n${msg}\n\n` +
            "Relancer l'outil (idempotent : il ne posera que les libellés manquants) ou corriger dans " +
            "Administration → Paramètres globaux → Évaluations RH et commerciales → Outils.",
          { cause: err }
        );
      }
      langReport.push(`${language} : ⚠️ non écrit (${msg.split("\n")[0]})`);
    }
  }

  // 5. Refresh the MCP dictionary cache and verify the new tools resolve with their label.
  const { payload } = await getDictionary({ force: true });
  const resolved = new Map(
    readToolArray(payload)
      .map(toDictWrite)
      .filter((x): x is DictToolWrite => !!x)
      .map((d) => [d.id, d.value])
  );
  const verify = work.map((t) =>
    resolved.get(t.id) === t.label ? `   ✅ ${t.id} → « ${t.label} »` : `   ⚠️ ${t.id} non relu dans le dictionnaire`
  );

  return [
    `✅ Référentiel des outils mis à jour.`,
    `Sauvegarde avant écriture : ${backupNote}`,
    ...describePlan(plan),
    "",
    `Libellés : ${langReport.join(" · ")}`,
    "Vérification (cache du dictionnaire rafraîchi — utilisables immédiatement) :",
    ...verify,
  ].join("\n");
}
