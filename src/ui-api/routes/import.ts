import { IMPORT_LIMITS, importBodySchema, importFilesBodySchema, serviceMatchBodySchema, serviceMcpBodySchema, type ImportStatus, type PluginsResponse, type RulesResponse, type ServiceMatchResponse, type ToolkitSummaryView } from "@clots/ui-api-schemas";
import { ImportError, type ImportService } from "../../import/service.js";
import { addMcpServer, matchServices, type ServiceDeps } from "../../import/services.js";
import { ApiError, ApiResult, parseBody, type ApiRequest, type UiApi } from "../server.js";

export interface ImportRouteDeps {
  service: ImportService;
  /** The containers a plugin could not be copied into. */
  syncErrors(plugin: string): { clot: string; reason: string }[];
  /** Applies a held update; false when there is none. */
  applyHeld(plugin: string): Promise<boolean>;
  /** Setting up a plugin's services. */
  services?: ServiceDeps & { catalogue?: () => Promise<Pick<ToolkitSummaryView, "slug" | "name">[]> };
}

/** Runs a handler, answering an ImportError with its status and message. */
async function answer<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ImportError) throw new ApiError(error.status, error.message);
    throw error;
  }
}

/** `POST /import` is smaller than its transport allows: 20 MB. */
function checkSize(req: ApiRequest): void {
  if (Number(req.headers["content-length"] ?? 0) > IMPORT_LIMITS.importBytes) throw new ApiError(413, "That is too large to send.");
}

/** Importing a Claude Code setup, and the plugins and rules it brought, in Settings. */
export function registerImportRoutes(api: UiApi, d: ImportRouteDeps): void {
  const limit = { maxBytes: IMPORT_LIMITS.bodyBytes };

  api.route(
    "POST",
    "/import/files",
    (req) =>
      answer(() => {
        d.service.addFiles(parseBody(importFilesBodySchema, req.body));
        return { ok: true };
      }),
    limit,
  );

  api.route(
    "POST",
    "/import",
    (req) =>
      answer(() => {
        checkSize(req);
        d.service.start(parseBody(importBodySchema, req.body));
        return new ApiResult(201, { ok: true });
      }),
    limit,
  );

  api.route("GET", "/import/:id", (req): ImportStatus => {
    const status = d.service.status(req.params.id!);
    if (status === undefined) throw new ApiError(404, "That import is no longer known.");
    return status;
  });

  const services = () => {
    if (d.services === undefined) throw new ApiError(503, "Services cannot be set up here.");
    return d.services;
  };

  api.route("POST", "/import/services/match", async (req): Promise<ServiceMatchResponse> => {
    const { servers } = parseBody(serviceMatchBodySchema, req.body);
    const { catalogue, config } = services();
    const configured = Object.keys((config.json().mcpServers ?? {}) as object);
    // Without a Composio key there is no catalogue to search: every server is then set up as an MCP server.
    if (catalogue === undefined) return { composio: false, matches: {}, configured };
    let toolkits: Pick<ToolkitSummaryView, "slug" | "name">[];
    try {
      toolkits = await catalogue();
    } catch (error) {
      console.warn(`[import] reading Composio's toolkits failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new ApiError(502, "Composio's list of services could not be read. Try again in a moment.");
    }
    return { composio: true, matches: matchServices(servers, toolkits), configured };
  });

  api.route("POST", "/import/services/mcp", (req) => addMcpServer(services(), parseBody(serviceMcpBodySchema, req.body)));

  api.route("GET", "/plugins", (): PluginsResponse => ({ plugins: d.service.plugins(d.syncErrors) }));

  api.route("DELETE", "/plugins/:name", (req) =>
    answer(() => {
      d.service.removePlugin(req.params.name!);
      return { ok: true };
    }),
  );

  api.route("POST", "/plugins/:name/update", (req) =>
    answer(async () => {
      if (!d.service.plugins(() => []).some((p) => p.name === req.params.name)) throw new ApiError(404, "That plugin could not be found.");
      if (!(await d.applyHeld(req.params.name!))) throw new ApiError(409, "There is no update waiting for it.");
      return { ok: true };
    }),
  );

  api.route("GET", "/rules", (): RulesResponse => ({ rules: d.service.rules() }));

  api.route("DELETE", "/rules", (req) =>
    answer(() => {
      d.service.removeRule(req.query.get("path") ?? "");
      return { ok: true };
    }),
  );
}
