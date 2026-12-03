import test from 'node:test';
import assert from 'node:assert/strict';
import { attachReleasePlans, readReleasePlans } from '../src/release-calendar.mjs';

const calendarId = 'example.release+calendar@group.calendar.google.com';
const calendarText = (...components) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...components, 'END:VCALENDAR', ''].join('\r\n');
const event = (title, start, ...properties) => [
  'BEGIN:VEVENT', `SUMMARY:${title}`, start, ...properties, 'END:VEVENT',
].join('\r\n');
const allDay = 'DTSTART;VALUE=DATE:20310705';

test('the feed parser projects confirmed one-off release plans with correctly scoped dates', async () => {
  // UTC times near midnight can be on a different day in London during BST.
  const london = [
    'BEGIN:VTIMEZONE', 'TZID:Europe/London',
    'BEGIN:STANDARD', 'DTSTART:19701025T020000', 'TZOFFSETFROM:+0100', 'TZOFFSETTO:+0000',
    'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU', 'END:STANDARD',
    'BEGIN:DAYLIGHT', 'DTSTART:19700329T010000', 'TZOFFSETFROM:+0000', 'TZOFFSETTO:+0100',
    'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU', 'END:DAYLIGHT', 'END:VTIMEZONE',
  ].join('\r\n');
  const body = calendarText(
    london,
    event(' 8.1 - Release -> PRE ', allDay, 'STATUS:CONFIRMED', 'DESCRIPTION:This text stays in the calendar'),
    event('8.1.2 - Release -> PRD', 'DTSTART:20310704T233000Z'),
    event('8.2 - Release -> PRD', 'DTSTART;TZID=Europe/London:20310705T003000'),
    event('8.1 - Release -> DEV', allDay),
    event('8.1 - QA sign-off', allDay),
    event('Release window', allDay),
    event('8.1 - Release -> PRE', allDay, 'STATUS:CANCELLED'),
    event('8.1 - Release -> PRE', allDay, 'STATUS:TENTATIVE'),
    event('8.1 - Release -> PRE', allDay, 'RRULE:FREQ=WEEKLY'),
    event('8.1 - Release -> PRE', allDay, 'RDATE;VALUE=DATE:20310706'),
    event('8.1 - Release -> PRE', allDay, 'RECURRENCE-ID;VALUE=DATE:20310706'),
    event('8.1 - Release -> PRE', 'DTSTART:20310705T003000'),
    event('8.1 - Release -> PRE', 'DTSTART;TZID=Unknown/Timezone:20310705T003000'),
  );
  const result = await readReleasePlans(calendarId, {
    async fetchImpl(url, options) {
      assert.equal(url, 'https://calendar.google.com/calendar/ical/example.release%2Bcalendar%40group.calendar.google.com/public/basic.ics');
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      return new Response(body);
    },
  });
  assert.deepEqual(result, [
    { environment: 'PRE', scope: 'series', version: '8.1', date: '2031-07-05', startsAt: null },
    { environment: 'PRD', scope: 'version', version: '8.1.2', date: '2031-07-05', startsAt: '2031-07-04T23:30:00.000Z' },
    { environment: 'PRD', scope: 'series', version: '8.2', date: '2031-07-05', startsAt: '2031-07-04T23:30:00.000Z' },
  ]);
});

test('a missing, failed, malformed or oversized feed produces no plans', async () => {
  for (const id of [undefined, '', 'other@example.test']) {
    assert.deepEqual(await readReleasePlans(id, { fetchImpl: () => assert.fail('Unexpected feed request') }), []);
  }
  const valid = calendarText(event('8.1 - Release -> PRE', allDay));
  const oversized = `${valid}${' '.repeat(1024 * 1024)}`;
  for (const fetchImpl of [
    async () => { throw new Error('Calendar unavailable'); },
    async () => new Response(valid, { status: 502 }),
    async () => new Response(valid, { headers: { 'Content-Length': String(oversized.length) } }),
    async () => new Response(oversized),
    async () => new Response('<html>Not a calendar</html>'),
    async () => new Response(calendarText('METHOD:CANCEL', event('8.1 - Release -> PRE', allDay))),
  ]) {
    assert.deepEqual(await readReleasePlans(calendarId, { fetchImpl }), []);
  }
});

const candidate = (version, commit, ...progress) => ({ version, commit: commit.repeat(40), progress });
const progress = (environment, status, lastSuccess = null) => ({ environment, status, lastSuccess });
const plan = (version, environment, day, startsAt = null) => ({
  version, environment, date: `2031-07-${day}`, startsAt, scope: version.split('.').length === 2 ? 'series' : 'version',
});

test('plans annotate only pending PRE and PRD, preserving success, current status and previous releases', () => {
  const matched = candidate('8.1.2', 'a', progress('PRE', 'awaiting-approval'), progress('PRD', 'not-started'));
  const later = candidate('8.3.3', 'c', progress('PRE', 'not-recorded'));
  const stale = candidate('8.2.1', 'd', progress('PRE', 'not-recorded'));
  const skipped = candidate('8.5.4', 'e', ...['failed', 'canceled', 'blocked', 'deploying', 'unknown', 'deployed']
    .map(status => progress('PRD', status)), progress('DEV', 'not-started'), progress('TST', 'not-started'),
  progress('PRE', 'awaiting-approval', { status: 'succeeded', finishedAt: '2031-07-01T12:00:00Z' }));
  const released = candidate('8.4.2', 'b', progress('PRE', 'not-recorded'));
  const dashboard = {
    // 4th UTC is already 5th in London.
    fetchedAt: '2031-07-04T23:30:00Z',
    releases: [matched, later, stale, skipped, released],
    previousReleases: [candidate('8.4.2', 'B', progress('PRD', 'deployed'))],
  };
  const previous = structuredClone(dashboard.previousReleases);
  const originalSkipped = structuredClone(skipped);
  attachReleasePlans(dashboard, [
    plan('8.1', 'PRE', '05'), plan('8.1.2', 'PRE', '04'), plan('8.3', 'PRE', '05'),
    plan('8.1', 'PRD', '07'), plan('8.1', 'PRD', '07'),
    plan('8.2.1', 'PRE', '04'), plan('8.4.2', 'PRE', '06'), plan('8.5', 'PRE', '07'), plan('8.5', 'PRD', '07'),
  ]);
  assert.deepEqual(matched.progress[0], {
    ...progress('PRE', 'awaiting-approval'),
    plannedDeployment: { date: '2031-07-04', startsAt: null, scope: 'version', version: '8.1.2' },
  });
  assert.deepEqual(matched.progress[1], {
    ...progress('PRD', 'not-started'),
    plannedDeployment: { date: '2031-07-07', startsAt: null, scope: 'series', version: '8.1' },
  });
  assert.deepEqual(later.progress[0], {
    ...progress('PRE', 'not-recorded'),
    plannedDeployment: { date: '2031-07-05', startsAt: null, scope: 'series', version: '8.3' },
  });
  assert.deepEqual(stale.progress[0], progress('PRE', 'not-recorded'));
  assert.deepEqual(skipped, originalSkipped);
  assert.deepEqual(released.progress[0], progress('PRE', 'not-recorded'));
  assert.deepEqual(dashboard.previousReleases, previous);
});

test('conflicting dates or times stay unassigned without falling back to a less specific plan', () => {
  const release = candidate('8.1.2', 'a', progress('PRE', 'not-started'), progress('PRD', 'awaiting-approval'));
  const dashboard = { fetchedAt: '2031-07-04T12:00:00Z', releases: [release], previousReleases: [] };
  const original = structuredClone(release.progress);
  attachReleasePlans(dashboard, [plan('8.1.2', 'PRE', '05')]);
  assert.ok(release.progress[0].plannedDeployment);
  attachReleasePlans(dashboard, [
    plan('8.1.2', 'PRE', '05'), plan('8.1.2', 'PRE', '06'), plan('8.1', 'PRE', '07'),
    plan('8.1.2', 'PRD', '05', '2031-07-05T09:00:00.000Z'),
    plan('8.1.2', 'PRD', '05', '2031-07-05T10:00:00.000Z'),
  ]);
  assert.deepEqual(release.progress, original);
});

const succeeded = environment => progress(environment, 'deployed', { status: 'succeeded' });

test('an older patch never inherits the plan and the newest qualifying promotion supersedes it', () => {
  const older = candidate('8.1.8', 'a', succeeded('PRE'), progress('PRD', 'awaiting-approval'));
  const qualifies = candidate('8.1.9', 'b', succeeded('PRE'), progress('PRD', 'not-started'));
  const newest = candidate('8.1.10', 'c', succeeded('TST'), progress('PRE', 'not-started'), progress('PRD', 'not-recorded'));
  const unpromoted = candidate('8.2.9', 'd', progress('PRE', 'awaiting-approval'));
  const blocked = candidate('8.2.10', 'e', progress('TST', 'failed'), progress('PRE', 'blocked'));
  const dashboard = {
    fetchedAt: '2031-07-04T12:00:00Z', releases: [qualifies, older, newest, unpromoted, blocked],
  };
  const plans = [plan('8.1', 'PRD', '07'), plan('8.1.9', 'PRD', '06'), plan('8.2', 'PRE', '07')];
  attachReleasePlans(dashboard, plans);
  assert.deepEqual(older.progress[0], succeeded('PRE'));
  assert.deepEqual(older.progress[1], { ...progress('PRD', 'awaiting-approval'), supersededBy: '8.1.9' });
  assert.deepEqual(qualifies.progress[1], progress('PRD', 'not-started'));
  assert.deepEqual(newest.progress[2].plannedDeployment, { date: '2031-07-07', startsAt: null, scope: 'series', version: '8.1' });
  assert.deepEqual(unpromoted.progress[0], progress('PRE', 'awaiting-approval'));

  newest.progress[1] = succeeded('PRE');
  attachReleasePlans(dashboard, []);
  assert.equal(older.progress[1].supersededBy, '8.1.10');
  assert.equal(qualifies.progress[1].supersededBy, '8.1.10');
  assert.deepEqual(newest.progress[2], progress('PRD', 'not-recorded'));
});

test('PRD history and tagged environment successes supersede older patches even without a newer candidate', () => {
  const oldPre = candidate('8.1.9', 'a', progress('PRE', 'not-started'));
  const oldTst = candidate('8.2.9', 'b', succeeded('TST'), progress('PRD', 'not-started'));
  const oldFailed = candidate('8.3.9', 'c', progress('PRE', 'not-started'));
  const dashboard = {
    fetchedAt: '2031-07-04T12:00:00Z', releases: [oldPre, oldTst, oldFailed],
    previousReleases: [candidate('8.1.10', 'd', succeeded('PRD'))],
    environments: [
      { name: 'TST', lastSuccess: { version: '8.2.10', commit: 'e'.repeat(40), versionKind: 'release-tag', status: 'succeeded' } },
      { name: 'PRE', lastSuccess: { version: '8.3.10', commit: 'f'.repeat(40), versionKind: 'release-tag', status: 'failed' } },
    ],
  };
  attachReleasePlans(dashboard, [plan('8.1', 'PRE', '07'), plan('8.2', 'PRD', '07'), plan('8.3', 'PRE', '07')]);
  assert.deepEqual(oldPre.progress[0], { ...progress('PRE', 'not-started'), supersededBy: '8.1.10' });
  assert.deepEqual(oldTst.progress[1], { ...progress('PRD', 'not-started'), supersededBy: '8.2.10' });
  assert.equal(oldFailed.progress[0].plannedDeployment.date, '2031-07-07');
});

test('matching copies of an identity are merged, while different commits make a version ambiguous', () => {
  const latest = candidate('8.1.10', 'a', progress('PRE', 'not-started'));
  const dashboard = {
    fetchedAt: '2031-07-04T12:00:00Z', releases: [latest],
    environments: [
      { name: 'TST', lastSuccess: { version: '8.1.10', commit: 'A'.repeat(40), versionKind: 'release-tag', status: 'succeeded' } },
      { name: 'PRE', lastSuccess: { version: '8.1.11', commit: 'f'.repeat(40), versionKind: 'build-number', status: 'succeeded' } },
    ],
  };
  const plans = [plan('8.1', 'PRE', '08'), plan('8.1.10', 'PRE', '07')];
  attachReleasePlans(dashboard, plans);
  assert.equal(latest.progress[0].plannedDeployment.date, '2031-07-07');
  dashboard.releases.push(candidate('8.1.10', 'b', progress('PRE', 'not-started')));
  attachReleasePlans(dashboard, plans);
  assert.ok(dashboard.releases.every(release => !release.progress[0].plannedDeployment));
});
