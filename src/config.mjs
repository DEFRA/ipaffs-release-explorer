function canonicalDevUrls(env) {
  const names = ['DEV_B2C_URL', 'DEV_B2B_URL'];
  if (names.every(name => !env[name])) return null;
  const urls = names.map(name => {
    const value = env[name];
    // These are public entry points, not request templates. Reject credentials,
    // query/fragment data and malformed input that URL() would silently repair.
    if (typeof value !== 'string' || !/^https:\/\/[^/?#@]+(?:\/.*)?$/i.test(value)
      || /[\s\u0000-\u001f\u007f\\?#]/.test(value)) {
      throw new Error(`${name} must be an HTTPS URL without credentials, query or fragment. Configure both DEV URLs together.`);
    }
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) throw new Error('Invalid URL');
      return url.href;
    } catch {
      throw new Error(`${name} must be a valid HTTPS URL. Configure both DEV URLs together.`);
    }
  });
  return { b2c: urls[0], b2b: urls[1] };
}

function releaseCalendarUrl(id) {
  if (!id) return null;
  if (!/^[A-Za-z0-9._+-]{1,200}@group\.calendar\.google\.com$/.test(id)) {
    throw new Error('RELEASE_CALENDAR_ID must be a Google Calendar group ID.');
  }
  const url = new URL('https://calendar.google.com/calendar/embed');
  url.search = new URLSearchParams({ src: id, ctz: 'Europe/London' });
  return url.href;
}

export function loadConfig(env = process.env) {
  const organization = (env.ADO_ORGANIZATION || '').replace(/\/$/, '');
  if (!/^https:\/\/dev\.azure\.com\/[A-Za-z0-9_-]+$/.test(organization)) {
    throw new Error('ADO_ORGANIZATION must be an HTTPS dev.azure.com organization URL.');
  }
  const integer = (name, fallback, min = 1, max = 100000000) => {
    const raw = env[name] || (fallback === undefined ? '' : String(fallback));
    if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new Error(`${name} is invalid.`);
    return Number(raw);
  };
  const project = (env.ADO_PROJECT || '').trim();
  if (!project) throw new Error('ADO_PROJECT is required. Configure your project in the server environment.');
  const host = env.HOST || '127.0.0.1';
  if (!['127.0.0.1', 'localhost', '0.0.0.0'].includes(host)) throw new Error('HOST must be a local bind address.');
  const port = integer('PORT', 4317, 1024, 65535);
  const allowedHosts = (env.ALLOWED_HOSTS || `localhost:${port},127.0.0.1:${port}`)
    .split(',').map(value => value.trim().toLowerCase());
  for (const value of allowedHosts) {
    const match = value.match(/^([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?::([0-9]+))?$/);
    if (!match || match[1].length > 253 || match[1].split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
        (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535))) {
      throw new Error('ALLOWED_HOSTS must contain comma-separated hostnames with optional ports, without URLs or wildcards.');
    }
  }
  const namespaceChecks = env.K8S_NAMESPACE_CHECK_ENABLED || 'false';
  if (!['true', 'false'].includes(namespaceChecks)) throw new Error('K8S_NAMESPACE_CHECK_ENABLED must be true or false.');
  const mcpToken = env.RELEASE_EXPLORER_MCP_TOKEN;
  if (mcpToken !== undefined && !/^[A-Za-z0-9_-]{32,128}$/.test(mcpToken)) {
    throw new Error('RELEASE_EXPLORER_MCP_TOKEN must be 32 to 128 base64url characters when configured.');
  }
  const releaseCalendarId = env.RELEASE_CALENDAR_ID || null;
  return {
    organization,
    project,
    pipelines: {
      dev: integer('ADO_DEV_PIPELINE_ID'),
      create: integer('ADO_CREATE_RELEASE_PIPELINE_ID'),
      release: integer('ADO_RELEASE_PIPELINE_ID'),
      qa: integer('ADO_QA_PIPELINE_ID'),
    },
    // Discover the fixed-environment QA pipelines by exact name unless an ID
    // override is supplied. Existing deployments need no new library variables.
    qaPipelines: {
      qaDev: { id: env.ADO_QA_DEV_PIPELINE_ID ? integer('ADO_QA_DEV_PIPELINE_ID') : null, name: 'Test DEV', path: '\\QA' },
      qaTst: { id: env.ADO_QA_TST_PIPELINE_ID ? integer('ADO_QA_TST_PIPELINE_ID') : null, name: 'Test TST', path: '\\QA' },
    },
    scanPipeline: {
      id: env.ADO_SCAN_PIPELINE_ID ? integer('ADO_SCAN_PIPELINE_ID') : null,
      name: 'Scan Manifest Images for Vulnerabilities',
    },
    secretExpiryPipeline: {
      id: env.ADO_SECRET_EXPIRY_PIPELINE_ID ? integer('ADO_SECRET_EXPIRY_PIPELINE_ID') : null,
      name: 'Report OAuth Secret Expiry',
    },
    environmentNames: ['DEV', 'TST', 'PRE', 'PRD'],
    devUrls: canonicalDevUrls(env),
    releaseCalendarId,
    releaseCalendarUrl: releaseCalendarUrl(releaseCalendarId),
    kubernetes: { namespaceChecksEnabled: namespaceChecks === 'true' },
    runsPerPipeline: integer('ADO_RUNS_PER_PIPELINE', 100, 1, 100),
    cacheSeconds: integer('ADO_CACHE_SECONDS', 90, 10, 3600),
    host,
    port,
    allowedHosts: [...new Set(allowedHosts)],
    mcpToken,
  };
}
