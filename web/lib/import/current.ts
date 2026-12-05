import type { McpServerView, PluginsResponse, PluginView, RulesResponse, RuleView, SkillsResponse, SkillView } from "@clots/ui-api-schemas";
import { api } from "../api-client";
import type { Overview } from "../integrations";

/** What is imported and connected already: Settings lists it, and the import dialog marks it. */
export async function fetchImported(): Promise<{ plugins: PluginView[]; skills: SkillView[]; rules: RuleView[]; tools: Overview["tools"]; mcpServers: McpServerView[] }> {
  const [plugins, skills, rules, overview] = await Promise.all([api<PluginsResponse>("/plugins"), api<SkillsResponse>("/skills"), api<RulesResponse>("/rules"), api<Overview>("/integrations").catch(() => undefined)]);
  return { plugins: plugins.plugins, skills: skills.skills, rules: rules.rules, tools: overview?.tools ?? [], mcpServers: overview?.mcpServers ?? [] };
}
