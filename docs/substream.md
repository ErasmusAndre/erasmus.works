# SubStream acceptance

The `acceptance` branch of `gitlab.erasmus.works/erasmusworks/substream` runs at two addresses:

- `https://acc.substream.social`: the web app in a browser, behind a GitHub login (Cloudflare Access).
- `exps://substream.erasmus.works`: the same build in Expo Go on a phone ("Enter URL manually"). Public.

The app's own `docs/deploy.md` (Expo Go) explains how one image does both.

## How it works

- The app's CI builds every push to `acceptance`, publishes `ghcr.io/erasmusandre/substream-web:sha-<short>`
  and commits the new tag to `kubernetes/apps/substream/app.yaml` here (`deploy-acceptance`).
- `kubernetes/apps/substream` is a static nginx image: no database, no secrets, no state. Only the
  `ghcr-pull` secret, the same `ghcr-pull-token` as Kangaroo Court.

## Access

**`acc.substream.social`** is behind the Access app `SubStream acceptance` with the `Homelab-Admin` policy, so it
needs the same GitHub login as the other admin-only apps. external-dns only manages `erasmus.works`, so three
things are set by hand in Cloudflare: the Access app, the tunnel route to Envoy and the DNS record it creates.
Add the Access app first, so the address is never open.

**`substream.erasmus.works`** is public on purpose, with no Cloudflare Access: Expo Go can't sign in
through Access. That's safe because the image holds only the app's own code. The app talks to Fediverse servers
straight from the phone, so nothing of a user's passes through the homelab but the anonymous test data (below).

Both addresses have the landing page's rate limit (300 requests a minute per client) and nginx sends `X-Robots-Tag: noindex`.

`substream.erasmus.works` needs no Cloudflare dashboard step: the tunnel's wildcard `*.erasmus.works` route sends it to
Envoy, and external-dns creates the proxied DNS record from the HTTPRoute.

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

Public like `substream.erasmus.works`, for the same reason (Access above): the wildcard tunnel route serves the new hostnames
with no dashboard step. Unlike Kangaroo Court's previews, there is no Access app for `substream-mr-*`.

## Test data

Test builds (acceptance, previews, local development) send anonymous test data and problem reports to
`https://substream.social/api/test-data`. What is in it is in the app's SPEC §10.

- **Service:** `kubernetes/apps/substream-social/test-data/server.mjs`, one Node file without packages, run from a
  ConfigMap (`test-data.yaml`) with SQLite on a 1Gi volume. Its tests:
  `node --test kubernetes/apps/substream-social/test-data/server.test.mjs`.
- **Open to send, closed to read:** the app can't hold a secret, so anyone can post (30 requests a minute per
  client, 512 KB each, 500 MB in all). Reading needs `substream-test-data-read-token` from Bitwarden.
- **Kept 30 days, without addresses:** the service never keeps or logs the sender's IP, and fluent-bit leaves
  Envoy's access log lines for this path out of VictoriaLogs (`kubernetes/infra/fluent-bit/values.yaml`). They
  do stay in the Envoy pod's own log until it rotates.
- **No backup**, on purpose: deleted has to mean deleted.
- **Set up once:** `./linux/bws-secrets.sh create substream-test-data-read-token:hex`. The DNS record and tunnel
  route are the landing page's.

## First setup

1. The app's GitLab CI/CD variables: `REGISTRY_IMAGE=ghcr.io/erasmusandre/substream-web`, `REGISTRY_USER`,
   `REGISTRY_PASSWORD` (a GitHub token with `write:packages`), and for the deploy commit `DEPLOY_REPO`
   (this repo's HTTPS URL), `DEPLOY_TOKEN` (write access to it) and
   `ACCEPTANCE_DEPLOY_FILE=kubernetes/apps/substream/app.yaml`.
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
