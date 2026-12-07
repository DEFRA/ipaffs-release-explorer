#!/usr/bin/env bash
set -euo pipefail

# shellcheck disable=SC2016
for name in AKS_NAME AKS_RESOURCE_GROUP ACR_NAME NAMESPACE IDENTITY_RESOURCE_ID IDENTITY_CLIENT_ID IDENTITY_TENANT_ID \
  ADO_ORGANIZATION ADO_PROJECT ADO_DEV_PIPELINE_ID ADO_CREATE_RELEASE_PIPELINE_ID ADO_RELEASE_PIPELINE_ID ADO_QA_PIPELINE_ID \
  INGRESS_HOST ARTIFACT_DIR DEPLOY_TEMP_DIR; do
  if [[ -z "${!name:-}" || "${!name}" == *'$('* ]]; then
    echo "Required pipeline variable ${name} is missing. Complete DEV configuration before deploying." >&2
    exit 1
  fi
done
# Optional evidence pipeline IDs make deployment independent of ADO display names.
# ADO leaves an undefined explicit env macro intact; only that exact macro is absent.
for name in ADO_QA_DEV_PIPELINE_ID ADO_QA_TST_PIPELINE_ID ADO_SCAN_PIPELINE_ID ADO_SECRET_EXPIRY_PIPELINE_ID; do
  value="${!name:-}"
  # shellcheck disable=SC2016
  if [[ "$value" == '$('"${name}"')' ]]; then
    value=''
  fi
  printf -v "$name" '%s' "$value"
done
# Optional dashboard links and the release calendar ID belong in the private variable group.
# An absent ADO variable arrives as its literal macro; treat only that exact macro as empty.
for name in DEV_B2C_URL DEV_B2B_URL RELEASE_CALENDAR_ID; do
  value="${!name:-}"
  # shellcheck disable=SC2016
  if [[ "$value" == '$('"${name}"')' ]]; then
    value=''
  fi
  printf -v "$name" '%s' "$value"
done
if [[ -n "$DEV_B2C_URL" && -z "$DEV_B2B_URL" || -z "$DEV_B2C_URL" && -n "$DEV_B2B_URL" ]]; then
  echo 'DEV_B2C_URL and DEV_B2B_URL must either both be configured or both be empty.' >&2
  exit 1
fi
dev_url_pattern='^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?(/[^?#[:space:]\\]*)?$'
for name in DEV_B2C_URL DEV_B2B_URL; do
  if [[ -n "${!name}" && ! "${!name}" =~ $dev_url_pattern ]]; then
    echo "${name} must be an HTTPS URL without credentials, a query or a fragment." >&2
    exit 1
  fi
done
calendar_id_pattern='^[A-Za-z0-9._+-]{1,200}@group\.calendar\.google\.com$'
if [[ -n "$RELEASE_CALENDAR_ID" && ! "$RELEASE_CALENDAR_ID" =~ $calendar_id_pattern ]]; then
  echo 'RELEASE_CALENDAR_ID must be a Google Calendar group ID ending in @group.calendar.google.com.' >&2
  exit 1
fi
for name in ADO_DEV_PIPELINE_ID ADO_CREATE_RELEASE_PIPELINE_ID ADO_RELEASE_PIPELINE_ID ADO_QA_PIPELINE_ID \
  ADO_QA_DEV_PIPELINE_ID ADO_QA_TST_PIPELINE_ID ADO_SCAN_PIPELINE_ID ADO_SECRET_EXPIRY_PIPELINE_ID; do
  [[ -n "${!name}" ]] || continue
  if [[ ! "${!name}" =~ ^[1-9][0-9]{0,8}$ ]] || (( ${!name} > 100000000 )); then
    echo "${name} must be a positive pipeline ID no greater than 100000000." >&2
    exit 1
  fi
done
if [[ ! "$ADO_ORGANIZATION" =~ ^https://dev\.azure\.com/[A-Za-z0-9_-]+$ ]]; then
  echo 'ADO_ORGANIZATION must be an HTTPS dev.azure.com organisation URL.' >&2
  exit 1
fi
if [[ ${#INGRESS_HOST} -gt 253 || "$INGRESS_HOST" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ || ! "$INGRESS_HOST" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]]; then
  echo 'INGRESS_HOST must be a lowercase DNS hostname without a scheme, port or path.' >&2
  exit 1
fi
INGRESS_KEY_VAULT_CERTIFICATE_NAME=${INGRESS_KEY_VAULT_CERTIFICATE_NAME:-}
# shellcheck disable=SC2016
if [[ "$INGRESS_KEY_VAULT_CERTIFICATE_NAME" == '$(ingressKeyVaultCertificateName)' ]]; then
  INGRESS_KEY_VAULT_CERTIFICATE_NAME=''
fi
if [[ ! "$INGRESS_KEY_VAULT_CERTIFICATE_NAME" =~ ^[a-zA-Z0-9-]{0,127}$ ]]; then
  echo 'INGRESS_KEY_VAULT_CERTIFICATE_NAME must be an Azure Key Vault certificate name.' >&2
  exit 1
fi
MCP_EXISTING_SECRET=${MCP_EXISTING_SECRET:-}
# shellcheck disable=SC2016
if [[ "$MCP_EXISTING_SECRET" == '$(MCP_EXISTING_SECRET)' ]]; then
  MCP_EXISTING_SECRET=''
fi
secret_name_pattern='^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?(\.[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?)*$'
if [[ -n "$MCP_EXISTING_SECRET" && ( ${#MCP_EXISTING_SECRET} -gt 253 || ! "$MCP_EXISTING_SECRET" =~ $secret_name_pattern ) ]]; then
  echo 'MCP_EXISTING_SECRET must name an existing Kubernetes Secret in the release namespace.' >&2
  exit 1
fi
# Validate the optional DEV health-check override before changing any resources.
# shellcheck source=deploy/scripts/check-ingress.sh
source "$(dirname "${BASH_SOURCE[0]}")/check-ingress.sh"
configure_ingress_check
if [[ ! "$NAMESPACE" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ || ${#NAMESPACE} -gt 63 ]]; then
  echo 'NAMESPACE must be a valid Kubernetes namespace.' >&2
  exit 1
fi
case "$NAMESPACE" in
  dev|tst|pre|prd|default|kube-*) echo 'Use a dedicated namespace for the release explorer.' >&2; exit 1 ;;
esac

mkdir -p "$DEPLOY_TEMP_DIR/bin"
chmod 700 "$DEPLOY_TEMP_DIR"
export KUBECONFIG="$DEPLOY_TEMP_DIR/kubeconfig"
export PATH="$DEPLOY_TEMP_DIR/bin:$PATH"
trap 'rm -f "$KUBECONFIG" "$DEPLOY_TEMP_DIR/runtime-values.json" "$DEPLOY_TEMP_DIR/ingress-health.json"' EXIT

az aks show --name "$AKS_NAME" --resource-group "$AKS_RESOURCE_GROUP" --output json > "$DEPLOY_TEMP_DIR/aks.json"
if ! jq -e '.oidcIssuerProfile.enabled == true and .securityProfile.workloadIdentity.enabled == true' "$DEPLOY_TEMP_DIR/aks.json" >/dev/null; then
  echo 'DEV AKS must already have OIDC and Workload Identity enabled.' >&2
  exit 1
fi
issuer=$(jq -r '.oidcIssuerProfile.issuerUrl' "$DEPLOY_TEMP_DIR/aks.json")
cluster_version=$(jq -r '.currentKubernetesVersion // .kubernetesVersion' "$DEPLOY_TEMP_DIR/aks.json")

az identity show --ids "$IDENTITY_RESOURCE_ID" --output json > "$DEPLOY_TEMP_DIR/identity.json"
if ! jq -e --arg client "$IDENTITY_CLIENT_ID" --arg tenant "$IDENTITY_TENANT_ID" \
  '(.clientId | ascii_downcase) == ($client | ascii_downcase) and (.tenantId | ascii_downcase) == ($tenant | ascii_downcase)' \
  "$DEPLOY_TEMP_DIR/identity.json" >/dev/null; then
  echo 'The configured identity resource, client ID and tenant ID do not match.' >&2
  exit 1
fi
identity_name=$(jq -r '.name' "$DEPLOY_TEMP_DIR/identity.json")
identity_group=$(jq -r '.resourceGroup' "$DEPLOY_TEMP_DIR/identity.json")
identity_subscription=$(printf '%s' "$IDENTITY_RESOURCE_ID" | cut -d/ -f3)
az identity federated-credential list --identity-name "$identity_name" --resource-group "$identity_group" \
  --subscription "$identity_subscription" --output json > "$DEPLOY_TEMP_DIR/federation.json"
if ! jq -e --arg issuer "$issuer" --arg subject "system:serviceaccount:${NAMESPACE}:ipaffs-release-explorer" \
  'any(.[]; .issuer == $issuer and .subject == $subject and (.audiences | index("api://AzureADTokenExchange") != null))' \
  "$DEPLOY_TEMP_DIR/federation.json" >/dev/null; then
  echo 'The managed identity lacks a federated credential for this DEV cluster, namespace and service account.' >&2
  exit 1
fi

repository=$(jq -er '.repository' "$ARTIFACT_DIR/image.json")
digest=$(jq -er '.digest' "$ARTIFACT_DIR/image.json")
az acr show --name "$ACR_NAME" --output json > "$DEPLOY_TEMP_DIR/acr.json"
registry=$(jq -r '.loginServer' "$DEPLOY_TEMP_DIR/acr.json")
if [[ "$repository" != "${registry}/ipaffs/ipaffs-release-explorer" || ! "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo 'The deployment artifact does not identify a valid release explorer image in DEV ACR.' >&2
  exit 1
fi

# The kubelet pulls images; the application's managed identity only reads ADO.
# Existing IPAFFS ACR access can be inherited through an Entra group. This is a
# read-only diagnostic: missing Graph visibility must not be mistaken for no access.
kubelet_id=$(jq -r '.identityProfile.kubeletidentity.objectId // empty' "$DEPLOY_TEMP_DIR/aks.json")
acr_id=$(jq -r '.id' "$DEPLOY_TEMP_DIR/acr.json")
if [[ -n "$kubelet_id" ]] && az role assignment list --assignee "$kubelet_id" --scope "$acr_id" \
  --include-inherited --include-groups --fill-principal-name false --output json > "$DEPLOY_TEMP_DIR/acr-roles.json"; then
  if jq -e 'any(.[]; .roleDefinitionName == "AcrPull" or .roleDefinitionName == "AcrPush" or .roleDefinitionName == "Container Registry Repository Reader")' \
    "$DEPLOY_TEMP_DIR/acr-roles.json" >/dev/null; then
    echo 'An existing ACR pull role is visible for the DEV kubelet identity.'
  else
    echo '##vso[task.logissue type=warning]ACR pull access could not be established from visible role assignments; the rollout will verify the image can be pulled.'
  fi
else
  echo '##vso[task.logissue type=warning]Could not inspect kubelet ACR role assignments. Verify existing ACR pull access if the rollout reports ImagePullBackOff.'
fi

az aks install-cli --client-version "v${cluster_version}" --install-location "$DEPLOY_TEMP_DIR/bin/kubectl" \
  --kubelogin-version v0.2.18 --kubelogin-install-location "$DEPLOY_TEMP_DIR/bin/kubelogin"
az aks get-credentials --name "$AKS_NAME" --resource-group "$AKS_RESOURCE_GROUP" --file "$KUBECONFIG" --overwrite-existing
kubelogin convert-kubeconfig -l azurecli

charts=("$ARTIFACT_DIR"/ipaffs-release-explorer-*.tgz)
[[ ${#charts[@]} == 1 && -f "${charts[0]}" ]] || { echo 'Expected exactly one packaged chart.' >&2; exit 1; }
# JSON avoids quoting problems for project names and keeps environment configuration
# out of the public chart and the build artifact. These are configuration IDs, not credentials.
jq -n --arg repository "$repository" --arg digest "$digest" \
  --arg clientId "$IDENTITY_CLIENT_ID" --arg tenantId "$IDENTITY_TENANT_ID" \
  --arg organization "$ADO_ORGANIZATION" --arg project "$ADO_PROJECT" \
  --arg ingressHost "$INGRESS_HOST" --arg mcpExistingSecret "$MCP_EXISTING_SECRET" \
  --arg ingressKeyVaultCertificateName "$INGRESS_KEY_VAULT_CERTIFICATE_NAME" \
  --arg devB2cUrl "$DEV_B2C_URL" --arg devB2bUrl "$DEV_B2B_URL" \
  --arg releaseCalendarId "$RELEASE_CALENDAR_ID" \
  --argjson dev "$ADO_DEV_PIPELINE_ID" --argjson createRelease "$ADO_CREATE_RELEASE_PIPELINE_ID" \
  --argjson release "$ADO_RELEASE_PIPELINE_ID" --argjson qa "$ADO_QA_PIPELINE_ID" \
  --argjson qaDev "${ADO_QA_DEV_PIPELINE_ID:-null}" --argjson qaTst "${ADO_QA_TST_PIPELINE_ID:-null}" \
  --argjson scan "${ADO_SCAN_PIPELINE_ID:-null}" \
  --argjson secretExpiry "${ADO_SECRET_EXPIRY_PIPELINE_ID:-null}" \
  '{image:{repository:$repository,digest:$digest}, workloadIdentity:{clientId:$clientId,tenantId:$tenantId},
    ingress:{host:$ingressHost,keyVaultCertificateName:$ingressKeyVaultCertificateName},
    mcp:{existingSecret:$mcpExistingSecret},
    devUrls:{b2c:$devB2cUrl,b2b:$devB2bUrl},
    releaseCalendarId:$releaseCalendarId,
    ado:{organization:$organization,project:$project,pipelines:{dev:$dev,createRelease:$createRelease,release:$release,qa:$qa,qaDev:$qaDev,qaTst:$qaTst,scan:$scan,secretExpiry:$secretExpiry}}}' \
  > "$DEPLOY_TEMP_DIR/runtime-values.json"
chmod 600 "$DEPLOY_TEMP_DIR/runtime-values.json"
helm upgrade --install ipaffs-release-explorer "${charts[0]}" \
  --namespace "$NAMESPACE" --create-namespace \
  --values "$ARTIFACT_DIR/dev-values.yaml" \
  --values "$DEPLOY_TEMP_DIR/runtime-values.json" \
  --atomic --wait --timeout 10m --history-max 10

# Verify ingress routing and app health, with the configured DEV TLS policy.
check_ingress

# A ready process is not enough: verify ADO and configured namespace reads from the pod.
# Emit only status/counts, never tokens, upstream responses or pipeline log contents.
# shellcheck disable=SC2016
kubectl --namespace "$NAMESPACE" exec deployment/ipaffs-release-explorer -- node --input-type=module -e '
  // A newly created federation can take time to become usable at the token endpoint.
  let response, dashboard;
  for (let attempt = 0; attempt < 6; attempt++) {
    response = await fetch("http://127.0.0.1:4317/api/dashboard", {signal: AbortSignal.timeout(240000)});
    dashboard = await response.json();
    if (dashboard.error?.code !== "workload_identity_unavailable" || attempt === 5) break;
    console.log("Waiting briefly for workload identity token exchange to become available.");
    await new Promise(resolve => setTimeout(resolve, 10000));
  }
  if (!response.ok || dashboard.mode !== "live" || dashboard.error) {
    console.error("ADO read smoke check failed. Verify the managed identity has access to the ADO project and pipelines.");
    process.exit(1);
  }
  const pipelines = dashboard.limits?.pipelines || [];
  // The legacy QA pipeline may have no retained runs after retirement.
  if (!["dev", "create", "release"].every(kind => pipelines.some(p => p.kind === kind && p.count > 0))) {
    console.error("ADO read smoke check failed: expected pipeline history is missing. Check pipeline visibility for the managed identity.");
    process.exit(1);
  }
  const warnings = dashboard.warnings || [];
  if (warnings.some(w => ["environments_unavailable", "environment_history_unavailable"].includes(w.code))) {
    console.error("ADO read smoke check failed: Environment history could not be verified. The identity must be able to read Environments and the Build API.");
    process.exit(1);
  }
  if (dashboard.namespaceChecks?.enabled === false) {
    console.log("Kubernetes namespace checks are explicitly disabled.");
  } else if (dashboard.namespaceChecks?.enabled !== true || dashboard.namespaceChecks.status !== "available" ||
      (dashboard.namespaces || []).some(namespace => !["exists", "terminating", "missing"].includes(namespace.runtime?.status))) {
    console.error("Namespace read smoke check failed. Verify the service-account namespace get permission and API-server connectivity.");
    process.exit(1);
  } else {
    console.log("Kubernetes namespace read smoke check passed.");
  }
  if (warnings.length) console.log(`History coverage has ${warnings.length} warning(s); inspect coverage in the dashboard.`);
  console.log("ADO read smoke check passed; dashboard is live.");
'
echo "Deployed ${repository}@${digest} in namespace ${NAMESPACE}."
echo "Access: https://${INGRESS_HOST}"
