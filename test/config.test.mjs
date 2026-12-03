import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.mjs';
const environment = {
  ADO_ORGANIZATION: 'https://dev.azure.com/example-org', ADO_PROJECT: 'example-project',
  ADO_DEV_PIPELINE_ID: '101', ADO_CREATE_RELEASE_PIPELINE_ID: '102',
  ADO_RELEASE_PIPELINE_ID: '103', ADO_QA_PIPELINE_ID: '104',
};

test('Kubernetes namespace checks are opt-in outside the Helm deployment', () => {
  assert.deepEqual(loadConfig(environment).kubernetes, { namespaceChecksEnabled: false });
  assert.equal(loadConfig({ ...environment, K8S_NAMESPACE_CHECK_ENABLED: 'true' }).kubernetes.namespaceChecksEnabled, true);
  assert.equal(loadConfig({ ...environment, K8S_NAMESPACE_CHECK_ENABLED: 'false' }).kubernetes.namespaceChecksEnabled, false);
  for (const value of ['1', 'yes', 'TRUE', ' false ']) {
    assert.throws(() => loadConfig({ ...environment, K8S_NAMESPACE_CHECK_ENABLED: value }), /K8S_NAMESPACE_CHECK_ENABLED/);
  }
});

test('vulnerability scan discovery works without deployment configuration changes', () => {
  assert.deepEqual(loadConfig(environment).scanPipeline, { id: null, name: 'Scan Manifest Images for Vulnerabilities' });
  assert.equal(loadConfig({ ...environment, ADO_SCAN_PIPELINE_ID: '107' }).scanPipeline.id, 107);
  assert.throws(() => loadConfig({ ...environment, ADO_SCAN_PIPELINE_ID: 'invalid' }), /ADO_SCAN_PIPELINE_ID/);
});

test('secret expiry reporting uses exact-name discovery with an optional pipeline ID', () => {
  assert.deepEqual(loadConfig(environment).secretExpiryPipeline, { id: null, name: 'Report OAuth Secret Expiry' });
  assert.equal(loadConfig({ ...environment, ADO_SECRET_EXPIRY_PIPELINE_ID: '108' }).secretExpiryPipeline.id, 108);
  for (const value of ['invalid', '0', '-1', '1.5', '100000001']) {
    assert.throws(() => loadConfig({ ...environment, ADO_SECRET_EXPIRY_PIPELINE_ID: value }), /ADO_SECRET_EXPIRY_PIPELINE_ID/);
  }
});

test('fixed QA pipeline IDs are optional overrides of exact-name discovery', () => {
  assert.deepEqual(loadConfig(environment).qaPipelines, {
    qaDev: { id: null, name: 'Test DEV', path: '\\QA' },
    qaTst: { id: null, name: 'Test TST', path: '\\QA' },
  });
  assert.equal(loadConfig({ ...environment, ADO_QA_DEV_PIPELINE_ID: '105' }).qaPipelines.qaDev.id, 105);
  for (const name of ['ADO_QA_DEV_PIPELINE_ID', 'ADO_QA_TST_PIPELINE_ID']) {
    assert.throws(() => loadConfig({ ...environment, [name]: 'not-an-id' }), new RegExp(name));
  }
});

test('Host allowlist defaults to the local port and accepts explicit cluster addresses', () => {
  assert.deepEqual(loadConfig({ ...environment, PORT: '4400' }).allowedHosts, ['localhost:4400', '127.0.0.1:4400']);
  assert.deepEqual(loadConfig({ ...environment, ALLOWED_HOSTS: 'localhost:4317, Explorer.tools.svc:4317,explorer.internal' }).allowedHosts,
    ['localhost:4317', 'explorer.tools.svc:4317', 'explorer.internal']);
});

test('Host allowlist rejects URLs, wildcards and ambiguous authorities', () => {
  for (const ALLOWED_HOSTS of ['*', '*.internal', 'http://explorer', 'user@explorer', 'explorer/path', 'explorer?x', 'explorer#x', 'explorer:0', 'explorer:65536', 'explorer,,localhost', 'explorer..internal', '-explorer', 'explorer_', 'explorer\\internal']) {
    assert.throws(() => loadConfig({ ...environment, ALLOWED_HOSTS }), /ALLOWED_HOSTS/);
  }
});

test('ADO destination and pipeline identifiers must be explicitly configured', () => {
  for (const key of Object.keys(environment)) {
    const missing = { ...environment };
    delete missing[key];
    assert.throws(() => loadConfig(missing), new RegExp(key));
  }
});

test('MCP bearer authentication is optional and validates configured tokens', () => {
  assert.equal(loadConfig(environment).mcpToken, undefined);
  const token = 'aB0_-'.repeat(8);
  assert.equal(loadConfig({ ...environment, RELEASE_EXPLORER_MCP_TOKEN: token }).mcpToken, token);
  for (const value of ['', 'a'.repeat(31), 'a'.repeat(129), `${token}\n`, `${token}=`]) {
    assert.throws(() => loadConfig({ ...environment, RELEASE_EXPLORER_MCP_TOKEN: value }), /RELEASE_EXPLORER_MCP_TOKEN/);
  }
});

test('release calendar uses the configured Google group calendar and London time', () => {
  assert.equal(loadConfig(environment).releaseCalendarUrl, null);
  assert.equal(loadConfig({ ...environment, RELEASE_CALENDAR_ID: '' }).releaseCalendarUrl, null);
  const id = 'release+plans@group.calendar.google.com';
  const configured = loadConfig({ ...environment, RELEASE_CALENDAR_ID: id });
  assert.equal(configured.releaseCalendarId, id);
  const url = new URL(configured.releaseCalendarUrl);
  assert.equal(url.origin, 'https://calendar.google.com');
  assert.equal(url.pathname, '/calendar/embed');
  assert.equal(url.searchParams.get('src'), id);
  assert.equal(url.searchParams.get('ctz'), 'Europe/London');
  for (const value of ['https://calendar.google.com/calendar/embed', 'calendar@example.com', id + '"', id + '\n']) {
    assert.throws(() => loadConfig({ ...environment, RELEASE_CALENDAR_ID: value }), /RELEASE_CALENDAR_ID/);
  }
});

test('canonical DEV URLs are optional and preserve explicitly configured entry paths', () => {
  assert.equal(loadConfig(environment).devUrls, null);
  assert.equal(loadConfig({ ...environment, DEV_B2C_URL: '', DEV_B2B_URL: '' }).devUrls, null);
  assert.deepEqual(loadConfig({ ...environment, DEV_B2C_URL: 'https://public.example.invalid', DEV_B2B_URL: 'https://internal.example.invalid/start' }).devUrls,
    { b2c: 'https://public.example.invalid/', b2b: 'https://internal.example.invalid/start' });
});

test('canonical DEV URL configuration rejects partial pairs and unsafe or repaired URLs', () => {
  const configured = { ...environment, DEV_B2C_URL: 'https://public.example.invalid', DEV_B2B_URL: 'https://internal.example.invalid' };
  for (const name of ['DEV_B2C_URL', 'DEV_B2B_URL']) {
    for (const value of [undefined, '', 'http://example.invalid', '//example.invalid', 'https:example.invalid', 'https:///example.invalid',
      'https://user@example.invalid', 'https://user:password@example.invalid', 'https://example.invalid?token=private',
      'https://example.invalid/#token=private', 'https://example.invalid?', 'https://example.invalid#', ' https://example.invalid',
      'https://example.invalid ', 'https://example.invalid/\npath', 'https://example.invalid/\u0000path', 'https://example.invalid\\path',
      'https://%zz.invalid', 'https://example.invalid:65536']) {
      assert.throws(() => loadConfig({ ...configured, [name]: value }), new RegExp(name), `${name}: ${JSON.stringify(value)}`);
    }
  }
});
