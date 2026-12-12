# SubStream acceptance

`https://substream.erasmus.works` runs the `acceptance` branch of `gitlab.erasmus.works/erasmusworks/substream`:
the web app in a browser, and the same build in Expo Go on a phone (`exps://substream.erasmus.works`,
"Enter URL manually"). The app's own `docs/deploy.md` (Expo Go) explains how one image does both.

## How it works

- The app's CI builds every push to `acceptance`, publishes `ghcr.io/erasmusandre/substream-web:sha-<short>`
  and commits the new tag to `kubernetes/apps/substream/app.yaml` here (`deploy-acceptance`).
- `kubernetes/apps/substream` is a static nginx image: no database, no secrets, no state. Only the
  `ghcr-pull` secret, the same `ghcr-pull-token` as Kangaroo Court.

## Access

Public on purpose, with no Cloudflare Access: Expo Go can't sign in through Access. That's safe because the
image holds only the app's own code. The app talks to Fediverse servers straight from the phone, so nothing
of a user's passes through the homelab. The route has the landing page's rate limit (300 requests a minute
per client) and nginx sends `X-Robots-Tag: noindex`.

The hostname needs no Cloudflare dashboard step: the tunnel's wildcard `*.erasmus.works` route sends it to
Envoy, and external-dns creates the proxied DNS record from the HTTPRoute.

## First setup

1. The app's GitLab CI/CD variables: `REGISTRY_IMAGE=ghcr.io/erasmusandre/substream-web`, `REGISTRY_USER`,
   `REGISTRY_PASSWORD` (a GitHub token with `write:packages`), and for the deploy commit `DEPLOY_REPO`
   (this repo's HTTPS URL), `DEPLOY_TOKEN` (write access to it) and
   `ACCEPTANCE_DEPLOY_FILE=kubernetes/apps/substream/app.yaml`.
2. Commit this app, with `app-substream` in the `apps` project's destinations
   (`kubernetes/infra/argocd/project-apps.yaml`), or Argo refuses it. Until the first acceptance build bumps the tag, the pod waits in `ImagePullBackOff` on
   the placeholder `sha-0000000`.
