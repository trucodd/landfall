import { asUser } from '@forge/api';

const FIRST = 25;
const MAX_PAGES = 4;
const PACE_MS = 300;

// The graph sometimes fails a read while its permission service is briefly
// unavailable; its own message asks callers to retry. Retry transient errors
// (and rate limits) inside the same invocation with bounded backoff so the
// bundle still assembles. Total delay is 6s, well under the 55s function cap.
const RETRY_DELAYS_MS = [500, 1500, 4000];
const TRANSIENT_ERROR = /temporarily unavailable|retry after|try again|rate.?limit/i;

const QUERY = `
query lfl_DependencyClosureQuery(
  $queryKey: String!
  $queryParams: CypherRequestParams
  $after: String
) {
  customQuery(queryKey: $queryKey, queryParams: $queryParams, first: ${FIRST}, after: $after) {
    edges {
      node {
        columns {
          key
          value {
            __typename
            ... on CypherQueryResultNode {
              id
              data { __typename }
            }
            ... on CypherQueryResultListNode {
              nodes {
                id
                data { __typename }
              }
            }
          }
        }
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readNode(value) {
  if (!value) return null;
  if (value.__typename === 'CypherQueryResultNode') {
    return { id: value.id, type: value.data?.__typename || null };
  }
  if (value.__typename === 'CypherQueryResultListNode') {
    return (value.nodes || []).filter(Boolean).map((node) => ({
      id: node.id,
      type: node.data?.__typename || null,
    }));
  }
  return null;
}

function collectPage(connection, bundle) {
  const edges = connection?.edges || [];
  edges.forEach((edge) => {
    (edge?.node?.columns || []).forEach((column) => {
      const value = readNode(column.value);
      if (value === null) return;
      const values = Array.isArray(value) ? value : [value];
      if (values.length === 0) return;

      const sectionKey = column.key === 'wi' ? 'workItem' : column.key;
      if (!bundle.sections[sectionKey]) bundle.sections[sectionKey] = [];
      values.forEach((entry) => {
        if (!bundle.sections[sectionKey].some((seen) => seen.id === entry.id)) {
          bundle.sections[sectionKey].push(entry);
          if (entry.id) bundle.sources.push(entry.id);
        }
      });
    });
  });
  return edges.length;
}

export async function fetchContextBundle(accountId, queryKey = process.env.TWG_QUERY_KEY) {
  if (!accountId) throw new Error('accountId is required (read it from context)');
  if (!queryKey) {
    throw new Error('TWG_QUERY_KEY is not configured: register the persisted query and set it');
  }

  const queryParams = { userId: `ari:cloud:identity::user/${accountId}` };
  const bundle = { sections: {}, sources: [], pages: 0, empty: true, unverified: false };
  let cursor;

  for (let page = 0; page < MAX_PAGES; page++) {
    const variables = cursor
      ? { queryKey, queryParams, after: cursor }
      : { queryKey, queryParams };

    let response;
    for (let attempt = 0; ; attempt++) {
      const rawResponse = await asUser().requestTeamworkGraph(QUERY, variables);
      response = typeof rawResponse?.json === 'function'
        ? await rawResponse.json()
        : rawResponse;

      if (!response?.errors?.length) break;

      const detail = response.errors.map((error) => error.message || error.extensions?.code).join('; ');
      const rateLimited = /RATE_LIMIT/i.test(detail);
      const propagating = /QUERY_NOT_FOUND/i.test(detail);
      const transient = rateLimited || TRANSIENT_ERROR.test(detail);

      if (!transient || attempt >= RETRY_DELAYS_MS.length) {
        console.error('TWG GraphQL errors:', detail);
        throw Object.assign(new Error(`TWG errors: ${detail}`), {
          twgCode: detail,
          rateLimited,
          propagating,
        });
      }
      console.warn(`TWG transient error; retry ${attempt + 1}:`, detail);
      await sleep(RETRY_DELAYS_MS[attempt]);
    }

    const connection = response?.data?.customQuery;
    if (!connection) break;

    const rows = collectPage(connection, bundle);
    bundle.pages += 1;
    bundle.empty = bundle.empty && rows === 0;

    if (!connection.pageInfo?.hasNextPage) break;
    cursor = connection.pageInfo.endCursor;
    if (!cursor) break;
    await sleep(PACE_MS);
  }

  return bundle;
}
