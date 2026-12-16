// Persisted Cypher - registered once via the TWG Query Builder or the
// registration REST endpoint. This text is NEVER sent at runtime; the app only
// sends the returned queryKey plus parameters [S30][S35].
//
// Declared parameter: userId (ARI, required). The runtime call passes
// ari:cloud:identity::user/{accountId}, where accountId is read from the Forge
// invocation context - never from a user-supplied input [S31].
//
// REGISTRATION NOTE: relationship names below are the design names from the
// blueprint and its corpus. The Query Builder validates them against the live
// schema at registration time. If a name is rejected, correct it there, save
// again, and record the final spelling in README. Allow ~1 minute for the new
// query to propagate before the first execution (QUERY_NOT_FOUND is expected
// during that window) [S30][S35].
//
// Registration REST shape (setup-time only):
//   POST https://<site>.atlassian.net/gateway/api/twg/cypher-queries
//   {
//     "appId": "ari:cloud:ecosystem::app/<id-from-manifest.yml>",
//     "name": "landfall-dependency-closure",
//     "cypher": "<this file>",
//     "paramsSchema": [{ "name": "userId", "type": "ARI", "required": true }]
//   }
// Store the returned queryKey as the TWG_QUERY_KEY environment variable:
//   forge variables set -e development TWG_QUERY_KEY <queryKey>

MATCH (user:AtlassianUser {ari: $userId})
      -[:atlassian_user_assigned_jira_work_item]->(wi:JiraWorkItem)
OPTIONAL MATCH (wi)-[:jira_work_item_is_blocked_by]->(blocker:JiraWorkItem)
OPTIONAL MATCH (wi)-[:jira_work_item_remote_link]->(spec:ConfluencePage)
OPTIONAL MATCH (wi)-[:jira_work_item_contributes_to]->(goal:AtlassianGoal)
OPTIONAL MATCH (wi)-[:jira_work_item_links_external_pull_request]->
               (pr:ExternalPullRequest)
RETURN user, wi,
       collect(DISTINCT blocker) AS blockers,
       collect(DISTINCT spec)    AS specs,
       collect(DISTINCT goal)    AS goals,
       collect(DISTINCT pr)      AS pullRequests
LIMIT 25
