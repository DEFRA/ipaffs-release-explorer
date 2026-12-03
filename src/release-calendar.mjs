import ICAL from 'ical.js';

const calendarIdPattern = /^[A-Za-z0-9._+-]{1,200}@group\.calendar\.google\.com$/;
const releaseTitle = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(\.(?:0|[1-9]\d*))?) - Release -> (PRE|PRD)$/;
const releaseTag = /^((?:0|[1-9]\d*)\.(?:0|[1-9]\d*))\.(0|[1-9]\d*)$/;
const manifestCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const promotionRank = new Map([['TST', 1], ['PRE', 2], ['PRD', 3]]);
const pendingStatuses = new Set(['awaiting-approval', 'not-started', 'not-recorded']);
const recurrenceProperties = ['rrule', 'rdate', 'exrule', 'exdate', 'recurrence-id'];
const maxFeedBytes = 1024 * 1024;
const feedTimeoutMs = 5000;
const londonDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
});

async function readFeed(response) {
  if (!response.body) return null;
  if (!response.ok || Number(response.headers.get('content-length')) > maxFeedBytes) {
    await response.body.cancel();
    return null;
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxFeedBytes) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function eventPlan(event) {
  const summary = event.getFirstPropertyValue('summary');
  const title = typeof summary === 'string' && releaseTitle.exec(summary.trim());
  if (!title || recurrenceProperties.some(name => event.hasProperty(name))) return null;
  const status = event.getFirstPropertyValue('status');
  if (status != null && String(status).toUpperCase() !== 'CONFIRMED') return null;
  const start = event.getFirstPropertyValue('dtstart');
  if (!(start instanceof ICAL.Time)) return null;

  const [, version, patch, environment] = title;
  const scope = patch ? 'version' : 'series';
  if (start.isDate) return { date: start.toString(), startsAt: null, scope, version, environment };
  // Floating times and unresolved TZIDs have no reliable UTC instant.
  if (start.zone === ICAL.Timezone.localTimezone) return null;
  const instant = start.toJSDate();
  return { date: londonDate.format(instant), startsAt: instant.toISOString(), scope, version, environment };
}

export async function readReleasePlans(calendarId, { fetchImpl = fetch } = {}) {
  if (typeof calendarId !== 'string' || !calendarIdPattern.test(calendarId)) return [];
  const url = `https://calendar.google.com/calendar/ical/${encodeURIComponent(calendarId)}/public/basic.ics`;
  try {
    const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(feedTimeoutMs) });
    const feed = await readFeed(response);
    if (!feed) return [];
    const calendar = new ICAL.Component(ICAL.parse(feed));
    if (calendar.name !== 'vcalendar' || String(calendar.getFirstPropertyValue('method')).toUpperCase() === 'CANCEL') return [];
    const plans = [];
    for (const event of calendar.getAllSubcomponents('vevent')) {
      try {
        const plan = eventPlan(event);
        if (plan) plans.push(plan);
      } catch {
        // An unreadable event supplies no schedule evidence.
      }
    }
    return plans;
  } catch {
    return [];
  }
}

const releaseIdentity = ({ version, commit }) => `${version}:${String(commit ?? '').toLowerCase()}`;
const scheduleKey = (version, environment) => `${version}:${environment}`;

function knownReleases(dashboard) {
  const series = new Map();
  const record = (release, rank) => {
    const tag = releaseTag.exec(release.version);
    if (!tag || !manifestCommit.test(release.commit)) return;
    const [, name, patch] = tag;
    if (!series.has(name)) series.set(name, new Map());
    const versions = series.get(name);
    const identity = releaseIdentity(release);
    if (!versions.has(identity) || versions.get(identity).rank < rank) {
      versions.set(identity, { identity, version: release.version, patch: BigInt(patch), rank });
    }
  };
  for (const release of [...(dashboard.releases || []), ...(dashboard.previousReleases || [])]) {
    const successes = (release.progress || []).filter(step => step.lastSuccess?.status === 'succeeded');
    const rank = Math.max(0, ...successes.map(step => promotionRank.get(step.environment) || 0));
    record(release, rank);
  }
  for (const { name, lastSuccess } of dashboard.environments || []) {
    const rank = promotionRank.get(name);
    if (rank && lastSuccess?.versionKind === 'release-tag' && lastSuccess.status === 'succeeded') {
      record(lastSuccess, rank);
    }
  }
  return series;
}

export function attachReleasePlans(dashboard, plans) {
  const index = new Map();
  for (const plan of plans) {
    const key = scheduleKey(plan.version, plan.environment);
    if (!index.has(key)) {
      index.set(key, plan);
    } else {
      const existing = index.get(key);
      if (!existing || existing.date !== plan.date || existing.startsAt !== plan.startsAt) index.set(key, null);
    }
  }

  const fetchedAt = Date.parse(dashboard.fetchedAt);
  const today = londonDate.format(Number.isFinite(fetchedAt) ? fetchedAt : Date.now());
  const deployed = new Set((dashboard.previousReleases || []).map(releaseIdentity));
  const seriesReleases = knownReleases(dashboard);
  for (const release of dashboard.releases || []) {
    const identity = releaseIdentity(release);
    const tag = releaseTag.exec(release.version);
    if (!tag || deployed.has(identity)) continue;
    const [, series] = tag;
    const known = seriesReleases.get(series);
    const current = known?.get(identity);
    if (!current) continue;
    const releases = [...known.values()];
    const newer = releases.filter(item => item.patch > current.patch);
    const latest = !newer.length && releases.filter(item => item.patch === current.patch).length === 1;
    // Once an older candidate has progressed beyond TST, a new patch must at
    // least reach that stage before the older patch's pending stages are superseded.
    const eligible = newer.filter(item => item.rank >= Math.max(promotionRank.get('TST'), current.rank));
    const successor = eligible.reduce((best, item) => !best || item.patch > best.patch ? item : best, null);
    for (const progress of release.progress || []) {
      const { environment, status, lastSuccess } = progress;
      if (!['PRE', 'PRD'].includes(environment) || lastSuccess || !pendingStatuses.has(status)) continue;
      if (successor) progress.supersededBy = successor.version;
      else delete progress.supersededBy;
      const exact = scheduleKey(release.version, environment);
      const plan = index.has(exact) ? index.get(exact) : index.get(scheduleKey(series, environment));
      if (latest && plan && (status !== 'not-recorded' || plan.date >= today)) {
        const { date, startsAt, scope, version } = plan;
        progress.plannedDeployment = { date, startsAt, scope, version };
      } else {
        delete progress.plannedDeployment;
      }
    }
  }
}
