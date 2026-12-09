import type { Migration, MigrationProvider } from "kysely/migration";
import * as m0001Initial from "./0001_initial.ts";
import * as m0002Auth from "./0002_auth.ts";
import * as m0003BackgroundJobs from "./0003_background_jobs.ts";
import * as m0004ApiKeys from "./0004_api_keys.ts";
import * as m0005MediaDomain from "./0005_media_domain.ts";
import * as m0006Leads from "./0006_leads.ts";
import * as m0007PlatformStatus from "./0007_platform_status.ts";
import * as m0008ReputationRateLimits from "./0008_reputation_rate_limits.ts";
import * as m0009SyncState from "./0009_sync_state.ts";
import * as m0010Demands from "./0010_demands.ts";
import * as m0011InvalidationReports from "./0011_invalidation_reports.ts";
import * as m0012ExplorationBudget from "./0012_exploration_budget.ts";
import * as m0013UnifiedAssociations from "./0013_unified_associations.ts";
import * as m0014DemandReview from "./0014_demand_review.ts";
import * as m0015AgentExternalIds from "./0015_agent_external_ids.ts";
import * as m0016ExplorationTokenBudget from "./0016_exploration_token_budget.ts";
import * as m0017ReviewAgentBudget from "./0017_review_agent_budget.ts";
import * as m0018LeadSegments from "./0018_lead_segments.ts";
import * as m0019ChangeRequestComments from "./0019_change_request_comments.ts";
import * as m0020BackgroundJobLookupIndexes from "./0020_background_job_lookup_indexes.ts";
import * as m0021ReviewProvenance from "./0021_review_provenance.ts";
import * as m0022AssociationListedPlatforms from "./0022_association_listed_platforms.ts";
import * as m0023TvdbMovieIds from "./0023_tvdb_movie_ids.ts";
import * as m0024AssociationAvailability from "./0024_association_availability.ts";
import * as m0025DropPiUsage from "./0025_drop_pi_usage.ts";
import * as m0026ChangeRequestClosed from "./0026_change_request_closed.ts";

export const migrations: Record<string, Migration> = {
  "0001_initial": m0001Initial,
  "0002_auth": m0002Auth,
  "0003_background_jobs": m0003BackgroundJobs,
  "0004_api_keys": m0004ApiKeys,
  "0005_media_domain": m0005MediaDomain,
  "0006_leads": m0006Leads,
  "0007_platform_status": m0007PlatformStatus,
  "0008_reputation_rate_limits": m0008ReputationRateLimits,
  "0009_sync_state": m0009SyncState,
  "0010_demands": m0010Demands,
  "0011_invalidation_reports": m0011InvalidationReports,
  "0012_exploration_budget": m0012ExplorationBudget,
  "0013_unified_associations": m0013UnifiedAssociations,
  "0014_demand_review": m0014DemandReview,
  "0015_agent_external_ids": m0015AgentExternalIds,
  "0016_exploration_token_budget": m0016ExplorationTokenBudget,
  "0017_review_agent_budget": m0017ReviewAgentBudget,
  "0018_lead_segments": m0018LeadSegments,
  "0019_change_request_comments": m0019ChangeRequestComments,
  "0020_background_job_lookup_indexes": m0020BackgroundJobLookupIndexes,
  "0021_review_provenance": m0021ReviewProvenance,
  "0022_association_listed_platforms": m0022AssociationListedPlatforms,
  "0023_tvdb_movie_ids": m0023TvdbMovieIds,
  "0024_association_availability": m0024AssociationAvailability,
  "0025_drop_pi_usage": m0025DropPiUsage,
  "0026_change_request_closed": m0026ChangeRequestClosed,
};

export const staticMigrationProvider: MigrationProvider = {
  async getMigrations() {
    return migrations;
  },
};
