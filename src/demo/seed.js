// Phase 8 - judge/demo practice data (P8-2).
//
// Creates clearly-labelled practice data so a judge can exercise the loop on a
// pre-populated site, and removes it on demand. All writes are asUser() and
// route-tagged. The seeded record ids are stored in KVS so purge only touches
// what this app created.

import kvs from '@forge/kvs';
import { asUser, route } from '@forge/api';

const SEED_KEY = 'lf:demo:seeded';
const SEED_LABEL = 'landfall-demo-seed';

async function readJson(key) {
  const value = await kvs.get(key);
  if (!value) return null;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function writeJson(key, value) {
  await kvs.set(key, JSON.stringify(value));
}

function projectKeyFromIssueKey(issueKey) {
  if (typeof issueKey !== 'string') return null;
  const match = issueKey.match(/^([A-Z][A-Z0-9_]+)-\d+$/);
  return match ? match[1] : null;
}

async function jiraBody(response) {
  if (typeof response.text !== 'function') return null;
  const raw = await response.text();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    return { raw };
  }
}

export async function seedDemoData({ issueKey } = {}) {
  const projectKey = projectKeyFromIssueKey(issueKey);
  if (!projectKey) {
    throw new Error('Cannot seed demo data: project key unavailable from issue context');
  }

  const existing = (await readJson(SEED_KEY)) || { issues: [] };
  if (existing.issues.length > 0) {
    return { ok: true, seeded: false, reason: 'Demo data already exists', ...existing };
  }

  const summary = `[Landfall Demo] Seed issue (${new Date().toISOString().slice(0, 10)})`;
  const response = await asUser().requestJira(route`/rest/api/3/issue`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      fields: {
        project: { key: projectKey },
        summary,
        issuetype: { name: 'Task' },
        labels: [SEED_LABEL],
        description: {
          type: 'doc',
          version: 1,
          content: [
            {
              type: 'paragraph',
              content: [
                {
                  type: 'text',
                  text: 'Landfall demo seed issue. Safe to remove with the Purge demo data button.',
                },
              ],
            },
          ],
        },
      },
    }),
  });

  const body = await jiraBody(response);
  if (!response.ok) {
    return { ok: false, seeded: false, status: response.status, body };
  }

  const record = {
    issues: [{ id: body?.id || null, key: body?.key || null, summary }],
    label: SEED_LABEL,
    seededAt: new Date().toISOString(),
  };
  await writeJson(SEED_KEY, record);
  return { ok: true, seeded: true, ...record };
}

export async function purgeDemoData() {
  const existing = (await readJson(SEED_KEY)) || { issues: [] };
  if (!existing.issues.length) {
    return { ok: true, purged: false, reason: 'No seeded demo data found' };
  }

  const results = [];
  const remaining = [];
  for (const issue of existing.issues) {
    const idOrKey = issue.key || issue.id;
    if (!idOrKey) continue;
    const response = await asUser().requestJira(
      route`/rest/api/3/issue/${idOrKey}`,
      { method: 'DELETE' }
    );
    const body = await jiraBody(response);
    const ok = response.ok || response.status === 404;
    results.push({ key: issue.key || null, id: issue.id || null, status: response.status, ok });
    if (!ok) remaining.push(issue);
  }

  const next = { ...existing, issues: remaining };
  if (remaining.length === 0) {
    await kvs.delete(SEED_KEY);
  } else {
    await writeJson(SEED_KEY, next);
  }

  return {
    ok: remaining.length === 0,
    purged: remaining.length === 0,
    removed: results.filter((r) => r.ok).length,
    remaining: remaining.length,
    results,
  };
}
