import { readRepoOverrides, type RepoOverrides } from "@cavix/repoconfig";
import type { ReviewPlatform, PullRef } from "../github/client.ts";
import type { OrgReviewConfig } from "./reviewConfig.ts";

// `.cavix.yaml`, for real.
//
// The file was documented, parsed and tested, and nothing on the live path ever
// read it: a team could commit `failOn: [high]` and every review went on obeying
// the dashboard. This reads it and lays it over the dashboard's settings.
//
// FROM THE BASE BRANCH, NEVER FROM THE PULL REQUEST. The file decides what is
// reviewed and what blocks a merge, so reading the pull request's own copy would
// let any change exclude itself from review by editing two lines. A change to
// the file takes effect once somebody has reviewed and merged it.

const CONFIG_PATHS = [".cavix.yaml", ".cavix.yml", ".cavix.json"];

export const NO_OVERRIDES: RepoOverrides = {};

/** Read the repository's own settings. Never throws: no file is the normal case. */
export async function fetchRepoOverrides(
  client: ReviewPlatform,
  ref: PullRef,
  baseSha: string | undefined,
  logger?: { info(msg: string, meta?: Record<string, unknown>): void },
): Promise<RepoOverrides> {
  if (!baseSha) return NO_OVERRIDES;
  const found = await Promise.all(
    CONFIG_PATHS.map(async (path) => {
      try {
        const content = await client.fetchFile(ref, path, baseSha);
        return content === null ? null : { path, content };
      } catch {
        return null;
      }
    }),
  );
  const files = found.filter((f): f is { path: string; content: string } => f !== null);
  if (files.length === 0) return NO_OVERRIDES;
  const { overrides, source, warnings } = readRepoOverrides(files);
  logger?.info("repository settings file applied", { repo: `${ref.owner}/${ref.repo}`, source, ...(warnings.length > 0 ? { warnings } : {}) });
  return overrides;
}

/**
 * The dashboard's settings with the repository's laid over them.
 *
 * The repository wins on taste: tone, whether to review on its own, which paths
 * are in scope. It may only TIGHTEN what protects the organisation. An excluded
 * path stays excluded and a pre-merge gate the owner switched on stays on,
 * because both can exist for reasons one repository does not get to overrule.
 */
export function applyOverrides(config: OrgReviewConfig, o: RepoOverrides): OrgReviewConfig {
  if (Object.keys(o).length === 0) return config;
  return {
    ...config,
    autoReview: o.autoReview ?? config.autoReview,
    reviewDraftPRs: o.reviewDraftPRs ?? config.reviewDraftPRs,
    tone: o.tone ?? config.tone,
    failOn: o.failOn ?? config.failOn,
    pathFilters: {
      include: o.pathFilters?.include ?? config.pathFilters.include,
      exclude: [...new Set([...config.pathFilters.exclude, ...(o.pathFilters?.exclude ?? [])])],
    },
    preMergeChecks: {
      enabled: config.preMergeChecks.enabled || o.preMergeChecks?.enabled === true,
      rules: [...new Set([...(config.preMergeChecks.enabled ? config.preMergeChecks.rules : []), ...(o.preMergeChecks?.rules ?? [])])],
    },
    ...(o.disabledAgents ? { disabledAgents: o.disabledAgents } : {}),
  };
}
