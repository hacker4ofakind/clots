import { z } from "zod";

/** What GitHub's search offers for a repository field, `GET /github/suggest`: owners to pick first, then that owner's repositories. */
export const ownerSuggestionSchema = z.object({ login: z.string(), type: z.enum(["User", "Organization"]) });
export const repoSuggestionSchema = z.object({ name: z.string(), fullName: z.string(), stars: z.number(), private: z.boolean(), description: z.string().nullable() });

export const githubSuggestionsSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("owners"), items: z.array(ownerSuggestionSchema), /** Why there is nothing to offer, when it is not that nothing matched. */ note: z.string().optional() }),
  z.object({ kind: z.literal("repos"), items: z.array(repoSuggestionSchema), note: z.string().optional() }),
]);
export type GithubSuggestions = z.infer<typeof githubSuggestionsSchema>;
export type OwnerSuggestion = z.infer<typeof ownerSuggestionSchema>;
export type RepoSuggestion = z.infer<typeof repoSuggestionSchema>;
