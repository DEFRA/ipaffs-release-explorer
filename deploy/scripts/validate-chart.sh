#!/usr/bin/env bash
set -euo pipefail

chart=deploy/helm/ipaffs-release-explorer
temp_dir=$(mktemp -d)
trap 'rm -rf "$temp_dir"' EXIT

values=(
  --values deployment/dev/values.yaml
  --set-string image.repository=example.azurecr.io/ipaffs/ipaffs-release-explorer
  --set-string image.digest=sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
  --set-string workloadIdentity.clientId=11111111-1111-1111-1111-111111111111
  --set-string workloadIdentity.tenantId=22222222-2222-2222-2222-222222222222
  --set-string ado.organization=https://dev.azure.com/example-org
  --set-string ado.project=example-project
  --set ado.pipelines.dev=101
  --set ado.pipelines.createRelease=102
  --set ado.pipelines.release=103
  --set ado.pipelines.qa=104
  --set ingress.enabled=false
)
helm lint "$chart" --strict "${values[@]}"
helm template ipaffs-release-explorer "$chart" --namespace ipaffs-release-explorer \
  "${values[@]}" > "$temp_dir/rendered.yaml"
helm template chart-validation "$chart" --namespace validation \
  "${values[@]}" --set-string serviceAccount.name=custom-explorer \
  > "$temp_dir/namespace-reader.yaml"
helm template ipaffs-release-explorer "$chart" --namespace ipaffs-release-explorer \
  "${values[@]}" --set kubernetes.namespaceChecksEnabled=false \
  > "$temp_dir/namespace-checks-disabled.yaml"
helm template ipaffs-release-explorer "$chart" --namespace ipaffs-release-explorer \
  "${values[@]}" --set ado.pipelines.scan=107 > "$temp_dir/scan-override.yaml"
helm template ipaffs-release-explorer "$chart" --namespace ipaffs-release-explorer \
  "${values[@]}" --set ado.pipelines.secretExpiry=108 > "$temp_dir/secret-expiry-override.yaml"
helm template ipaffs-release-explorer "$chart" --namespace ipaffs-release-explorer \
  "${values[@]}" --set-string releaseCalendarId=example.release+calendar@group.calendar.google.com \
  > "$temp_dir/release-calendar.yaml"
dev_url_values=(
  --set-string devUrls.b2c=https://notifications.dev.example.test
  --set-string devUrls.b2b=https://notifications-int.dev.example.test/notifications
)
helm template ipaffs-release-explorer "$chart" --namespace ipaffs-release-explorer \
  "${values[@]}" "${dev_url_values[@]}" > "$temp_dir/dev-urls.yaml"
helm template ipaffs-release-explorer "$chart" --namespace ipaffs-release-explorer \
  "${values[@]}" "${dev_url_values[@]}" \
  --set-string devUrls.b2b=https://notifications-int-next.dev.example.test/notifications \
  > "$temp_dir/dev-urls-updated.yaml"

# Render ingress with a different release name to verify it routes to the chart's Service.
ingress_values=(--set ingress.enabled=true --set-string ingress.host=explorer.dev.example.test)
helm lint "$chart" --strict "${values[@]}" "${ingress_values[@]}"
helm template chart-validation "$chart" --namespace validation \
  "${values[@]}" "${ingress_values[@]}" > "$temp_dir/ingress.yaml"
helm template chart-validation "$chart" --namespace validation \
  "${values[@]}" "${ingress_values[@]}" --set-string mcp.existingSecret=explorer-mcp.dev \
  > "$temp_dir/mcp-bearer.yaml"
helm template chart-validation "$chart" --namespace validation \
  "${values[@]}" "${ingress_values[@]}" --set-string ingress.tlsSecretName=explorer-tls \
  > "$temp_dir/ingress-secret.yaml"
helm template chart-validation "$chart" --namespace validation \
  "${values[@]}" "${ingress_values[@]}" --set-string ingress.keyVaultCertificateName=Explorer-Certificate-1 \
  > "$temp_dir/ingress-key-vault.yaml"
helm template chart-validation "$chart" --namespace validation \
  "${values[@]}" --set-string ingress.host=explorer.dev.example.test \
  --set-string ingress.keyVaultCertificateName=Explorer-Certificate-1 \
  > "$temp_dir/disabled-ingress.yaml"

node --input-type=module - "$temp_dir" <<'NODE'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const directory = process.argv[2];
const read = name => readFileSync(join(directory, name), 'utf8');
const resource = (yaml, kind) => yaml.split(/^---\s*$/m).find(document => document.includes(`\nkind: ${kind}\n`));
const allowedHosts = yaml => {
  const config = resource(yaml, 'ConfigMap');
  return JSON.parse(config.match(/^  ALLOWED_HOSTS: (.+)$/m)[1]).split(',');
};
const configValue = (yaml, name) => JSON.parse(resource(yaml, 'ConfigMap').match(new RegExp(`^  ${name}: (.+)$`, 'm'))[1]);
const configChecksum = yaml => resource(yaml, 'Deployment').match(/^        checksum\/config: (.+)$/m)[1];

const baseline = read('rendered.yaml');
assert(!baseline.includes('RELEASE_EXPLORER_MCP_TOKEN'), 'MCP must not require a token by default');
const mcpBearer = read('mcp-bearer.yaml');
assert.match(resource(mcpBearer, 'Deployment'),
  /- name: RELEASE_EXPLORER_MCP_TOKEN\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: "explorer-mcp\.dev"\n\s+key: token\n/);
assert.equal(resource(mcpBearer, 'Secret'), undefined, 'The MCP token must come from an existing Secret');
for (const kind of ['ConfigMap', 'Ingress', 'Service']) {
  assert.equal(resource(mcpBearer, kind), resource(read('ingress.yaml'), kind), `MCP bearer authentication must not change ${kind}`);
}
for (const name of ['rendered.yaml', 'namespace-reader.yaml']) {
  const yaml = read(name);
  const role = resource(yaml, 'ClusterRole');
  const binding = resource(yaml, 'ClusterRoleBinding');
  const deployment = resource(yaml, 'Deployment');
  const account = resource(yaml, 'ServiceAccount');
  const namespace = name === 'rendered.yaml' ? 'ipaffs-release-explorer' : 'validation';
  const release = name === 'rendered.yaml' ? 'ipaffs-release-explorer' : 'chart-validation';
  const serviceAccount = name === 'rendered.yaml' ? 'ipaffs-release-explorer' : 'custom-explorer';
  const roleName = `${namespace}-${release}-namespace-reader`;
  assert.equal(configValue(yaml, 'K8S_NAMESPACE_CHECK_ENABLED'), 'true');
  assert(role && binding, 'Enabled namespace checks require a role and binding');
  assert.match(role.trimEnd(), /\nrules:\n  - apiGroups: \[""\]\n    resources: \["namespaces"\]\n    verbs: \["get"\]$/,
    'Namespace access must grant only get on the core namespaces resource');
  assert(role.includes(`\n  name: ${roleName}\n`), 'Cluster role names must include release and namespace');
  assert(binding.includes(`\n  name: ${roleName}\n`));
  assert(binding.includes(`\n    name: ${serviceAccount}\n    namespace: ${namespace}\n`),
    'The binding must target only the configured service account in the release namespace');
  assert.match(account, /\nautomountServiceAccountToken: false\n/);
  assert.match(deployment, /\n      automountServiceAccountToken: false\n/);
  assert.match(deployment, /mountPath: \/var\/run\/secrets\/kubernetes.io\/serviceaccount\n\s+readOnly: true/);
  assert.match(deployment, /serviceAccountToken:\n\s+path: token\n\s+expirationSeconds: 3600/);
  assert.match(deployment, /configMap:\n\s+name: kube-root-ca.crt\n\s+items:\n\s+- key: ca.crt\n\s+path: ca.crt/);
  assert(!deployment.includes('audience:'), 'The API token must use the API server audience');
}
const namespaceChecksDisabled = read('namespace-checks-disabled.yaml');
assert.equal(configValue(namespaceChecksDisabled, 'K8S_NAMESPACE_CHECK_ENABLED'), 'false');
assert.equal(resource(namespaceChecksDisabled, 'ClusterRole'), undefined);
assert.equal(resource(namespaceChecksDisabled, 'ClusterRoleBinding'), undefined);
assert(!resource(namespaceChecksDisabled, 'Deployment').includes('kubernetes-api'),
  'Disabled namespace checks must not mount an API token');
assert.notEqual(configChecksum(baseline), configChecksum(namespaceChecksDisabled),
  'Changing namespace checks must trigger a rollout');
assert(!resource(baseline, 'ConfigMap').includes('ADO_SCAN_PIPELINE_ID:'), 'Scan discovery must work without an override');
assert.equal(configValue(read('scan-override.yaml'), 'ADO_SCAN_PIPELINE_ID'), '107');
assert(!resource(baseline, 'ConfigMap').includes('ADO_SECRET_EXPIRY_PIPELINE_ID:'), 'Secret expiry discovery must work without an override');
assert.equal(configValue(read('secret-expiry-override.yaml'), 'ADO_SECRET_EXPIRY_PIPELINE_ID'), '108');
assert.equal(configValue(baseline, 'RELEASE_CALENDAR_ID'), '', 'The release calendar must have no public default ID');
const releaseCalendar = read('release-calendar.yaml');
assert.equal(configValue(releaseCalendar, 'RELEASE_CALENDAR_ID'), 'example.release+calendar@group.calendar.google.com');
assert.notEqual(configChecksum(baseline), configChecksum(releaseCalendar), 'Configuring the release calendar must trigger a rollout');
for (const name of ['DEV_B2C_URL', 'DEV_B2B_URL']) {
  assert.equal(configValue(baseline, name), '', 'Canonical DEV links must have no public defaults');
}
const configuredUrls = read('dev-urls.yaml');
assert.equal(configValue(configuredUrls, 'DEV_B2C_URL'), 'https://notifications.dev.example.test');
assert.equal(configValue(configuredUrls, 'DEV_B2B_URL'), 'https://notifications-int.dev.example.test/notifications');
assert.notEqual(configChecksum(baseline), configChecksum(configuredUrls),
  'Configuring canonical DEV links must trigger a rollout');
assert.notEqual(configChecksum(configuredUrls), configChecksum(read('dev-urls-updated.yaml')),
  'Changing a canonical DEV link must trigger a rollout');
assert.deepEqual(allowedHosts(configuredUrls), allowedHosts(baseline),
  'Application launch links must not change the dashboard host allowlist');

for (const name of ['rendered.yaml', 'disabled-ingress.yaml']) {
  const yaml = read(name);
  assert.equal(resource(yaml, 'Ingress'), undefined, `${name}: disabled ingress must not render`);
  assert.equal(resource(yaml, 'ExternalSecret'), undefined, 'Disabled ingress must not sync a certificate');
  assert(!allowedHosts(yaml).some(host => host.startsWith('explorer.dev.example.test')),
    'A disabled ingress must not extend the application host allowlist');
}

for (const [name, tlsSecretName] of [
  ['ingress.yaml', undefined],
  ['ingress-secret.yaml', 'explorer-tls'],
  ['ingress-key-vault.yaml', 'chart-validation-tls'],
]) {
  const yaml = read(name);
  const ingress = resource(yaml, 'Ingress');
  assert(ingress, 'Enabled ingress must render');
  assert.match(ingress, /\napiVersion: networking\.k8s\.io\/v1\n/);
  assert.match(ingress, /nginx\.ingress\.kubernetes\.io\/force-ssl-redirect: "true"/);
  assert.match(ingress, /nginx\.ingress\.kubernetes\.io\/proxy-read-timeout: "300"/);
  assert.match(ingress, /\n  ingressClassName: "nginx"\n/);
  assert.match(ingress, /\n  tls:\n    - hosts:\n        - "explorer\.dev\.example\.test"\n/);
  assert.match(ingress, /\n  rules:\n    - host: "explorer\.dev\.example\.test"\n/);
  assert.match(ingress, /- path: \/\n\s+pathType: Prefix\n\s+backend:\n\s+service:\n\s+name: chart-validation\n\s+port:\n\s+name: http\n/);
  assert.match(resource(yaml, 'Service'), /- name: http\n\s+port: 4317\n/);
  const hosts = allowedHosts(yaml);
  for (const host of ['explorer.dev.example.test', 'explorer.dev.example.test:443',
    'localhost:4317', '127.0.0.1:4317', 'chart-validation.validation.svc:4317']) {
    assert(hosts.includes(host), `Host allowlist must include ${host}`);
  }
  assert(!hosts.includes('explorer.dev.example.test:80'), 'HTTP must redirect before reaching the app');
  assert(!hosts.includes('*'), 'The application host allowlist must remain explicit');
  if (tlsSecretName === undefined) {
    assert(!ingress.includes('secretName:'), 'Default certificate mode must omit secretName');
  } else {
    assert(ingress.includes(`\n      secretName: "${tlsSecretName}"\n`));
  }
  if (name !== 'ingress-key-vault.yaml') {
    assert.equal(resource(yaml, 'ExternalSecret'), undefined);
  }
}
const keyVaultIngress = read('ingress-key-vault.yaml');
const certificate = resource(keyVaultIngress, 'ExternalSecret');
assert.match(certificate, /\napiVersion: external-secrets\.io\/v1\n/);
assert.match(certificate, /\nmetadata:\n  name: "chart-validation-tls"\n/);
assert.match(certificate, /\n  refreshInterval: 1h\n/);
assert.match(certificate, /\n    kind: ClusterSecretStore\n    name: external-secrets-azure-ccoe\n/);
assert.match(certificate, /\n  target:\n    name: "chart-validation-tls"\n    creationPolicy: Owner\n/);
assert.match(certificate, /\n      type: kubernetes\.io\/tls\n/);
assert(certificate.includes('tls.crt: "{{ .pkcs12 | b64dec | pkcs12cert }}"'));
assert(certificate.includes('tls.key: "{{ .pkcs12 | b64dec | pkcs12key }}"'));
assert.match(certificate, /\n        key: "secret\/Explorer-Certificate-1"\n/);
assert.equal(resource(keyVaultIngress, 'Secret'), undefined, 'External Secrets Operator materialises the TLS Secret');
NODE

# Required identity and immutable image configuration must fail closed.
if helm template invalid "$chart" >/dev/null 2>&1; then
  echo 'An unconfigured chart unexpectedly rendered successfully.' >&2
  exit 1
fi
if helm template invalid "$chart" "${values[@]}" --set-string image.digest=latest >/dev/null 2>&1; then
  echo 'An invalid image digest unexpectedly passed chart validation.' >&2
  exit 1
fi
if helm template invalid "$chart" "${values[@]}" --set-string kubernetes.namespaceChecksEnabled=true >/dev/null 2>&1; then
  echo 'A non-boolean namespace-check setting unexpectedly passed chart validation.' >&2
  exit 1
fi
if helm template invalid "$chart" "${values[@]}" --set-string mcp.existingSecret=Invalid_Secret >/dev/null 2>&1; then
  echo 'An invalid MCP Secret name unexpectedly passed chart validation.' >&2
  exit 1
fi
if helm template invalid "$chart" "${values[@]}" --set-string mcp.token=example >/dev/null 2>&1; then
  echo 'An inline MCP token unexpectedly passed chart validation.' >&2
  exit 1
fi
if helm template invalid "$chart" "${values[@]}" --set-string releaseCalendarId=example@gmail.com >/dev/null 2>&1; then
  echo 'A non-group release calendar ID unexpectedly passed chart validation.' >&2
  exit 1
fi

# Invalid ingress settings must fail before reaching Kubernetes or the application.
expect_invalid_ingress() {
  if helm template invalid "$chart" "${values[@]}" "${ingress_values[@]}" "$@" >/dev/null 2>&1; then
    echo "Invalid ingress configuration unexpectedly passed chart validation: $*" >&2
    exit 1
  fi
}
for invalid_host in '' localhost https://explorer.dev.example.test explorer.dev.example.test/path \
  explorer.dev.example.test:443 '*.dev.example.test' Explorer.dev.example.test \
  explorer_dev.example.test explorer..dev.example.test 10.0.0.1; do
  expect_invalid_ingress --set-string "ingress.host=$invalid_host"
done
expect_invalid_ingress --set-string ingress.className=Invalid_Class
expect_invalid_ingress --set-string ingress.tlsSecretName=Invalid_Secret
expect_invalid_ingress --set-string ingress.keyVaultCertificateName=secret/explorer
expect_invalid_ingress --set-string ingress.keyVaultCertificateName=explorer --set-string ingress.tlsSecretName=explorer-tls

# Canonical DEV links are optional, but a configured pair must be safe to expose.
expect_invalid_dev_urls() {
  if helm template invalid "$chart" "${values[@]}" "${dev_url_values[@]}" "$@" >/dev/null 2>&1; then
    echo 'Invalid canonical DEV URL configuration unexpectedly passed chart validation.' >&2
    exit 1
  fi
}
for key in b2c b2b; do
  for invalid_url in '' http://notifications.dev.example.test \
    https://user:password@notifications.dev.example.test \
    'https://notifications.dev.example.test?token=example' \
    'https://notifications.dev.example.test/#fragment' \
    'https://notifications.dev.example.test/path with spaces' \
    'https://notifications.dev.example.test/path\backslash'; do
    # --set-file preserves backslashes and whitespace for validation.
    printf '%s' "$invalid_url" > "$temp_dir/invalid-dev-url.txt"
    expect_invalid_dev_urls --set-file "devUrls.${key}=$temp_dir/invalid-dev-url.txt"
  done
done
echo 'Chart lint, namespace read permissions/token projection, routing, TLS, host allowlist, canonical DEV links, release calendar ID, MCP Secret reference and required configuration checks passed.'
