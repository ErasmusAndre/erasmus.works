# Kangaroo Court previews (one per merge request)

Every open merge request into `acceptance` on `gitlab.erasmus.works/erasmusworks/roocourt` gets its own
copy of Kangaroo Court at `https://roocourt-mr-<MR number>.erasmus.works`, with `TEST_CLOCK` on (`/dev` for
scenarios and one-tap logins, `/mail/` for the Mailpit inbox). Merging or closing the MR removes it.

## How it works

- The app's CI (with the CI/CD variable `PREVIEW_DOMAIN=erasmus.works`) builds every MR commit and,
  once its tests pass, publishes `ghcr.io/erasmusandre/roocourt:sha-<short>`. The MR shows a
  "View app" link (GitLab environment `review/mr-<n>`).
- The `roocourt-preview` ApplicationSet (`kubernetes/clusters/homelab/argocd-apps/roocourt-preview/`)
  polls GitLab every 2 minutes through the in-cluster API, using the token in `argocd-gitlab-roocourt`.
  For each open MR it creates the Application `roocourt-mr-<n>`, from `kubernetes/apps/roocourt-preview`
  with the namespace, hostname, `AUTH_URL` and image tag patched in.
- Each preview has its own namespace `app-roocourt-mr-<n>`, a 1Gi CNPG database and Mailpit. Auth
  secret, VAPID keys and feedback topic are shared with the dev copy (`app-kudos-dev`).
- A new push changes the image tag at once. The image only exists a few minutes later, so the new
  pod waits in `ImagePullBackOff` while the old one keeps serving. After 20 minutes without an
  image (a failed MR pipeline) the app turns Degraded and Argo sends the usual ntfy alert.

## Cleanup

- MR merged or closed: the generator drops it, Argo deletes the Application, and the resources
  finalizer deletes everything in it, the namespace included. CNPG's volume goes with it, and
  external-dns deletes the DNS record.
- Uploads go to the shared Garage bucket `roocourt-preview`, which expires objects after 30 days
  (`expireDays` in `kubernetes/infra/garage/buckets.json`). Its CORS allows any origin: uploads
  still need a URL the app signed.
- Images: the `sha-<short>` tags stay on GHCR like the acceptance ones.

Check for leftovers: `kubectl get applications -n argocd | grep roocourt-mr` and
`kubectl get ns | grep app-roocourt-mr` should list only open MRs.

## Access

Cloudflare Access is the only gate (no Authentik SecurityPolicy). `/dev` lets anyone sign in as
any player and reset data, so the hostname must never be reachable around Access.

- Zero Trust → Access → Applications: a self-hosted app for `roocourt-mr-*.erasmus.works` with the
  `Homelab-Admin` policy.
- Zero Trust → Networks → Tunnels → the homelab tunnel → Public Hostnames: a wildcard
  `*.erasmus.works` → `http://homelab-envoy.envoy-gateway-system.svc.cluster.local:80`, so new
  preview hostnames need no dashboard step. It is the last route, so the explicit ones still
  match first. Adding it also created a wildcard DNS record `*.erasmus.works` → the tunnel, so
  unknown subdomains get Envoy's 404, and any new HTTPRoute is public without a dashboard step.
- On the LAN, Envoy at `192.168.20.241` serves any Host header without Access, as for every other
  app behind Access only.

## First setup

1. Bitwarden: `roocourt-preview-s3-secret-access-key` (hex) and `argocd-gitlab-roocourt-token`, a GitLab
   project access token `argocd-kudos-preview` on erasmusworks/roocourt (role Reporter, scope
   `read_api`, expires 2027-12-01: renew it before then):

   ```bash
   ./linux/bws-secrets.sh create roocourt-preview-s3-secret-access-key:hex argocd-gitlab-roocourt-token:prompt
   ```

2. Cloudflare: the Access app and the wildcard tunnel hostname above.
3. The app's GitLab CI/CD variables: add `PREVIEW_DOMAIN=erasmus.works`, and make `REGISTRY_PASSWORD`
   unprotected (MR branches like `ai/*` aren't protected, so they can't read protected variables).
4. Commit; Argo syncs `infra` (bucket, project, token) and the root app (ApplicationSet).

To turn previews off, remove `PREVIEW_DOMAIN` from the app's CI variables (no more MR images) and
the ApplicationSet from `argocd-apps/kustomization.yaml` (deletes every preview).
