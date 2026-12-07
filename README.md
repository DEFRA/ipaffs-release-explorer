# IPAFFS Release Explorer

A read-only Node app that reconstructs release history from **existing**
ADO run summaries, timelines, selected logs and Environment records. In AKS it also
checks whether the recorded DEV namespaces still exist. It needs no changes to
the source pipelines, database or GitHub API access.

This standalone repository owns the app, its container, the ADO pipeline and its
Helm chart. The new pipeline deploys this app only; existing IPAFFS pipelines
remain its read-only data sources. See [DEV deployment](deploy/README.md) for setup.

## Try it locally

Requirements: Node 24+ and the Azure CLI, signed into an account with read access
to your ADO project.

Copy `.env.example` to `.env` and replace the example organisation, project and
four pipeline IDs with your values. The example IDs are synthetic. Actual
environment configuration stays outside this public repository.

```sh
npm ci
az login
npm start
```

Open <http://127.0.0.1:4317>. If you already have a working Azure CLI session,
skip the login step. Tokens stay in server memory and are never returned to the
browser. History and namespace requests are read-only; there are no queue, deploy,
approve, tag, configuration-write or other mutation routes.

The page initially reads live ADO data. A connection problem stays an error;
sample data is available only through the explicit **Explore sample data** action.
No live log files or credentials are saved in the application directory.

## Release calendar

Set `RELEASE_CALENDAR_ID` to the group calendar ID from the `src` parameter of
a Google Calendar embed link. **Release calendar** then opens a calendar in UK
local time, with an option to open it directly in Google Calendar. Google applies
the calendar's existing sharing settings. For DEV, set the variable in
[`ReleaseExplorerDEV`](deploy/README.md#release-calendar).

For a calendar with a public iCalendar feed, Release Explorer shows planned
PRE and PRD dates on the latest pending patch in each release series. Use
titles such as `4.2 - Release -> PRE` for a series plan or
`4.2.1 - Release -> PRD` for a plan for the specific latest patch.

When a newer patch catches up to an older patch's recorded deployment
progress, Release Explorer labels the older patch's remaining pending
promotions as superseded. Calendar plans and supersession appear alongside
the recorded Azure DevOps deployment status. The MCP `list_releases` tool
returns both signals.

## Read-only MCP

Release Explorer serves MCP over Streamable HTTP at `/mcp` by default. Select
**MCP setup** beside **Refresh** to copy the URL for the current instance. Point a
native MCP client at `http://127.0.0.1:4317/mcp` locally or at `/mcp` on the
existing internal DEV HTTPS ingress. The endpoint uses the same network boundary
and allowed hosts as the dashboard, accepts POST and rejects browser-origin requests.

To require bearer authentication on `/mcp`, set `RELEASE_EXPLORER_MCP_TOKEN`
on the server and configure the client to send `Authorization: Bearer <token>`
on each request. Generate an independent random token, for example with
`node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`.
For DEV, set the token through a [Kubernetes Secret reference](deploy/README.md#read-only-mcp).

- `get_environment_status` shows the last successful application deployment,
  the latest attempt, latest environment QA and last recorded infrastructure
  success. Pass `environment` to select DEV, TST, PRE or PRD.
- `list_releases` shows application release candidates by default. Set
  `kind` to `previous` for releases with a recorded successful PRD deployment.
  Optional `version`, `limit` and `offset` parameters filter or page the results.

Both tools share the dashboard cache and return the scan time and deployment
history coverage. The data describes recorded pipeline evidence. Runtime
health and revision-verified environment QA are outside this evidence.

## Data loading and refresh

The browser requests dashboard JSON from the Node server. The server reads ADO,
interprets the pipeline evidence, checks recorded DEV namespace names when enabled,
and holds credentials and cached responses in memory. The browser renders those
results; it does not contact ADO or Kubernetes or receive credentials.

Live data refreshes automatically every 3 minutes while the page is visible.
Automatic refresh pauses in a hidden tab and catches up when the page becomes
visible if a refresh is due. Requests do not overlap. Sample data does not
refresh automatically.

Automatic refresh uses the normal dashboard endpoint and its 90-second server
cache. The **Refresh** button remains available to request a new scan immediately.
Individual run evidence is accessible through environment and candidate details.

## Releases

The **Releases** tab keeps current **Release candidates** at the top, grouped by
major/minor version. **Previous releases** below shows release identities with a
recorded successful PRD deployment; those identities no longer appear among the
candidates. The latest recorded PRD version is marked in the history.

Previous releases come directly from tagged release-run deployment evidence, so
they do not depend on retained Create Release logs. Each row shows the latest
successful deployment completion time in DEV/TST/PRE/PRD. Select an environment
to inspect all successful deployments present in the loaded timelines, including
redeployments, their original run requesters and ADO links. DEV matches the
manifest commit in a recorded namespace; it does not establish deployment of the
release tag itself.

Candidate progress includes GitHub **Compare** links beneath the environment
progress. Environments with the same baseline share one link; different baselines
have separate links. Each compares the last successful deployment from a
**different major/minor series** with the candidate's full
`major.minor.patch` tag in `DEFRA/ipaffs-manifest`. For example, an environment
last deployed at `26.2.9` links to a comparison against
candidate `26.3.0`; later `26.3.x` deployments are skipped when selecting the base.
Each patch keeps its own comparison when a series is expanded.
The latest failed or pending attempt never replaces the successful baseline;
rollback deployments follow deployment order rather than version order.

DEV uses its canonical `dev` namespace. A branch build can provide a tag baseline
only when its exact manifest commit maps to one recorded release tag. Missing or
ambiguous identities and tags observed at conflicting commits show an explanation
in the environment details instead of a link. If no different-series deployment
is retained, the comparison is unavailable. These links use retained ADO evidence;
they do not verify current GitHub tags or the running workload and need no GitHub
API access. GitHub's
[tag comparison view](https://docs.github.com/en/pull-requests/how-tos/commit-changes/comparing-commits#comparing-tags)
opens in a new tab, with the deployed tag as the base.
Links use GitHub's canonical `compare/<base-tag>...<candidate-tag>` URL, for
example `compare/26.3.1...26.4.1`, so the comparison stays tied to the recorded
versions rather than the moving release branches.

History is ordered by the latest successful PRD completion, so an older version
redeployed later appears first. A tag at different commits remains separate.
Successful deployments remain recorded even if their parent pipeline was later
failed, canceled or abandoned. Failed attempts are kept separate from successful
deployment dates. Missing timestamps and unavailable environment history remain
explicit; no queue or whole-pipeline finish time is substituted.

This is bounded deployment history from the scanned runs, not continuous runtime
observation or a complete audit archive. Deleted runs and older retry timelines
that ADO no longer returns cannot be reconstructed. No new API calls, database,
permissions or pipeline changes are needed for this view.

## Infrastructure

The **Overview** cards show the latest recorded successful infrastructure version
for each environment, with an Azure DevOps link and a completion time when recorded.
TST, PRE and PRD show the last successful tagged promotion. DEV shows the `main`
commit from the latest verified full infrastructure apply in the scan.

The **Infrastructure** tab tracks `ipaffs-infra` releases separately from
application releases. It shows retained tag runs such as `1` and `1.1`, grouped
by exact tag and commit. TST, PRE and PRD show the latest attempt, including
approval waits, and retain earlier successful completion evidence. The summary
shows each environment's most recent recorded tagged success. Links open the
source evidence in Azure DevOps.

DEV runs from `main`. Its column shows apply evidence for the exact commit behind
the tag when that evidence is retained. Preview pipelines do not supply deployment
status. A tag appears once its release pipeline run is visible in Azure DevOps.
The scan uses the configured run limit per pipeline, so missing evidence can
reflect retention or read access. The tab reports pipeline activity and does not
check the live infrastructure version.

The app discovers `Infrastructure Release Pipeline` in `Infrastructure/Releasing`
and `infrastructure` in `Infrastructure` with its existing read-only Azure DevOps
connection. The connection needs to be able to view both pipelines and their runs.

## What existing data can tell us

| Information | Existing evidence | Limit |
| --- | --- | --- |
| Last recorded deployment in TST/PRE/PRD | Per-environment deployment jobs/stages in the release timeline | A successful pipeline operation is not live cluster health. |
| DEV namespaces deployed by these pipelines | The namespace resolver's `Using namespace:` log line | Deleted or expired logs leave the namespace unknown; this is not a live inventory of namespaces. |
| Current DEV namespace existence | Optional read-only Kubernetes API lookup of each recorded name | Existence is not workload health; a missing namespace does not reveal when or why it was deleted. |
| DEV application launch links | Existing namespace access URL summaries in successful publishing task logs | Only recorded URLs are shown; their availability is not checked. |
| Release candidates and effective manifest commit | Successful Create Release task logs | Tags absent from retained pipeline history cannot be enumerated without another source. |
| Previous releases and deployment dates | Successful PRD deployment, source tag and manifest commit, plus matching per-environment timelines | Limited to retained scanned runs and attempts; missing dates are not inferred. |
| Approvals and progress | Native stage results, including incomplete release runs | Overall run status is not the result of every environment. |
| Delivery metrics | Deployment stage outcomes and successful Create Release task logs | Pipeline outcomes only; incidents and commit times are not observed. |
| Linked QA result | QA run on `refs/heads/main` associated with a deployment through an ADO completion trigger or a retained QA queue log | The exact manifest revision tested remains unknown. |
| Latest environment tests | Latest run on `refs/heads/main` by queue time, drawn from the fixed DEV/TST pipelines (including scheduled and manual runs) and linked runs | Environment results do not establish which release or manifest revision was tested. |
| Failures and reruns | Timeline outcomes and attempts | Older attempts may not be retained; uncertainty is shown rather than guessed. |

Each result includes an ADO link for inspection. The dashboard keeps the last
successful recorded deployment separate from the latest attempt. An older
version deployed later (rollback) can be the last success. No claim is made that
a prior version still runs after a failed deployment or an out-of-band change.

Each DEV namespace shows its **Creator**: the person who queued the manual
pipeline run that first created the current namespace. Attribution requires an
exact successful namespace-creation message in a retained pipeline log, matched
to the current namespace's creation time from Kubernetes. A later deployment or
the oldest retained deployment does not establish who created the namespace.
Namespace details include the creation date, source run and supporting evidence.

The scan covers at most the latest 100 runs per pipeline. Missing creation logs
or identity fields, ambiguous evidence, stage retries and automatic runs show
**Not recorded**. A deleted and recreated namespace must match its current
creation metadata; an earlier namespace with the same name is not attributed to
the new one. Commit authors and the identity on whose behalf a run was queued
are not substitutes for the creating run's requester. Only display names are
returned, without extra identity fields.

Deployment and run details retain their own **Run trigger**, requester and, when
different, the identity on whose behalf the run was queued. That requester
identifies the original queue action; for a stage retry, ADO's build summary
does not establish who initiated the retry. The app uses the existing
[Build API requester fields](https://learn.microsoft.com/en-us/rest/api/azure/devops/build/builds/get?view=azure-devops-rest-7.1)
and read-only namespace checks, with no extra permissions or pipeline changes.

DEV namespace existence checks are enabled by the Helm chart. The server checks
only namespace names reconstructed from ADO, using the Kubernetes API in its own
DEV cluster. A successful read shows that the namespace exists; a deletion
timestamp shows that it is terminating; a `404` shows that it is currently
missing. API permission, authentication, connectivity or certificate failures
leave the state unknown. The DEV namespace list shows only namespaces confirmed
to exist; terminating, missing and unknown namespaces are hidden, including when
cluster checks are disabled. The server retains recorded deployment history.
The check does not inspect pods, application health or the version currently
running, and does not discover namespaces absent from the scanned ADO history.

The check time is shown separately from deployment dates. Namespace results use
the dashboard cache and refresh schedule above. A missing name alone cannot prove
that a branch-inferred namespace ever existed, or distinguish a recreated
namespace from the original. Local runs default to disabled; enabling
`K8S_NAMESPACE_CHECK_ENABLED=true` requires the in-cluster API token and CA files.
It does not use the local kubeconfig or Azure CLI Kubernetes credentials. See the
[deployment guide](deploy/README.md#namespace-existence-checks) for the read grant.

DEV runs without a reliable namespace mapping are silently omitted from the
namespace list. For mapped namespaces, **Open B2C** and **Open B2B** use the
recorded notifications URLs, falling back to recorded base URLs when necessary.
Namespace details show all recorded URLs and the source pipeline run and date.
The most recent successful URL publication is retained even when a newer run
does not publish URLs. A namespace without a matching summary shows **No URLs
recorded**; hostnames are never guessed. Both the older **Publish namespace access
URLs** task and the newer **Generate namespace URLs** task are supported.

For canonical `dev`, set both `DEV_B2C_URL` and `DEV_B2B_URL` when its frontend
addresses differ from the recorded AKS proxy addresses. Those exact configured
URLs replace the canonical namespace's recorded launch links and are labelled
as configuration, without a pipeline source date. No notification path is
added. Branch and release namespaces still use their recorded URLs. With both
settings absent, all namespaces use the existing log-based behavior. For AKS,
keep the real URLs in the `ReleaseExplorerDEV` variable group; Helm injects
them at deployment time.

Launch links must come from a successful DEV publishing task and job, match the
mapped namespace, and use HTTPS without embedded credentials, query strings or
fragments. The server reads the existing ADO logs only; it does not contact the
application URLs or retrieve the ADO summary web page. Links open in a new tab.

Runs that failed request validation before execution do not produce missing-history
warnings or inferred DEV namespaces. This requires a completed, failed run with
an explicit ADO validation error and a successfully retrieved empty timeline.
The failed run remains available through its evidence link. Failed runs with
deployment records still contribute their actual results; missing history or
access failures continue to produce warnings.

Environment cards show **Latest tests** independently of the last recorded
deployment. The newest queued run wins, including failed, canceled and active
runs; an older passing result does not replace it. The cards show the run's
finish date and time with the browser's timezone. Active runs show a labelled
start or queue time; missing dates and unavailable history remain explicit.
Published summaries are read for the latest environment runs and for existing
deployment links, with each run fetched once per snapshot.

Release, deployment and DEV namespace details retain only their established
deployment-linked tests. Scheduled or manual runs and their selected resource
names do not prove which release was tested, and do not replace those historical
links. Environment pipeline identities use the configured DEV/TST overrides or
exact-name discovery described in the deployment guide.

For a linked QA run that ADO reports as not found, the app reads the current
project retention policy through the Build API. If retained QA timestamps are
older than the applicable period and the scan contains enough newer successful
QA runs to exceed the recent-run protection, it shows **Past retention window**.
When only the queue date survives, it shows **Likely past retention window** and
labels the age as an estimate. The retention label and explanation appear beside
the linked QA run in the deployment/run details, without a page-wide notice.
They do not invent a test result or claim to know why the run was removed.

The policy is read once per affected snapshot and refreshed with the dashboard;
no retention periods are hard-coded. Missing policy access, insufficient history,
explicit retention exceptions, and permission or connection failures leave the
result unknown. The minimum-run check follows GitHub-backed pipeline retention.

Environment histories may also contain unrelated infrastructure deployments.
The app uses the configured IPAFFS pipeline identities and their timelines,
without treating a Grafana or other infrastructure deployment as an application
release.

## Candidate progress

Each release candidate shows its progress through DEV, TST, PRE and PRD. The
latest patch is visible while a release series is collapsed; expanding the
series shows progress for every recorded patch. Select an environment to inspect
the matching deployment or approval evidence.

TST/PRE/PRD require both the candidate's exact Git tag and manifest commit to
match a release run. Two tags pointing at the same commit do not inherit each
other's progress. DEV deployments use branch sources, so DEV matches the exact
manifest commit and a recorded namespace; its label is **Commit deployed**.

Progress distinguishes completed deployments, active deployments, approvals,
failures and missing evidence. A later failed attempt does not erase an earlier
successful deployment from the details. **No record** means none was found in
the bounded history scan, not that the candidate has never been deployed.

Abandoned and canceled runs are ignored when reading candidate creation logs
and calculating candidate progress. A candidate is hidden when every matching
release run in
the scan is abandoned. A new tag with no deployment run yet, or a candidate
with an active, successful or failed non-abandoned attempt, stays visible.
Matching uses the exact tag and commit, so abandoning another tag or revision
does not hide the candidate. Canceled runs and their actual deployment history
remain available in the environment overview and its evidence details.

If a release was created with the wrong name, abandon its Create Release run
in ADO to exclude that run's candidate evidence. The app does not guess that a
syntactically valid version is a mistake because it looks unusual or has not
yet been deployed.

ADO can mark a completed run **Abandoned** while retaining its original
successful execution result. Build list and individual-build requests use
`7.2-preview.8`, which exposes the `abandoned` status with managed identity
authentication. That status takes precedence over the original result for
candidate filtering and run display. It is re-read with each history refresh.
The app reads API responses only; it does not fetch authenticated ADO web pages.

This Build summary API version is a preview contract. If a required Build
history request fails, the refresh reports an error instead of silently
falling back to an older API version that may omit abandonment. Timeline, log
and Environment requests retain their existing API versions. Missing deployment
history alone does not hide a candidate.

## Delivery metrics

The **Delivery** tab shows four DORA-style measures for the last 30 or 90
days. They are reconstructed from the same scanned runs as the rest of the
dashboard, so they describe pipeline outcomes rather than production incidents.

| Measure | Definition |
| --- | --- |
| Deployment frequency | Successful PRD deployment stage attempts, including redeployments, with distinct release versions and a weekly rate |
| Lead time | Median time from a successful Create Release tag-creation log to the first successful PRD deployment of that exact tag and commit |
| Deployment failure rate | Failed PRD stage attempts as a share of failed and successful attempts; canceled attempts are excluded |
| Time to restore | Median time from the first failed PRD attempt to the next successful PRD deployment of any version |

Each stage attempt counts once, however many DeployChart jobs it has; any failed
job fails the attempt. Consecutive failures form one interruption. A successful
PRD deployment of a lower version than the previous success is listed as a
rollback. A table compares the four canonical namespaces, so DEV branch
namespaces are excluded. Release lead-time, failure and rollback rows link to
the ADO runs behind each date.

Commit times would need GitHub access, so lead time starts at tag creation.
A release without retained creation evidence, or one deployed before its
recorded creation time, is counted as **not recorded** rather than estimated.
When the earliest scanned release run is inside the selected period, the tab
states how many days the history actually covers and calculates the weekly rate
over those days only. Runs outside the scan limit and deleted runs are not counted.

## Secret and certificate report health

Each canonical environment card shows a **Secrets & certificates** indicator from
the daily report's `secret-expiry-all/report.json` artifact. The indicator uses the
worst expiry colour among that environment's rows: green above 60 days, amber from
30 through 60 days or when expiry cannot be read, and red below 30 days, including
already expired credentials. These bands match the report and are independent of
its configurable warning window. Certificate fingerprint warnings are shown
separately from expiry colours.

**Last updated** is the time that environment was checked, rather than the time
the dashboard refreshed or the combined report was generated. **View report** opens
the corresponding run's Extensions tab in Azure DevOps. Incomplete and unavailable
reports are labelled explicitly; results older than 48 hours are marked stale and
cannot show a healthy green indicator. A failed reporting run can still provide
usable results, because expiry findings and collection failures are distinct.

This is report evidence for DEV, TST, PRE and PRD's canonical namespaces. It does
not establish current endpoint health, expiry of other certificate copies or the
health of DEV branch namespaces or historical releases. No secret values are
retrieved or sent to the browser.

The app discovers `Report OAuth Secret Expiry` by exact name across folders.
Set optional `ADO_SECRET_EXPIRY_PIPELINE_ID` to pin its identity if the pipeline is
renamed or its display name is ambiguous. The Helm value is
`ado.pipelines.secretExpiry`; no override is required for existing deployments.

## Configuration and scope

The server requires an explicit organisation, project and four pipeline IDs:

- `ADO_ORGANIZATION` and `ADO_PROJECT`
- `ADO_DEV_PIPELINE_ID`
- `ADO_CREATE_RELEASE_PIPELINE_ID`
- `ADO_RELEASE_PIPELINE_ID`
- `ADO_QA_PIPELINE_ID`

Copy `.env.example` to `.env` to configure these values, the port or scan
size. The default reads up to 100 recent runs **per pipeline**, plus explicitly
linked QA runs. The UI states its scan limit; it does not claim to represent all
retained history. Set `ADO_RUNS_PER_PIPELINE` between 1 and 100 to adjust the scan size.
Responses are cached in memory for 90 seconds; Refresh requests a new scan.

Authentication preference is `ADO_PAT`, then `ADO_BEARER_TOKEN`, then AKS workload
identity when configured, otherwise the existing Azure CLI session. Supply secrets only through the local environment
or an ignored `.env` file. A read-only credential limits access independently of
the app's GET-only implementation. The PAT needs Build read and Environment read
access; if Environment history is unavailable, timeline results remain usable.

Workload identity exchanges the AKS projected service-account token with Microsoft
Entra for an ADO access token. This authentication exchange is an outbound POST;
ADO history requests remain GET-only. Tokens are renewed and held in memory, and
the projected token file is reread on renewal. Incomplete or failing workload
identity configuration does not fall back to a different account.

The local server binds to `127.0.0.1`; the container binds to `0.0.0.0`. Requests
must match an explicit `ALLOWED_HOSTS` list (hostnames including any port). The
chart supplies local and service DNS addresses and the configured ingress hostname.
This host check is not user authentication. DEV uses the existing internal NGINX
ingress and supports a dedicated Key Vault certificate for the configured HTTPS URL.
Users open the dashboard from
the DEV network; port forwarding is optional for diagnostics. Access relies on that
network boundary: anyone who can reach the URL can view the dashboard. There is no
separate app sign-in, and the app's managed identity only authenticates its ADO calls.

## Container option

The included container uses a runtime-supplied token; it does not contain Azure
CLI credentials. To try it with an existing read-only `ADO_PAT` environment value:

```sh
docker build -t ipaffs-release-explorer .
docker run --rm -p 127.0.0.1:4317:4317 --env-file .env --env ADO_PAT ipaffs-release-explorer
```

The image runs as the non-root `node` user. The Helm deployment also uses a
read-only root filesystem, resource limits and process health probes. It needs no
persistent volume or database. The container contains no Azure CLI or credentials;
the AKS workload identity webhook supplies its runtime identity.

The [pipeline](pipeline.yaml) runs tests, validates the chart, and builds and
smoke-tests a Linux/amd64 image for PRs targeting `main`, including draft PRs.
PR checks run on an isolated Microsoft-hosted agent with synthetic configuration.
After a merge or push to `main`, the pipeline repeats validation, pushes an image
to DEV ACR and deploys its digest into the dedicated `ipaffs-release-explorer`
namespace. Azure configuration and deployment stages are included only for `main`
runs. Each DEV deployment creates or updates the app identity and AKS federation,
then passes its IDs directly to Helm. ADO enrollment is a separate one-off step
described in the
[deployment guide](deploy/README.md).

## Tests

```sh
npm ci
npm test
```

The full suite also needs Bash and jq for the identity provisioning checks, which
use a stub Azure CLI and make no cloud calls. Tests cover interpretation of pipeline evidence, false-success cases, read-only
HTTP and MCP behaviour, host validation, workload token exchange/rotation, credential redaction and pagination.

## API references

- [ADO builds and source refs](https://learn.microsoft.com/en-us/rest/api/azure/devops/build/builds/list?view=azure-devops-rest-7.1)
- [Timeline results and attempts](https://learn.microsoft.com/en-us/rest/api/azure/devops/build/timeline/get?view=azure-devops-rest-7.1)
- [Project retention settings](https://learn.microsoft.com/en-us/rest/api/azure/devops/build/retention/get?view=azure-devops-rest-7.1)
- [Environment deployment records](https://learn.microsoft.com/en-us/rest/api/azure/devops/distributedtask/environmentdeployment-records/list?view=azure-devops-rest-7.1)
- [Azure CLI Entra tokens for ADO](https://learn.microsoft.com/en-us/azure/devops/cli/entra-tokens?view=azure-devops)
- [ADO service principals and managed identities](https://learn.microsoft.com/en-us/azure/devops/integrate/get-started/authentication/service-principal-managed-identity?view=azure-devops)
- [AKS workload identity setup](https://learn.microsoft.com/en-us/azure/aks/workload-identity-deploy-cluster)
