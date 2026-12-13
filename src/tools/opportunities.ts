import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  OpportunityCreateSchema,
  OpportunityUpdateSchema,
  OpportunitySearchSchema,
  OpportunityPositioningsSchema,
  IdSchema,
  IdTabSchema,
  type IdTabInput,
} from "../schemas/index.js";
import {
  registerSearchTool,
  registerCreateTool,
  registerDeleteTool,
  buildJsonApiBody,
  buildTabHandler,
} from "./crud-factory.js";
import {
  apiRequest,
  formatDetailResponse,
  fetchEntityWithInformation,
  fetchTabResponse,
  formatTabAuto,
} from "../services/boond-client.js";
import { getDictionary, resolveDictionaryPath } from "../services/dictionary.js";
import {
  buildResolver,
  buildToolLabelMap,
  renderToolList,
  parseToolEntries,
  splitLevel,
  existingId,
  asArray,
  type DictEntry,
  type Resolver,
} from "./tool-levels.js";
import { resolveOrgRelationships, orgAssignmentError } from "./org-assignment.js";
import { buildOpportunityPositioningsHandler } from "./positionings.js";
import type { JsonApiResponse, JsonApiResource } from "../types.js";

const OPTS = {
  entityName: "opportunité",
  entityNamePlural: "opportunités",
  apiPath: "/opportunities",
  prefix: "boond_opportunities",
};

const TAB_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

interface TabDefinition {
  name: string;
  tab: string;
  title: string;
  description: string;
}

const OPPORTUNITY_TABS: TabDefinition[] = [
  {
    name: "information",
    tab: "information",
    title: "Informations générales d'une opportunité",
    description: `Récupère les informations générales d'une opportunité (client, dates, montant, probabilité, état...).

Args:
  - id (string): ID de l'opportunité

Returns: Données générales de l'opportunité.`,
  },
  {
    name: "actions",
    tab: "actions",
    title: "Actions liées à une opportunité",
    description: `Récupère les actions (appels, emails, RDV, notes) associées à une opportunité.

Args:
  - id (string): ID de l'opportunité

Returns: Liste des actions liées à l'opportunité.`,
  },
  {
    name: "positionings",
    tab: "positionings",
    title: "Positionnements d'une opportunité",
    description: `Récupère les positionnements (candidats/ressources proposés) sur une opportunité, avec filtrage serveur optionnel.

Args:
  - id (string): ID de l'opportunité
  - updatedFrom / updatedTo (YYYY-MM-DD, optionnels): ne garder que les positionnements dont la date de MàJ tombe dans la fenêtre (bornes incluses, Europe/Paris).
  - excludeStates (string[], optionnel): libellés d'état à exclure (préfixe numérique et casse ignorés, ex: ["Candidature annonce", "No Go Interne"]).
  - sort ("updateDate" | "creationDate", optionnel) + order ("asc" | "desc"): tri des lignes.

Sans ces paramètres, renvoie la liste complète (comportement inchangé). Avec filtre, l'en-tête précise « X retenu(s) — Y lu(s), Z filtré(s) [date, états exclus] ».

Returns: Liste (filtrée) des positionnements de l'opportunité.`,
  },
  {
    name: "projects",
    tab: "projects",
    title: "Projets liés à une opportunité",
    description: `Récupère les projets issus de cette opportunité.

Args:
  - id (string): ID de l'opportunité

Returns: Liste des projets liés à l'opportunité.`,
  },
  {
    name: "simulation",
    tab: "simulation",
    title: "Simulation financière d'une opportunité",
    description: `Récupère la simulation financière d'une opportunité (marge, CA prévisionnel, coûts...).

Args:
  - id (string): ID de l'opportunité

Returns: Données de simulation financière de l'opportunité.`,
  },
];

const OPPORTUNITY_SEARCH_DESCRIPTION = `Recherche des opportunités commerciales dans BoondManager avec filtres serveur.

⚠️ Utilisez les filtres structurés plutôt que la pagination intégrale. Les noms de paramètres sont ceux exacts de l'API.

Cas d'usage courants :
• **Mes opportunités** sans connaître son propre ID : \`perimeterDynamic: ["data"]\`. Pour "opportunités de X" : \`perimeterManagers: [<X_id>]\` (combiner avec \`perimeterManagersType: "main"|"hr"\`).
• **États / types** : \`opportunityStates: [<id>]\` (dictionnaire \`setting.state.opportunity\`), \`opportunityTypes: [<id>]\` (\`setting.typeOf.project\`). IDs entiers issus du dictionnaire.
• **Lié à une société/contact/candidat** : utiliser \`keywords\` avec préfixes — \`"CSOC<id>"\` (société), \`"CCON<id>"\` (contact), \`"CAND<id>"\` (candidat), \`"COMP<id>"\` (ressource), \`"PROD<id>"\` (produit), \`"AO<id>"\` (opportunité).
• **Périmètre orga** : \`perimeterAgencies\`, \`perimeterPoles\`, \`perimeterBusinessUnits\`. \`narrowPerimeter: true\` pour ET.
• **Métier** : \`activityAreas\`, \`expertiseAreas\`, \`tools\`, \`places\` (zones), \`durations\`, \`origins\`.
• **Positionnements** : \`positioningStates: [<id>]\` ou \`["none"]\` pour les opportunités sans positionnement.
• **Période** : \`period: "created"|"started"|"closingDate"|"updated"|"updatedPositioning"|"withActions"|...\` + \`startDate\`/\`endDate\`. Ex: clôtures 2026 → \`period: "closingDate", startDate: "2026-01-01", endDate: "2026-12-31"\`.

Pagination : \`page\`, \`pageSize\` (max 500). Tri : \`sort: "creationDate"|"title"|"company.name"|"startDate"|"endDate"|"state"|"closingDate"|"answerDate"|"updateDate"|...\` + \`order\`.

Returns : liste paginée des opportunités. Utiliser \`boond_opportunities_get\` ou les outils d'onglets pour le détail.`;

const OPPORTUNITY_GET_DESCRIPTION = `Récupère les informations détaillées d'une opportunité (besoin) par son ID.

Sans \`tab\`, la sortie agrège automatiquement l'endpoint principal ET l'onglet \`information\` (parallèle, fusion des \`attributes\` et union de \`included[]\`), et ajoute en clair la liste des **outils attendus** avec leur libellé (résolu via \`setting.tool\`) — BoondManager ne stocke pas de niveau sur les outils d'un besoin. Si \`tab\` est fourni (ex: 'positionings', 'actions'), seul cet onglet est renvoyé.

Args:
  - id (string): Identifiant unique de l'opportunité
  - tab (string, optional): Onglet spécifique à récupérer (sinon merge avec /information)

Returns: Données JSON complètes de l'opportunité (+ outils libellés).`;

const OPPORTUNITY_UPDATE_DESCRIPTION = `Met à jour une opportunité (besoin). Seuls les champs fournis sont modifiés : \`title\`, \`state\`, \`startDate\`, \`endDate\`, \`description\`, \`mainManager\`/\`agency\`/\`pole\` (ID ou libellé) et les **outils attendus** (\`tools\`).

Outils (\`tools\`, liste de libellés ou d'ids \`setting.tool\`) : résolution libellé→id insensible casse/accents ; tout libellé non résolu est une **erreur bloquante** (aucune écriture). **BoondManager ne stocke pas de niveau sur les outils d'un besoin** (liste d'ids seule) : la syntaxe \`"<outil>|<niveau>"\` est tolérée, le niveau est contrôlé (0–5) mais non enregistré, et le retour le signale. \`toolsMode\` : \`merge\` (défaut, union avec l'existant) ou \`replace\` (remplace toute la liste). Read-modify-write via \`/opportunities/{id}/information\`, puis relecture : si BoondManager n'a pas enregistré exactement la liste envoyée, l'outil renvoie une erreur.

Returns: Confirmation + données mises à jour (outils libellés).`;

const UPDATE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/** Load the setting.tool dictionary once: a label→id resolver + an id→label map. */
async function loadToolDictionary(): Promise<{ resolver: Resolver; labelMap: Map<string, string> }> {
  const dict = await getDictionary();
  const entries = asArray(resolveDictionaryPath(dict.payload, "setting.tool")) as DictEntry[];
  return { resolver: buildResolver(entries), labelMap: buildToolLabelMap(entries) };
}

/** Pull the `tools` array from a GET/PUT /information response. */
function toolsOf(response: JsonApiResponse): unknown[] {
  const entity = (Array.isArray(response.data) ? response.data[0] : response.data) as JsonApiResource | undefined;
  return asArray((entity?.attributes as Record<string, unknown> | undefined)?.["tools"]);
}

/** Tool ids of a besoin (bare strings; tolerates `{ tool }` / `{ id }` objects). */
function toolIdsOf(response: JsonApiResponse): string[] {
  return toolsOf(response)
    .map((el) => existingId(el, "tool"))
    .filter((id) => id && id !== "undefined" && id !== "null");
}

function toolRejectionError(rejected: string[]): Error {
  return new Error(
    "Entrée(s) outil non résolue(s) ou invalide(s) — aucune écriture effectuée. Vérifiez l'orthographe " +
      "(ou l'id) via `boond_application_dictionary` (setting.tool) : le libellé doit être exact " +
      "(« Snowflake » seul ne résout pas, « Data : Snowflake » ou l'id « datasnowflake » oui). Un outil absent " +
      "du référentiel s'ajoute via `boond_application_tools_add` (administrateurs).\n  - " +
      rejected.join("\n  - ")
  );
}

/** Custom besoin update: base attrs + org relationships + tools read-modify-write, with a labeled return. */
function registerOpportunityUpdateTool(server: McpServer): void {
  server.registerTool(
    "boond_opportunities_update",
    {
      title: "Modifier une opportunité (besoin)",
      description: OPPORTUNITY_UPDATE_DESCRIPTION,
      inputSchema: OpportunityUpdateSchema,
      annotations: UPDATE_ANNOTATIONS,
    },
    async (params) => {
      try {
        const { id, mainManager, agency, pole, tools, toolsMode, ...attrs } = params as Record<string, unknown>;
        const oppId = id as string;

        const { relationships, rejected } = await resolveOrgRelationships({
          mainManager: mainManager as string | undefined,
          agency: agency as string | undefined,
          pole: pole as string | undefined,
        });
        if (rejected.length > 0) throw orgAssignmentError(rejected);

        // tools: a besoin stores a flat list of tool ids (no level — RAML
        // opportunities/informationBodyPut). Resolve labels, then merge/replace
        // against the current list (read-modify-write).
        let labelMap: Map<string, string> | undefined;
        let expectedIds: string[] | undefined;
        const ignoredLevels: string[] = [];
        if (tools !== undefined) {
          const dict = await loadToolDictionary();
          labelMap = dict.labelMap;
          const toolRejected: string[] = [];
          const toolEntries = parseToolEntries(tools as string[], dict.resolver, toolRejected);
          if (toolRejected.length > 0) throw toolRejectionError(toolRejected);
          for (const raw of tools as string[]) {
            const { level } = splitLevel(raw);
            if (level !== undefined && level !== "") ignoredLevels.push(raw);
          }
          const mode = (toolsMode as "merge" | "replace" | undefined) ?? "merge";
          const fresh = toolEntries.map((e) => e.tool);
          const base =
            mode === "merge" ? toolIdsOf(await apiRequest(`/opportunities/${oppId}/information`, "GET")) : [];
          expectedIds = [...new Set([...base, ...fresh])];
          attrs.tools = expectedIds;
        }

        const body = buildJsonApiBody("opportunity", attrs, oppId, relationships);
        const path = `/opportunities/${oppId}/information`;
        let response: JsonApiResponse;
        try {
          response = await apiRequest(path, "PUT", body);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/\b40[45]\b/.test(msg)) response = await apiRequest(path, "POST", body);
          else throw err;
        }

        const lines = [`✅ opportunité (besoin) #${oppId} mise à jour.`];
        if (expectedIds && labelMap) {
          // Re-read: BoondManager silently ignores a malformed tools payload, so
          // only the read-back proves the write.
          const after = await apiRequest(`/opportunities/${oppId}/information`, "GET");
          const writtenIds = toolIdsOf(after);
          const same = writtenIds.length === expectedIds.length && expectedIds.every((t) => writtenIds.includes(t));
          if (!same) {
            throw new Error(
              `BoondManager n'a pas enregistré les outils attendus du besoin #${oppId} ` +
                `(les autres champs fournis ont été envoyés).\n  Envoyés : ${expectedIds.join(", ") || "(aucun)"}` +
                `\n  Relus : ${writtenIds.join(", ") || "(aucun)"}`
            );
          }
          const rendered = renderToolList(writtenIds, labelMap);
          lines.push(`   Outils du besoin (${writtenIds.length}) :`, rendered || "   (aucun)");
          if (ignoredLevels.length > 0) {
            lines.push(
              `   ⚠️ Niveaux non enregistrés : BoondManager ne stocke pas de niveau sur les outils d'un besoin ` +
                `(${ignoredLevels.join(", ")}).`
            );
          }
        }
        lines.push("", formatDetailResponse(response));
        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { isError: true, content: [{ type: "text" as const, text: message }] };
      }
    }
  );
}

/** Custom besoin get: merged by default (+ labeled tools block), single-tab passthrough otherwise. */
function registerOpportunityGetTool(server: McpServer): void {
  server.registerTool(
    "boond_opportunities_get",
    {
      title: "Détails d'une opportunité (besoin)",
      description: OPPORTUNITY_GET_DESCRIPTION,
      inputSchema: IdTabSchema,
      annotations: TAB_TOOL_ANNOTATIONS,
    },
    async (params: IdTabInput) => {
      if (params.tab) {
        const response = await fetchTabResponse(`/opportunities/${params.id}/${params.tab}`);
        return { content: [{ type: "text" as const, text: formatTabAuto(response, OPTS.entityName) }] };
      }
      const response = await fetchEntityWithInformation(`/opportunities/${params.id}`);
      let text = formatDetailResponse(response);
      const tools = toolsOf(response);
      if (tools.length > 0) {
        const { labelMap } = await loadToolDictionary();
        text += `\n\nOutils attendus (${tools.length}) :\n${renderToolList(tools, labelMap)}`;
      }
      return { content: [{ type: "text" as const, text }] };
    }
  );
}

export function registerOpportunityTools(server: McpServer): void {
  registerSearchTool(server, OPTS, {
    schema: OpportunitySearchSchema,
    description: OPPORTUNITY_SEARCH_DESCRIPTION,
  });
  registerOpportunityGetTool(server);

  registerCreateTool(server, OPTS, OpportunityCreateSchema, (params) => {
    const { companyId, contactId, ...attrs } = params;
    // BoondManager rejects a half-filled link (error 1029): company and
    // contact must be provided together, or neither. Fail fast with a clear
    // message instead of surfacing the raw 422.
    if (Boolean(companyId) !== Boolean(contactId)) {
      throw new Error(
        "BoondManager exige que `companyId` et `contactId` soient fournis ensemble (ou aucun des deux). " +
          `Reçu : ${companyId ? "companyId seul" : "contactId seul"}. Ajoutez le second identifiant, ou retirez celui fourni.`
      );
    }
    const body = buildJsonApiBody("opportunity", attrs);
    const relationships: Record<string, unknown> = {};
    if (companyId) relationships.company = { data: { id: companyId, type: "company" } };
    if (contactId) relationships.contact = { data: { id: contactId, type: "contact" } };
    if (Object.keys(relationships).length > 0) {
      (body as Record<string, Record<string, unknown>>).data.relationships = relationships;
    }
    return body;
  });

  registerOpportunityUpdateTool(server);

  registerDeleteTool(server, OPTS);

  // Register one tool per opportunity tab (paginated + auto list/detail formatter — cf. 1.10.3).
  for (const tab of OPPORTUNITY_TABS) {
    // The positionings tab accepts server-side date/state filters (cf. 1.26.0),
    // so it uses a dedicated schema + handler instead of the generic tab handler.
    if (tab.name === "positionings") {
      server.registerTool(
        `boond_opportunities_positionings`,
        {
          title: tab.title,
          description: tab.description,
          inputSchema: OpportunityPositioningsSchema,
          annotations: TAB_TOOL_ANNOTATIONS,
        },
        buildOpportunityPositioningsHandler()
      );
      continue;
    }
    server.registerTool(
      `boond_opportunities_${tab.name}`,
      {
        title: tab.title,
        description: tab.description,
        inputSchema: IdSchema,
        annotations: TAB_TOOL_ANNOTATIONS,
      },
      buildTabHandler(OPTS.apiPath, OPTS.entityName, tab.tab)
    );
  }
}
