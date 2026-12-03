import { createHash, timingSafeEqual } from 'node:crypto';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod/v4';

const maxRequestBodySize = 32 * 1024;
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

function deployment(item) {
  if (!item) return null;
  const { runId, version, versionKind, commit, status, startedAt, finishedAt, url } = item;
  return { runId, version, versionKind, commit, status, startedAt, finishedAt, url };
}

function qa({ state, latest }) {
  if (!latest) return { state, latest: null };
  const { id, status, result, abandonment, queuedAt, startedAt, finishedAt, resultsUrl, summary } = latest;
  let counts = null;
  if (summary) {
    const { availability, total, passed, failed, skipped, other, executed, passPercentage } = summary;
    counts = { availability, total, passed, failed, skipped, other, executed, passPercentage };
  }
  return {
    state,
    latest: { id, status, result, abandonment, queuedAt, startedAt, finishedAt, resultsUrl, revisionVerified: false, summary: counts },
  };
}

function infrastructureStatus(infrastructure, name) {
  if (!infrastructure) return null;
  const isDev = name === 'DEV';
  const record = isDev ? infrastructure.latestDev : infrastructure.latestSuccessful?.[name];
  const availability = isDev ? infrastructure.devLatestAvailability ?? infrastructure.devAvailability : infrastructure.availability;
  const limited = isDev ? infrastructure.devLatestLimited ?? infrastructure.limited : infrastructure.limited;
  if (!record) return { availability, limited, lastSuccess: null };
  const { tag, commit, at, runId, runUrl } = record;
  return { availability, limited, lastSuccess: { tag, commit, at, runId, url: runUrl } };
}

function environmentStatus(dashboard, { environment }) {
  return {
    environments: dashboard.environments.filter(item => !environment || item.name === environment)
      .map(({ name, lastSuccess, latestAttempt, qa: qaEvidence }) => ({
        name,
        lastSuccess: deployment(lastSuccess),
        latestAttempt: deployment(latestAttempt),
        qa: qa(qaEvidence),
        infrastructure: infrastructureStatus(dashboard.infrastructure, name),
      })),
  };
}

function releaseIdentity({ version, commit }) {
  return `${version}:${commit.toLowerCase()}`;
}

function listReleases(dashboard, { kind = 'candidate', version, limit = 10, offset = 0 }) {
  const previous = dashboard.previousReleases;
  const deployed = new Set(previous.map(releaseIdentity));
  const rows = kind === 'previous' ? previous
    : dashboard.releases.filter(release => !deployed.has(releaseIdentity(release)));
  const matches = version ? rows.filter(release => release.version === version) : rows;
  return {
    kind,
    candidateHistory: kind === 'candidate' ? coverage(dashboard, 'Release candidates') : undefined,
    total: matches.length,
    nextOffset: offset + limit < matches.length ? offset + limit : null,
    releases: matches.slice(offset, offset + limit).map(({ version, commit, observedAt, runId, url, progress }) => ({
      version, commit, observedAt, runId, url,
      progress: progress.map(({ environment, status, matchedBy, runId, url, lastSuccess, latestAttempt, plannedDeployment, supersededBy }) => ({
        environment, status, matchedBy, runId, url,
        lastSuccess: deployment(lastSuccess),
        latestAttempt: deployment(latestAttempt),
        ...(plannedDeployment && { plannedDeployment }),
        ...(supersededBy && { supersededBy }),
      })),
    })),
  };
}

function coverage(dashboard, label) {
  return dashboard.coverage.find(item => item.label === label)?.status ?? 'unavailable';
}

function fromDashboard(service, project) {
  return async args => {
    try {
      const dashboard = await service.get();
      const structuredContent = {
        fetchedAt: dashboard.fetchedAt,
        deploymentHistory: coverage(dashboard, 'Deployment history'),
        historyLimited: Boolean(dashboard.limits.limited || dashboard.limits.truncated
          || dashboard.limits.buildsTruncated || dashboard.limits.logsTruncated),
        ...project(dashboard, args),
      };
      return { structuredContent, content: [{ type: 'text', text: JSON.stringify(structuredContent) }] };
    } catch {
      return { isError: true, content: [{ type: 'text', text: 'Release Explorer evidence is unavailable. Try again later.' }] };
    }
  };
}

function createTools(service) {
  const server = new McpServer({ name: 'ipaffs-release-explorer', version: '0.1.0' });
  server.registerTool('get_environment_status', {
    description: 'Get recorded application deployments, latest environment QA, and last successful infrastructure deployment for DEV, TST, PRE or PRD. The records describe pipeline evidence. Environment QA has no verified manifest revision.',
    inputSchema: z.strictObject({ environment: z.enum(['DEV', 'TST', 'PRE', 'PRD']).optional() }),
    annotations: readOnly,
  }, fromDashboard(service, environmentStatus));
  server.registerTool('list_releases', {
    description: 'List IPAFFS release candidates or previous releases with a recorded successful PRD deployment. Each release is identified by its tag and manifest commit. Pending PRE and PRD steps can include a calendar plan for the latest patch or identify a newer patch that has superseded the promotion. Results can be paged using nextOffset.',
    inputSchema: z.strictObject({
      kind: z.enum(['candidate', 'previous']).optional(),
      version: z.string().max(32).regex(/^\d+\.\d+\.\d+$/).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      offset: z.number().int().min(0).optional(),
    }),
    annotations: readOnly,
  }, fromDashboard(service, listReleases));
  return server;
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

export function createMcpEndpoint(service, token) {
  const expected = token === undefined ? undefined : digest(token);
  const handler = createMcpHandler(() => createTools(service), {
    maxRequestBodySize, maxSubscriptions: 0,
  });
  const handle = toNodeHandler({
    async fetch(request, options) {
      const response = await handler.fetch(request, options);
      response.headers.set('Cache-Control', 'no-store, no-transform');
      return response;
    },
  }, { maxRequestBodySize });

  return (request, response) => {
    if (request.headers.origin !== undefined || request.headers['sec-fetch-site'] === 'cross-site') {
      return response.writeHead(403).end();
    }
    if (expected) {
      const supplied = /^Bearer +([A-Za-z0-9_-]{32,128})$/i.exec(request.headers.authorization || '')?.[1];
      if (!supplied || !timingSafeEqual(expected, digest(supplied))) {
        return response.writeHead(401, { 'WWW-Authenticate': 'Bearer realm="release-explorer"' }).end();
      }
    }
    if (request.method !== 'POST') return response.writeHead(405, { Allow: 'POST' }).end();
    return handle(request, response);
  };
}
