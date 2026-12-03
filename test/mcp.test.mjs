import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { createAppServer } from '../src/server.mjs';
import { sampleDashboard } from '../src/sample.mjs';

const token = 'sample-release-explorer-mcp-token-01';
const authorization = { Authorization: `Bearer ${token}` };
const modern = '2026-07-28';
const legacy = '2025-11-25';

function send(base, { path = '/mcp', method = 'POST', headers = {}, body } = {}) {
  if (body !== undefined) {
    body = typeof body === 'string' ? body : JSON.stringify(body);
    headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers };
  }
  return new Promise((resolve, reject) => {
    const req = request(`${base}${path}`, { method, headers }, response => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { data += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: data }));
      response.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

function rpc(base, method, params = {}, { protocol = modern, id = 1, headers = {} } = {}) {
  const protocolHeaders = protocol ? { 'MCP-Protocol-Version': protocol } : {};
  if (protocol === modern) {
    protocolHeaders['Mcp-Method'] = method;
    if (method === 'tools/call') protocolHeaders['Mcp-Name'] = params.name;
    params = {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': modern,
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    };
  }
  const body = { jsonrpc: '2.0', method, params };
  if (id !== null) body.id = id;
  return send(base, {
    headers: { Accept: 'application/json, text/event-stream', ...protocolHeaders, ...headers },
    body,
  });
}

function message(response) {
  if (response.headers['content-type']?.startsWith('text/event-stream')) {
    const data = response.body.split('\n').find(line => line.startsWith('data:'));
    assert.ok(data, 'the SSE response contains a JSON-RPC message');
    return JSON.parse(data.slice(5));
  }
  return JSON.parse(response.body);
}

async function start(t, service, options = {}) {
  const config = { port: 0, ...options };
  const server = createAppServer(config, service);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  config.port = server.address().port;
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${config.port}`;
}

test('the default MCP route rejects browser requests, unapproved hosts and unsupported methods', async t => {
  const service = { get() { assert.fail('blocked requests cannot fetch release data'); } };
  const base = await start(t, service);
  for (const headers of [
    { Origin: base },
    { Origin: 'null' },
    { 'Sec-Fetch-Site': 'cross-site' },
    { Host: 'unapproved.example', 'X-Forwarded-Host': new URL(base).host },
  ]) {
    assert.equal((await send(base, { headers })).status, 403);
  }
  for (const method of ['GET', 'DELETE', 'PUT', 'PATCH', 'OPTIONS']) {
    const response = await send(base, { method });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.allow, 'POST');
  }
  for (const path of ['/api/dashboard', '/api/runs/123', '/healthz']) {
    const response = await send(base, { path });
    assert.equal(response.status, 405, path);
    assert.equal(response.headers.allow, 'GET');
  }
});

test('an optional MCP token requires a valid bearer header', async t => {
  const service = { get() { assert.fail('catalog requests cannot fetch release data'); } };
  const base = await start(t, service, { mcpToken: token });
  for (const options of [
    {},
    { headers: { Authorization: `Bearer ${'z'.repeat(token.length)}` } },
    { path: `/mcp?token=${token}` },
  ]) {
    const response = await send(base, options);
    assert.equal(response.status, 401);
    assert.match(response.headers['www-authenticate'], /^Bearer\b/);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.ok(!response.body.includes(token));
  }
  assert.equal((await send(base, { headers: { ...authorization, Origin: base } })).status, 403);
  assert.equal((await send(base, { method: 'GET', headers: authorization })).status, 405);
  const catalog = await rpc(base, 'tools/list', {}, { headers: authorization });
  assert.equal(catalog.status, 200);
  assert.deepEqual(message(catalog).result.tools.map(tool => tool.name).sort(), ['get_environment_status', 'list_releases']);
});

test('modern Streamable HTTP lists only read tools and returns bounded release and environment evidence', async t => {
  const dashboard = sampleDashboard();
  const prior = dashboard.releases.find(release => release.version === '4.1.3');
  const newCommit = 'e'.repeat(40);
  const replacement = { ...prior, commit: newCommit, runId: 201, progress: [
    { environment: 'PRD', status: 'not-started', supersededBy: '4.1.4' },
  ] };
  dashboard.releases.push(replacement);
  const plannedDeployment = { date: '2035-03-22', startsAt: null, scope: 'series', version: '4.2' };
  dashboard.releases.find(release => release.version === '4.2.0').progress
    .find(progress => progress.environment === 'PRE').plannedDeployment = plannedDeployment;
  dashboard.coverage.push({ label: 'Release candidates', status: 'partial' });
  dashboard.environments.find(row => row.name === 'TST').qa.latest.abandonment = 'abandoned';
  dashboard.infrastructure = {
    availability: 'available', devAvailability: 'available', devLatestAvailability: 'unavailable',
    limited: false, devLatestLimited: true, latestDev: null, latestSuccessful: {},
  };
  const original = structuredClone(dashboard);
  let reads = 0;
  const base = await start(t, {
    async get(...args) {
      assert.deepEqual(args, [], 'tools use the existing dashboard cache without requesting a refresh');
      reads += 1;
      return dashboard;
    },
    run() { assert.fail('tools do not access run detail'); },
  });

  const catalog = await rpc(base, 'tools/list');
  assert.equal(catalog.status, 200);
  assert.match(catalog.headers['content-type'], /^application\/json/);
  assert.match(catalog.headers['cache-control'], /\bno-store\b/);
  assert.equal(catalog.headers['mcp-session-id'], undefined);
  const { tools } = message(catalog).result;
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['get_environment_status', 'list_releases']);
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.idempotentHint, true);
    assert.equal(tool.annotations.openWorldHint, false);
  }
  assert.equal(reads, 0);

  const call = async (name, args) => {
    const response = await rpc(base, 'tools/call', { name, arguments: args });
    assert.equal(response.status, 200);
    const { result } = message(response);
    assert.ok(!result.isError, result.content?.[0]?.text);
    return result.structuredContent;
  };

  const state = await call('get_environment_status', { environment: 'TST' });
  assert.equal(state.fetchedAt, dashboard.fetchedAt);
  assert.deepEqual(state.environments.map(row => row.name), ['TST']);
  const [tst] = state.environments;
  assert.equal(tst.lastSuccess.version, '4.2.0');
  assert.equal(tst.latestAttempt.runId, 100);
  assert.equal(tst.qa.latest.id, 305);
  assert.equal(tst.qa.latest.abandonment, 'abandoned');
  assert.equal(tst.qa.latest.revisionVerified, false);
  assert.ok(Object.hasOwn(tst, 'infrastructure'));
  for (const field of ['secretHealth', 'namespace', 'namespaceChecks', 'vulnerability', 'evidence', 'trigger']) {
    assert.ok(!Object.hasOwn(tst, field), field);
    assert.ok(!Object.hasOwn(tst.lastSuccess, field), field);
  }
  const allEnvironments = await call('get_environment_status');
  assert.deepEqual(allEnvironments.environments.map(row => row.name), ['DEV', 'TST', 'PRE', 'PRD']);
  assert.deepEqual(allEnvironments.environments[0].infrastructure, {
    availability: 'unavailable', limited: true, lastSuccess: null,
  });

  const candidates = await call('list_releases', { limit: 1 });
  assert.equal(candidates.fetchedAt, dashboard.fetchedAt);
  assert.equal(candidates.candidateHistory, dashboard.coverage.find(item => item.label === 'Release candidates').status);
  assert.equal(candidates.total, 2);
  assert.equal(candidates.nextOffset, 1);
  assert.equal(candidates.releases.length, 1);
  assert.equal(candidates.releases[0].version, '4.2.0');
  assert.deepEqual(candidates.releases[0].progress.find(progress => progress.environment === 'PRE').plannedDeployment, plannedDeployment);
  const second = await call('list_releases', { limit: 1, offset: candidates.nextOffset });
  assert.equal(second.nextOffset, null);
  assert.deepEqual(second.releases.map(({ commit }) => commit), [newCommit]);
  const candidateTag = await call('list_releases', { version: '4.1.3' });
  assert.deepEqual(candidateTag.releases.map(({ commit }) => commit), [newCommit]);
  assert.equal(candidateTag.releases[0].progress[0].supersededBy, '4.1.4');
  const history = await call('list_releases', { kind: 'previous', version: '4.1.3' });
  assert.deepEqual(history.releases.map(({ version, commit }) => ({ version, commit })), [{ version: '4.1.3', commit: prior.commit }]);
  assert.deepEqual(Object.keys(history.releases[0]).sort(), ['commit', 'observedAt', 'progress', 'runId', 'url', 'version']);
  assert.equal(reads, 6);
  assert.deepEqual(dashboard, original);

  for (const [name, args] of [
    ['get_environment_status', { environment: 'Other' }],
    ['list_releases', { version: 'refs/tags/4.1.3' }],
    ['list_releases', { limit: 51 }],
    ['list_releases', { offset: -1 }],
    ['list_releases', { refresh: true }],
    ['deploy_release', { version: '4.1.3' }],
  ]) {
    const result = message(await rpc(base, 'tools/call', { name, arguments: args }));
    assert.ok(result.error || result.result?.isError, name);
  }
  assert.equal(reads, 6, 'invalid requests do not access the dashboard');
  const mismatchedMethod = await rpc(base, 'tools/list', {}, { headers: { 'Mcp-Method': 'tools/call' } });
  assert.equal(mismatchedMethod.status, 400);
  assert.equal(message(mismatchedMethod).error.code, -32020);
  const oversized = await send(base, { body: ' '.repeat(33 * 1024) });
  assert.equal(oversized.status, 413);
});

test('2025 Streamable HTTP clients can initialize, list and call tools without a session', async t => {
  const dashboard = sampleDashboard();
  const base = await start(t, { async get() { return dashboard; } });
  const init = await rpc(base, 'initialize', {
    protocolVersion: legacy, capabilities: {}, clientInfo: { name: 'legacy-mcp-client', version: '1.0.0' },
  }, { protocol: null });
  assert.equal(init.status, 200);
  assert.equal(init.headers['mcp-session-id'], undefined);
  assert.equal(message(init).result.protocolVersion, legacy);

  const initialized = await rpc(base, 'notifications/initialized', {}, { protocol: legacy, id: null });
  assert.equal(initialized.status, 202);
  assert.equal(initialized.body, '');
  const catalog = await rpc(base, 'tools/list', {}, { protocol: legacy });
  assert.equal(catalog.status, 200);
  assert.deepEqual(message(catalog).result.tools.map(tool => tool.name).sort(), ['get_environment_status', 'list_releases']);
  const response = await rpc(base, 'tools/call', {
    name: 'get_environment_status', arguments: { environment: 'PRD' },
  }, { protocol: legacy });
  assert.equal(response.status, 200);
  assert.match(response.headers['cache-control'], /\bno-store\b/);
  const { result } = message(response);
  assert.ok(!result.isError, result.content?.[0]?.text);
  assert.equal(result.structuredContent.environments[0].lastSuccess.version, '4.1.3');
});
