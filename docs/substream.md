# SubStream acceptance

`https://acc.substream.social` runs the `acceptance` branch of `gitlab.erasmus.works/erasmusworks/substream`:
the web app in a browser, and the same build in Expo Go on a phone (`exps://acc.substream.social`,
"Enter URL manually"). The app's own `docs/deploy.md` (Expo Go) explains how one image does both.

The live site is `https://substream.social`: the same image, run by `kubernetes/apps/substream-social/web.yaml`, in
front of our own PieFed server (`docs/piefed.md`). Each merge of the app's
`acceptance` into `main` puts that commit's image live: its CI commits the tag to `web.yaml` (`deploy-live`).

## How it works

- The app's CI builds every push to `acceptance`, publishes `ghcr.io/erasmusandre/substream-web:sha-<short>`
  and commits the new tag to `kubernetes/apps/substream/app.yaml` here (`deploy-acceptance`).
- `kubernetes/apps/substream` is a static nginx image: no database, no secrets, no state. Only the
  `ghcr-pull` secret, the same `ghcr-pull-token` as Kangaroo Court.

## Access

Public on purpose: Expo Go can't sign in through Cloudflare Access. That's safe because the image holds only the
app's own code. The app talks to Fediverse servers straight from the phone, so nothing of a user's passes through
the homelab but the anonymous test data and synced settings (below). The route has the landing page's rate limit (300 requests a
minute per client) and nginx sends `X-Robots-Tag: noindex`.

external-dns only manages `erasmus.works`, so three things are set by hand in Cloudflare: the tunnel route to
Envoy, the DNS record, and the Access app `SubStream acceptance`. That app has the `Bypass` policy, which lets
everyone in, next to `Homelab-Admin` with GitHub as the only login. To put acceptance behind the GitHub login,
remove `Bypass` from it; Expo Go then stops working.

## Previews (one per merge request)

Every open merge request into `acceptance` gets its own copy at `https://substream-mr-<MR number>.erasmus.works`
(Expo Go: `exps://substream-mr-<MR number>.erasmus.works`). Merging or closing the MR removes it.

- The app's CI (with `PREVIEW_DOMAIN=erasmus.works`) builds every MR commit and, once its tests pass, publishes
  `ghcr.io/erasmusandre/substream-web:sha-<short>`. The MR shows a "View app" link (environment `review/mr-<n>`).
- The `substream-preview` ApplicationSet (`kubernetes/clusters/homelab/argocd-apps/substream-preview/`) polls
  GitLab every 2 minutes through the in-cluster API, with the token in `argocd-gitlab-substream`. For each open
  MR it creates the Application `substream-mr-<n>` from `kubernetes/apps/substream-preview`: the acceptance app
  in the namespace `app-substream-mr-<n>`, with the hostname and image tag patched in.
- A new push changes the image tag at once; the image exists a few minutes later, so the new pod waits in
  `ImagePullBackOff` while the old one keeps serving, and turns Degraded (ntfy alert) after 20 minutes without one.
- Merged or closed: the generator drops it, the resources finalizer deletes the namespace, and external-dns the
  DNS record. Check for leftovers: `kubectl get ns | grep app-substream-mr` should list only open MRs.

Public like acceptance, for the same reason (Access above). The tunnel's wildcard `*.erasmus.works` route serves
the new hostnames with no dashboard step, and external-dns adds the DNS record.
Unlike Kangaroo Court's previews, there is no Access app for `substream-mr-*`.

## Test data

Test builds (acceptance, previews, local development) send anonymous test data and problem reports to
`https://substream.social/api/test-data`. What is in it is in the app's SPEC §10.

- **Service:** `kubernetes/apps/substream-social/test-data/server.mjs`, one Node file without packages, run from a
  ConfigMap (`test-data.yaml`) with SQLite on a 1Gi volume. Its tests:
  `node --test kubernetes/apps/substream-social/test-data/server.test.mjs`.
- **Open to send, closed to read:** the app can't hold a secret, so anyone can post (30 requests a minute per
  client, 512 KB each, 500 MB in all). Reading needs `substream-test-data-read-token` from Bitwarden.
- **Problem reports become issues at once:** the service starts the app's `report-issues` job through GitLab's trigger
  API, at most once a minute (the app's `docs/deploy.md`, Problem reports as issues). Its trigger token,
  `report-issues: the test data service` in the app's GitLab project, is `substream-report-issues-trigger-token` in
  Bitwarden. It can only start pipelines, but they run with its maker's access.
- **Kept 30 days, without addresses:** the service never keeps or logs the sender's IP, and fluent-bit leaves
  Envoy's access log lines for this path out of VictoriaLogs (`kubernetes/infra/fluent-bit/values.yaml`). They
  do stay in the Envoy pod's own log until it rotates.
- **No backup**, on purpose: deleted has to mean deleted.
- **Set up once:** `./linux/bws-secrets.sh create substream-test-data-read-token:hex`. The DNS record and tunnel
  route are the landing page's.

## Sync

Signed-in users' settings, muted words and For you tuning, the same on all their devices (the app's SPEC §6.5), at
`https://substream.social/api/sync`.

- **Service:** `kubernetes/apps/substream-social/sync/server.mjs`, run like the test data service (`sync.yaml`),
  with SQLite on a 1Gi volume. It is a copy of `docker/sync/server.mjs` in the app's repo, which has its tests:
  change it there, then copy it here.
- **No accounts:** who has a copy's random id can read and change it. 120 requests a minute and 50 new copies a
  day per client; 50,000 copies in all.
- **Without addresses:** counted in memory only, and left out of VictoriaLogs like test data's.
- **No backup**, on purpose: deleted has to mean deleted. If the volume is lost, devices make their copies again.

## Phone check

Says whether a request comes from the real SubStream app on a real Android phone, at
`https://substream.social/api/phone-check`, and passes the sign-ups of those that do on to PieFed: the Android app signs
up on `substream.social` only this way. It sees passwords, so it never logs what it is sent.

- **Service:** `kubernetes/apps/substream-social/phone-check/`, run like the sync service (`phone-check.yaml`).
  Copies of `server.mjs`, `accounts.mjs` and `attestation.mjs` from `docker/signup/` in the app's repo, which has their
  tests: change them there, then copy them here.
- **Limits:** 2 accounts a day and 5 in 30 days per phone, and none for a phone with a banned account.
- **To ban a phone,** ban its account in PieFed; lifting the ban lifts it for the phone too. PieFed's **Show moderation
  actions publicly** (Admin → Misc) has to be on: once an account is deleted, only the mod log tells an admin's ban from
  someone deleting their own. It counts for bans made while it was on.
- **Keeps** hashes only, in SQLite on a volume, with a key from Bitwarden (`substream-signup-key`): never change the key.
- **No backup**, on purpose: deleted has to mean deleted. If the volume is lost, banned phones can sign up again.
- **Reaches PieFed inside the cluster;** PieFed's `networkpolicy.yaml` lets it in. The proxy refuses PieFed's own register
  page and API to everyone else (`kubernetes/apps/piefed/httproute.yaml`).
- **`APPS`** has the fingerprints of the app's signing keys, the same as GitLab's `ANDROID_CERT_SHA256`.
- **Reads Google's and GrapheneOS's lists** from the internet; until it has them it answers 503.
- **Without addresses or phone ids** in its log; its path is left out of VictoriaLogs like test data's. 30 requests a
  minute per client.
- **See what a phone said:** `kubectl logs -n app-substream-social deploy/substream-phone-check`.

## First setup

1. The app's GitLab CI/CD variables: `REGISTRY_IMAGE=ghcr.io/erasmusandre/substream-web`, `REGISTRY_USER`,
   `REGISTRY_PASSWORD` (a GitHub token with `write:packages`), and for the deploy commit `DEPLOY_REPO`
   (this repo's HTTPS URL), `DEPLOY_TOKEN` (write access to it) and
   `ACCEPTANCE_DEPLOY_FILE=kubernetes/apps/substream/app.yaml` and
   `LIVE_DEPLOY_FILE=kubernetes/apps/substream-social/web.yaml`.
2. Commit this app, with `app-substream` in the `apps` project's destinations
   (`kubernetes/infra/argocd/project-apps.yaml`), or Argo refuses it. Until the first acceptance build bumps the tag, the pod waits in `ImagePullBackOff` on
   the placeholder `sha-0000000`.
3. Previews: a GitLab project access token `argocd-substream-preview` on erasmusworks/substream (role Reporter,
   scope `read_api`, at most a year: renew it before it expires) in Bitwarden as `argocd-gitlab-substream-token`
   (`./linux/bws-secrets.sh create argocd-gitlab-substream-token:prompt`), `app-substream-mr-*` in the `apps`
   project's destinations, and the app's CI/CD variable `PREVIEW_DOMAIN=erasmus.works`. `REGISTRY_PASSWORD`
   must stay unprotected: MR branches like `ai/*` can't read protected variables.
4. The laptop runner (`linux/gitlab-runner`), for agent runs and any other job: `erasmusworks/substream.git` in
   the bypass paths of the Access app `gitlab.erasmus.works API` (`docs/gitlab.md`), or its clone ends on the
   Access login page, then enable the runner for the project (Settings → CI/CD → Runners; unlock it first).
