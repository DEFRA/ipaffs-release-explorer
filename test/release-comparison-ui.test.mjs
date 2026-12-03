import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.attributes = {}; }
  set textContent(value) { this.children = [String(value)]; }
  get textContent() { return this.children.map(child => typeof child === 'string' ? child : child.textContent).join(' '); }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener() {}
}

const source = (await readFile(new URL('../public/app.js', import.meta.url), 'utf8'))
  .split("$('refresh').addEventListener('click'")[0];
const descendants = element => [element, ...element.children.filter(child => child instanceof Element).flatMap(descendants)];
const linksIn = element => descendants(element).filter(child => child.tagName === 'a');
const compareUrl = (base, head = '4.2.3') => `https://github.com/DEFRA/ipaffs-manifest/compare/${base}...${head}`;
const comparison = (baseVersion, overrides = {}) => ({
  baseVersion, headVersion: '4.2.3', url: compareUrl(baseVersion),
  detail: 'Compares the last successful deployment from a different major.minor series with this release tag.',
  matchedBy: 'release-tag', ...overrides,
});
const release = () => ({
  version: '4.2.3', commit: 'a'.repeat(40),
  progress: ['DEV', 'TST', 'PRE', 'PRD'].map((environment, index) => ({
    environment, status: 'not-recorded', label: 'No record', detail: 'No matching deployment is recorded.',
    comparison: comparison(['4.1.7', '4.1.8', '4.1.9', '4.0.5'][index]),
  })),
});

function renderer() {
  const context = vm.createContext({ URL, Intl, Node: Element, document: {
    createElement: tag => new Element(tag),
    createTextNode: value => String(value),
  } });
  vm.runInContext(source, context);
  const drawer = new Element('div');
  context.showDetail = () => { drawer.replaceChildren(); return drawer; };
  return { context, drawer };
}

test('each environment compares its own different release series baseline to the exact candidate patch tag', () => {
  const { context } = renderer();
  const candidate = release();
  const rendered = context.releaseProgress(candidate);
  const list = rendered.children[0];
  assert.equal(list.tagName, 'ol');
  assert.equal(list.className, 'release-progress');
  assert.equal(list.children.length, 4);
  assert.equal(linksIn(list).length, 0, 'deployment progress contains only evidence buttons');
  const links = linksIn(rendered);
  assert.equal(links.length, 4);
  list.children.forEach((item, index) => {
    const progress = candidate.progress[index];
    const control = item.children[0];
    const link = links[index];
    assert.equal(control.tagName, 'button');
    assert.equal(linksIn(control).length, 0, 'comparison links must not be nested in evidence buttons');
    assert.equal(link.tagName, 'a');
    assert.equal(link.href, compareUrl(progress.comparison.baseVersion));
    assert.equal(link.textContent, `Compare ${progress.comparison.baseVersion} → 4.2.3 ↗`);
    assert.equal(link.target, '_blank');
    assert.equal(link.rel, 'noopener noreferrer');
    assert.match(link.attributes['aria-label'], new RegExp(`${progress.environment} on GitHub \\(opens in a new tab\\)`));
    assert.match(link.title, /last successful recorded deployment from a different major\/minor series/);
    assert.ok(link.title.includes(progress.environment));
  });
});

test('environments sharing a baseline have one comparison below progress while different baselines remain separate', () => {
  const { context } = renderer();
  const candidate = release();
  candidate.progress.slice(1).forEach(progress => { progress.comparison = comparison('4.1.9'); });
  const before = JSON.stringify(candidate);
  const rendered = context.releaseProgress(candidate);
  const links = linksIn(rendered);
  assert.equal(links.length, 2);
  assert.equal(linksIn(rendered.children[0]).length, 0);
  assert.equal(links[0].href, compareUrl('4.1.7'));
  assert.equal(links[0].textContent, 'Compare 4.1.7 → 4.2.3 ↗');
  assert.equal(links[1].href, compareUrl('4.1.9'));
  assert.equal(links[1].textContent, 'Compare 4.1.9 → 4.2.3 ↗');
  assert.match(links[1].attributes['aria-label'], /TST, PRE, PRD on GitHub \(opens in a new tab\)/);
  assert.equal(links[1].target, '_blank');
  assert.equal(links[1].rel, 'noopener noreferrer');
  assert.equal(JSON.stringify(candidate), before, 'grouping must preserve environment-specific comparison evidence');
});

test('the reported 26.3.1 to 26.4.1 comparison opens the canonical tag URL in summaries and drawers', () => {
  const { context, drawer } = renderer();
  const candidate = release();
  candidate.version = '26.4.1';
  const url = 'https://github.com/DEFRA/ipaffs-manifest/compare/26.3.1...26.4.1';
  candidate.progress = [{
    environment: 'TST', status: 'not-recorded', label: 'No record',
    comparison: comparison('26.3.1', { headVersion: '26.4.1', url }),
  }];
  const rendered = context.releaseProgress(candidate);
  const links = linksIn(rendered);
  assert.equal(links.length, 1);
  assert.equal(links[0].href, url);
  assert.equal(links[0].textContent, 'Compare 26.3.1 → 26.4.1 ↗');
  context.openReleaseProgress(candidate, candidate.progress[0]);
  assert.equal(linksIn(drawer)[0].href, url);
});

test('GitHub compare URL validation accepts only exact manifest tag comparisons and leaves ADO links restricted', () => {
  const { context } = renderer();
  assert.equal(context.safeGithubCompareUrl(compareUrl('0.0.0')), compareUrl('0.0.0'));
  for (const url of [
    'javascript:alert(1)',
    compareUrl('4.1.9').replace('https:', 'http:'),
    compareUrl('4.1.9').replace('github.com', 'github.com.evil.example'),
    compareUrl('4.1.9').replace('github.com', 'user:password@github.com'),
    compareUrl('4.1.9').replace('github.com', 'github.com:443'),
    compareUrl('4.1.9').replace('github.com', 'github.com:8443'),
    compareUrl('4.1.9').replace('DEFRA', 'other-owner'),
    compareUrl('4.1.9').replace('ipaffs-manifest', 'other-repo'),
    'https://github.com/DEFRA/ipaffs-manifest/compare/tags/26.3.1...tags/26.4.1',
    'https://github.com/DEFRA/ipaffs-manifest/compare/heads/4.1.9...heads/4.2.3',
    'https://github.com/DEFRA/ipaffs-manifest/compare/RELEASE/26.3.x...RELEASE/26.4.x',
    compareUrl('4.1.9').replace('/compare/', '/compare/../compare/'),
    `${compareUrl('4.1.9')}?expand=1`,
    `${compareUrl('4.1.9')}#files`,
    `${compareUrl('4.1.9')}/`,
    ` ${compareUrl('4.1.9')}`,
    compareUrl('04.1.9'), compareUrl('4.1'), compareUrl('4.1.x'), compareUrl('4.1.9-beta'),
    compareUrl('4.1.9', '4.02.3'), compareUrl('4.1.9', 'master'),
    null, undefined,
  ]) assert.equal(context.safeGithubCompareUrl(url), null, String(url));
  assert.equal(context.safeUrl(compareUrl('4.1.9')), null);
  assert.equal(context.safeUrl('https://dev.azure.com/example/project/_build/results?buildId=1'), 'https://dev.azure.com/example/project/_build/results?buildId=1');
});

test('unavailable, same-tag and absent comparisons preserve progress without summary links or caveats', () => {
  const { context } = renderer();
  const candidate = release();
  candidate.progress[0].comparison = { url: null, detail: 'No uniquely matching release tag was found for this DEV commit.' };
  candidate.progress[1].comparison = comparison('4.2.3', { url: null, detail: 'This tag is already the last successful recorded deployment.' });
  candidate.progress[2].comparison = { url: null, detail: 'No successful release deployment was found in the scanned history.' };
  delete candidate.progress[3].comparison;
  const rendered = context.releaseProgress(candidate);
  assert.equal(linksIn(rendered).length, 0);
  const list = rendered.children[0];
  assert.equal(list.children.length, 4);
  list.children.forEach(item => { assert.equal(item.children.length, 1); });
  assert.equal(rendered.children.length, 1, 'no comparison area is rendered when every comparison is unavailable');
  candidate.progress.slice(0, 3).forEach(progress => {
    assert.equal(rendered.textContent.includes(progress.comparison.detail), false);
  });
});

test('missing and unsafe comparisons are omitted from summaries without joining a valid comparison', () => {
  const { context } = renderer();
  const candidate = release();
  const detail = 'No earlier successful deployment from a different release series was found.';
  candidate.progress[0].comparison = { url: null, detail };
  candidate.progress[1].comparison = comparison('4.1.9');
  candidate.progress[2].comparison = { url: null, detail };
  candidate.progress[3].comparison = comparison('4.1.9', { url: 'https://evil.example/compare', detail });
  const rendered = context.releaseProgress(candidate);
  const links = linksIn(rendered);
  assert.equal(links.length, 1);
  assert.equal(links[0].textContent, 'Compare 4.1.9 → 4.2.3 ↗');
  assert.match(links[0].attributes['aria-label'], /for TST on GitHub/);
  assert.doesNotMatch(links[0].attributes['aria-label'], /DEV|PRE|PRD/);
  assert.equal(rendered.textContent.includes(detail), false);
});

test('mismatched comparison links are omitted from summaries and unsafe drawer details remain plain text', () => {
  const { context, drawer } = renderer();
  const detail = '<img src=x onerror=alert(1)> No comparison';
  for (const overrides of [
    { url: 'https://evil.example/compare' },
    { url: compareUrl('4.1.9') },
    { baseVersion: '4.2.3', headVersion: '4.2.3', url: compareUrl('4.2.3') },
  ]) {
    const candidate = release();
    candidate.progress[0].comparison = comparison('4.2.0', { ...overrides, detail });
    candidate.progress.slice(1).forEach(progress => { delete progress.comparison; });
    const rendered = context.releaseProgress(candidate);
    assert.equal(linksIn(rendered).length, 0);
    assert.equal(rendered.textContent.includes(detail), false);
    assert.equal(descendants(rendered).some(element => element.tagName === 'img'), false);
    context.openReleaseProgress(candidate, candidate.progress[0]);
    assert.equal(linksIn(drawer).length, 0);
    assert.ok(drawer.textContent.includes(detail));
    assert.equal(descendants(drawer).some(element => element.tagName === 'img'), false);
  }
});

test('environment drawer repeats the comparison with its deployment evidence context', () => {
  const { context, drawer } = renderer();
  const candidate = release();
  const progress = candidate.progress[2];
  context.openReleaseProgress(candidate, progress);
  const section = descendants(drawer).find(element => element.className === 'drawer-section release-comparison');
  assert.ok(section);
  assert.match(section.textContent, /Compare with last different release series/);
  assert.match(section.textContent, /Compares the last successful deployment from a different major.minor series/);
  assert.equal(linksIn(section)[0].href, compareUrl('4.1.9'));
  assert.match(drawer.textContent, /No matching deployment is recorded/);
  assert.match(drawer.textContent, /No matching deployment record was found/);
});

test('environment drawer explains unavailable comparisons and supports older responses without comparisons', () => {
  const { context, drawer } = renderer();
  const candidate = release();
  const progress = candidate.progress[0];
  progress.comparison = { url: null, detail: 'No uniquely matching release tag was found for this DEV commit.' };
  context.openReleaseProgress(candidate, progress);
  assert.match(drawer.textContent, /Compare with last different release series/);
  assert.match(drawer.textContent, /No uniquely matching release tag/);
  assert.equal(linksIn(drawer).length, 0);
  delete progress.comparison;
  context.openReleaseProgress(candidate, progress);
  assert.doesNotMatch(drawer.textContent, /Compare with last different release series/);
});

test('pending release cards keep planned calendar dates separate from deployment evidence', () => {
  const { context, drawer } = renderer();
  const candidate = release();
  const [, , pre, prd] = candidate.progress;
  const recorded = '2026-08-19T11:30:00Z';
  Object.assign(pre, {
    status: 'awaiting-approval',
    label: 'Awaiting approval',
    latestAttempt: { runId: 42, status: 'failed', finishedAt: recorded },
    plannedDeployment: { date: '2026-08-20', startsAt: null, scope: 'series', version: '4.2' },
  });
  Object.assign(prd, {
    status: 'not-started',
    label: 'Not started',
    plannedDeployment: { date: '2026-08-21', startsAt: '2026-08-20T23:30:00Z', scope: 'version', version: candidate.version },
  });
  const [devCard, tstCard, preCard, prdCard] = context.releaseProgress(candidate).children[0].children.map(item => item.children[0]);
  const planned = element => descendants(element).find(child => child.className === 'progress-plan');
  assert.equal(planned(devCard), undefined);
  assert.equal(planned(tstCard), undefined);
  assert.match(preCard.textContent, /Awaiting approval/);
  assert.equal(descendants(preCard).find(child => child.className === 'progress-time').attributes.datetime, recorded);
  assert.equal(planned(preCard).attributes.datetime, '2026-08-20');
  assert.equal(planned(preCard).textContent, 'Planned 20 Aug · series 4.2');
  assert.match(preCard.attributes['aria-label'], /PRE: Awaiting approval\. Planned 20 Aug · series 4\.2/);
  assert.equal(planned(prdCard).attributes.datetime, '2026-08-20T23:30:00Z');
  assert.match(planned(prdCard).textContent, /^Planned 21 Aug[ ,]+(?:at )?00:30$/);
  assert.equal(linksIn(preCard).length, 0);
  assert.equal(linksIn(prdCard).length, 0);

  context.openReleaseProgress(candidate, pre);
  assert.match(drawer.textContent, /Calendar plan/);
  assert.equal(planned(drawer).textContent, 'Planned 20 Aug 2026 · series 4.2');
  assert.ok(linksIn(drawer).some(link => link.href === '/calendar'));
  assert.match(drawer.textContent, /Latest attempt/);
  context.openReleaseProgress(candidate, prd);
  assert.match(planned(drawer).textContent, /^Planned 21 Aug 2026[ ,]+(?:at )?00:30 BST$/);

  const history = context.releaseProgress({ ...candidate, history: true });
  assert.equal(planned(history), undefined, 'previous release cards show recorded deployment evidence only');
});

test('superseded promotions preserve recorded status and timestamps on the card and in its drawer', () => {
  const { context, drawer } = renderer();
  const candidate = release();
  const pre = candidate.progress[2];
  const recorded = '2026-08-19T11:30:00Z';
  Object.assign(pre, {
    status: 'awaiting-approval',
    label: 'Awaiting approval',
    latestAttempt: { runId: 42, status: 'failed', finishedAt: recorded },
    supersededBy: '4.2.4',
  });
  const rendered = context.releaseProgress(candidate);
  const preCard = rendered.children[0].children[2].children[0];
  const label = descendants(preCard).find(child => child.className === 'progress-superseded');
  assert.equal(label.textContent, 'Superseded by 4.2.4');
  assert.match(preCard.textContent, /Awaiting approval/);
  assert.equal(descendants(preCard).find(child => child.className === 'progress-time').attributes.datetime, recorded);
  assert.match(preCard.attributes['aria-label'], /PRE: Awaiting approval\. Superseded by 4\.2\.4/);
  assert.equal(descendants(rendered).filter(child => child.className === 'progress-superseded').length, 1);
  assert.doesNotMatch(preCard.textContent, /Planned/);

  context.openReleaseProgress(candidate, pre);
  assert.match(drawer.textContent, /Awaiting approval/);
  assert.match(drawer.textContent, /Superseded by 4\.2\.4\. The newer patch has caught up to this release’s recorded deployment progress\./);
  assert.match(drawer.textContent, /Latest attempt/);
  assert.doesNotMatch(drawer.textContent, /Calendar plan/);
});
