import { buildDashboard, QA_SOURCE_REF, successfulQaLinks } from './model.mjs';
import { mapConcurrent } from './ado-client.mjs';
import { normalizeRetentionPolicy, inferQaRetention } from './retention.mjs';
import { normalizeTestSummary } from './qa-summary.mjs';
import { createVulnerabilityService } from './vulnerability.mjs';
import { createNamespaceClient, attachNamespaceChecks } from './kubernetes.mjs';
import { attachNamespaceCreators } from './namespace-creator.mjs';
import { createSecretHealthService } from './secret-health.mjs';
import { readInfrastructureHistory } from './infrastructure-history.mjs';
import { attachReleasePlans, readReleasePlans } from './release-calendar.mjs';

const INTERESTING_LOG = /Resolve namespace|^Create namespace$|Set Namespace|Create release branch or next patch tag|Create release refs|Trigger QA pipeline|Publish namespace access URLs|Generate namespace URLs/i;
const QA_KINDS = ['qa', 'qaDev', 'qaTst'];

export function createDashboardService(config, client, {
  now = Date.now, namespaceClient = createNamespaceClient({ now }), fetchCalendar = fetch,
} = {}) {
  let cached;
  let pending;
  let lastDetails = new Map();
  let lastBuilds = [];
  const vulnerabilities = createVulnerabilityService(config, client, { now });
  const secretHealth = createSecretHealthService(config, client, { now });

  async function load() {
    const warnings = [];
    const releasePlans = readReleasePlans(config.releaseCalendarId, { fetchImpl: fetchCalendar });
    const callsBefore = client.requests;
    const qaPipelines = await Promise.all(Object.entries(config.qaPipelines || {}).map(async ([kind, pipeline]) => {
      try {
        if (pipeline.id) return [kind, pipeline.id];
        const result = await client.list('build/definitions', { name: pipeline.name, path: pipeline.path, type: 'build' }, 100);
        const matches = result.items.filter(item => item.name === pipeline.name && item.path === pipeline.path
          && Number.isSafeInteger(item.id) && item.id > 0);
        if (result.limited || matches.length !== 1) throw new Error('QA pipeline was not uniquely identified');
        return [kind, matches[0].id];
      } catch {
        warnings.push({ code: 'qa_pipeline_unavailable', environment: kind === 'qaDev' ? 'DEV' : 'TST', message: `${pipeline.name} could not be identified; its test evidence is unavailable in this scan.` });
        return null;
      }
    }));
    const extraPipelines = qaPipelines.filter(Boolean).filter(([kind, id], index, entries) => {
      if (Object.values(config.pipelines).includes(id) || entries.some((entry, other) => other !== index && entry[1] === id)) {
        warnings.push({ code: 'qa_pipeline_conflict', environment: kind === 'qaDev' ? 'DEV' : 'TST', message: 'QA pipeline configuration overlaps another pipeline; ambiguous test evidence has been excluded.' });
        return false;
      }
      return true;
    });
    const pipelineEntries = [...Object.entries(config.pipelines), ...extraPipelines];
    const lists = await Promise.all(pipelineEntries.map(async ([kind, id]) => {
      try {
        return {
          kind,
          ...(await client.list('build/builds', { definitions: id, queryOrder: 'queueTimeDescending',
            ...(QA_KINDS.includes(kind) ? { branchName: QA_SOURCE_REF } : {}),
          }, config.runsPerPipeline)),
        };
      } catch (error) {
        if (!['qaDev', 'qaTst'].includes(kind)) throw error;
        warnings.push({ code: 'qa_history_unavailable', environment: kind === 'qaDev' ? 'DEV' : 'TST', message: `${kind === 'qaDev' ? 'DEV' : 'TST'} QA history is unavailable; no test outcome has been inferred.` });
        return { kind, items: [], limited: false, unavailable: true };
      }
    }));
    const builds = lists.flatMap(list => list.items.map(build => ({ ...build, _kind: list.kind })));
    const relevant = builds.filter(build => !QA_KINDS.includes(build._kind));
    const details = new Map();
    await mapConcurrent(relevant, 6, async build => {
      try {
        const { data: timeline } = await client.get(`build/builds/${build.id}/timeline`);
        const records = timeline === null ? [] : timeline?.records;
        if (!Array.isArray(records)) throw new Error('Invalid timeline');
        if (!records.length) {
          // A failed run alone may still contain successful deployments. Only
          // explicit request validation errors plus an empty timeline establish
          // that no deployment started. Access/transport errors remain warnings.
          if (build.status === 'completed' && build.result === 'failed'
            && Array.isArray(build.validationResults) && build.validationResults.some(item => item?.result === 'error')) {
            details.set(Number(build.id), { validationFailed: true, timeline: { records: [] }, logs: [] });
            return;
          }
          throw new Error('Timeline unavailable');
        }
        const tasks = records.filter(record => record.type === 'Task' && record.log?.id && INTERESTING_LOG.test(record.name || ''));
        const logs = await mapConcurrent(tasks, 2, async record => {
          try {
            const { data: text } = await client.get(`build/builds/${build.id}/logs/${record.log.id}`, {}, { text: true });
            // Some ADO installations return JSON log lines despite the plain-text Accept header.
            let logText = text;
            try {
              const parsed = JSON.parse(text);
              if (Array.isArray(parsed.value)) logText = parsed.value.join('\n');
            } catch { /* Plain text is the normal response. */ }
            return { id: record.log.id, text: logText, recordId: record.id, recordName: record.name, recordIdentifier: record.identifier };
          } catch {
            warnings.push({ code: 'log_unavailable', message: `A supporting log for run ${build.id} is unavailable; some fields may be unknown.` });
            return null;
          }
        });
        details.set(Number(build.id), { timeline, logs: logs.filter(Boolean) });
      } catch {
        warnings.push({ code: 'timeline_unavailable', message: `Timeline for run ${build.id} is unavailable; its deployment result has not been inferred.` });
        details.set(Number(build.id), { error: 'Timeline unavailable', timeline: { records: [] }, logs: [] });
      }
    });
    const linkedQa = new Map();
    for (const detail of details.values()) {
      for (const { link } of successfulQaLinks(detail)) {
        if (link.pipelineId !== config.pipelines.qa || builds.some(build => Number(build.id) === link.id)) continue;
        if (!linkedQa.has(link.id)) linkedQa.set(link.id, []);
        linkedQa.get(link.id).push(link);
      }
    }
    const qaAvailability = new Map();
    const scannedQaRuns = builds.filter(build => build.definition?.id === config.pipelines.qa && build.sourceBranch === QA_SOURCE_REF);
    // Optional policy lookup is shared within this scan, then refreshed with the
    // next snapshot. Failure leaves the existing unknown-result explanation intact.
    let retentionPromise;
    const retentionPolicy = () => retentionPromise ||= client.get('build/retention')
      .then(({ data }) => normalizeRetentionPolicy(data)).catch(() => null);
    await mapConcurrent([...linkedQa], 4, async ([id, evidence]) => {
      try {
        const { data: child } = await client.get(`build/builds/${id}`);
        if (child?.definition?.id !== config.pipelines.qa) throw new Error('Unexpected QA pipeline');
        builds.push({ ...child, _kind: 'qa' });
      } catch (error) {
        const defaultBranchEvidence = evidence.filter(link => link.sourceRef === QA_SOURCE_REF);
        if (!defaultBranchEvidence.length) return;
        if (error.code === 'ado_response_error' && error.status === 404) {
          const policy = await retentionPolicy();
          const observations = defaultBranchEvidence.map(link => inferQaRetention(link, policy, { now: now(), runs: scannedQaRuns }));
          // Conflicting or incomplete retained logs must not turn an unknown
          // result into a confident age classification.
          if (observations.length && observations.every(Boolean)) {
            const availability = observations.sort((a, b) => (a.ageBasis === 'queued' ? 0 : 1) - (b.ageBasis === 'queued' ? 0 : 1) || a.ageDays - b.ageDays)[0];
            // Retention context belongs with the linked QA result, not the
            // dashboard-wide warnings about missing coverage or access.
            qaAvailability.set(id, availability);
            return;
          }
        }
        warnings.push({ code: 'qa_run_unavailable', message: `Linked QA run ${id} is unavailable; its result is unknown.` });
      }
    });
    let environments = [];
    const environmentRecords = [];
    try {
      const response = await client.list('distributedtask/environments', { 'api-version': '7.1-preview.1' }, 100);
      environments = response.items.filter(env => config.environmentNames.includes(env.name));
      await mapConcurrent(environments, 4, async environment => {
        try {
          const records = await client.list(`distributedtask/environments/${environment.id}/environmentdeploymentrecords`, { 'api-version': '7.1-preview.1' }, 20);
          environmentRecords.push(...records.items.map(record => ({ ...record, environmentId: environment.id, environmentName: environment.name })));
        } catch {
          warnings.push({ code: 'environment_history_unavailable', message: `${environment.name} Environment history is unavailable; deployment timelines are used where present.` });
        }
      });
    } catch {
      warnings.push({ code: 'environments_unavailable', message: 'Environment history is unavailable; deployment timelines are used where present.' });
    }
    const fetchedAt = new Date(now()).toISOString();
    const limits = {
      runsPerPipeline: config.runsPerPipeline,
      runCount: builds.length,
      retrievedRuns: builds.length,
      limited: lists.some(list => list.limited),
      scope: `Up to ${config.runsPerPipeline} recent runs per pipeline; older or deleted history is outside this scan.`,
      pipelines: lists.map(list => ({ kind: list.kind, count: list.items.length, limited: list.limited,
        ...(list.unavailable ? { unavailable: true } : {}),
      })),
      apiRequests: client.requests - callsBefore,
    };
    const dashboardInput = { builds, details, environments, environmentRecords, organization: config.organization, project: config.project, fetchedAt, limits, warnings, qaAvailability, devUrls: config.devUrls };
    // Resolve deployment provenance and latest environment runs first. Only the
    // latest environment run needs a summary in addition to linked history.
    const provisional = buildDashboard(dashboardInput);
    const qaSummaries = new Map();
    const linkedIds = new Set([...provisional.runs.flatMap(run => run.qaLinks.map(link => Number(link.id))),
      ...provisional.environments.flatMap(environment => environment.qa.latest ? [environment.qa.latest.id] : []),
    ]
      .filter(id => builds.some(build => Number(build.id) === id && QA_KINDS.includes(build._kind))));
    await mapConcurrent([...linkedIds], 4, async id => {
      try {
        const { data } = await client.get('test/ResultSummaryByBuild', { buildId: id, 'api-version': '7.1-preview.1' });
        qaSummaries.set(id, normalizeTestSummary(data));
      } catch {
        // Keep failures local to the linked test result. A missing permission,
        // expired result or transient API failure must never become 0% or 100%.
        qaSummaries.set(id, { availability: 'unavailable' });
      }
    });
    const dashboard = buildDashboard({ ...dashboardInput, qaSummaries });
    attachReleasePlans(dashboard, await releasePlans);
    await vulnerabilities.attach(dashboard, builds);
    await secretHealth.attach(dashboard);
    dashboard.infrastructure = await readInfrastructureHistory(config, client);
    await attachNamespaceChecks(dashboard, { enabled: config.kubernetes?.namespaceChecksEnabled === true, client: namespaceClient, now });
    attachNamespaceCreators(dashboard, { details, devRunIds: new Set(builds.filter(build => build._kind === 'dev').map(build => Number(build.id))) });
    limits.apiRequests = client.requests - callsBefore;
    lastDetails = details;
    lastBuilds = builds;
    cached = dashboard;
    return dashboard;
  }

  return {
    async get({ refresh = false } = {}) {
      if (!refresh && cached && now() - Date.parse(cached.fetchedAt) < config.cacheSeconds * 1000) return { ...cached, cached: true };
      if (!pending) pending = load().finally(() => { pending = undefined; });
      return pending;
    },
    run(id) {
      const run = cached?.runs.find(run => Number(run.id) === id);
      if (!run) return null;
      const detail = lastDetails.get(id);
      const source = lastBuilds.find(build => Number(build.id) === id);
      const stages = (detail?.timeline?.records || []).filter(record => record.type === 'Stage').sort((a, b) => {
        if (Number.isFinite(a.order) && Number.isFinite(b.order) && a.order !== b.order) return a.order - b.order;
        const startedA = Date.parse(a.startTime) || Number.MAX_SAFE_INTEGER;
        const startedB = Date.parse(b.startTime) || Number.MAX_SAFE_INTEGER;
        return startedA - startedB || String(a.name).localeCompare(String(b.name));
      }).map(record => ({
        name: record.name || record.identifier,
        status: record.result || record.state || 'unknown',
        attempt: record.attempt || 1,
        startedAt: record.startTime || null,
        finishedAt: record.finishTime || null,
      }));
      return {
        run,
        stages,
        evidence: [{ label: 'Original pipeline run', url: run.url, type: 'run' }],
        tags: Array.isArray(source?.tags) ? source.tags : [],
        note: detail?.validationFailed ? 'Pipeline validation failed before any deployment started.'
          : detail ? 'Stage outcomes describe recorded pipeline activity, not live cluster health.' : 'Only run summary data was read for this pipeline.',
      };
    },
  };
}
