# Kubernetes Inventory

Short reference for what is deployed in this repo.

## Apps

| App | Type | Database | Volume Backup | Database Backup | Prometheus | SSO | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `docmost` | Plain manifests | CNPG | VolSync | CNPG | Yes | No |  |
| `euro-office` | Plain manifests | Bundled | None | None | No | No | Nextcloud Office backend; state is disposable |
| `gitlab` | Plain manifests | CNPG | VolSync | CNPG | No | No | Omnibus image tuned for low memory; SSH on MetalLB `192.168.20.243`; see `docs/gitlab.md` |
| `homepage` | Plain manifests | N/A | N/A | N/A | N/A | N/A |  |
| `immich` | Helm based | CNPG | None | CNPG | Yes | Yes | Media stored on NAS |
| `kudos` | Plain manifests | CNPG | None | CNPG | No | Cloudflare Access (admin pages only) | Kangaroo Court at `play.roocourt.com` (old `kudos.erasmus.works` redirects); private GHCR image; uploads go to Garage via `s3.erasmus.works/kudos`; the Access app `Kangaroo Court admin (play.roocourt.com/admin)` (`Homelab-Admin` policy, GitHub login only, set in the Zero Trust dashboard) guards `/admin`, `/admin/*` and `/api/admin/*`, and the rest of the game stays public |
| `kudos-dev` | Plain manifests | CNPG | None | None | No | Yes | Acceptance at `roocourt.erasmus.works`: disposable test copy of Kangaroo Court (`TEST_CLOCK`, `/dev`); email caught by Mailpit at `/mail` |
| `roocourt-preview` | ApplicationSet + Kustomize | CNPG | None | None | No | Cloudflare Access | One disposable Kangaroo Court per open MR at `roocourt-mr-<n>.erasmus.works`, removed on merge/close; see `docs/roocourt-preview.md` |
| `nextcloud` | Helm based | CNPG | VolSync | CNPG | Yes | Yes |  |
| `nta-collector` | Plain manifests | N/A | None | N/A | No | No | Dublin bus GTFS-R collector; public image from a friend's repo (`ghcr.io/riansmuts/nta-collector`); raw data on NAS, no backup by design |
| `ntfy` | Plain manifests | SQLite | VolSync | N/A | No | No | Push notifications; built-in auth, deny-all by default |
| `piefed` | Plain manifests | CNPG | VolSync | CNPG | No | No | Fediverse server behind `substream.social`; its own website is `piefed.substream.social`; community image (`ghcr.io/dockur/piefed`); DNS and tunnel route set by hand in Cloudflare; see `docs/piefed.md` |
| `roocourt` | Plain manifests | N/A | N/A | N/A | N/A | N/A | `roocourt.com`: just the Kangaroo Court logo, linking to `play.roocourt.com`; roocourt.com DNS and tunnel routes are set by hand in Cloudflare, not by external-dns |
| `substream` | Plain manifests | N/A | N/A | N/A | No | No | SubStream acceptance at `acc.substream.social`: static nginx image (web app + Expo Go bundle), public on purpose; DNS, tunnel route and Access app set by hand in Cloudflare; private GHCR image; see `docs/substream.md` |
| `substream-social` | Plain manifests | Bundled | None | None | No | No | `substream.social`: the live SubStream web app (PieFed takes its own paths on this host, see `docs/piefed.md`), the privacy and terms pages, and the test data service at `/api/test-data` (SQLite, 30 days, no backup by design; see `docs/substream.md`); substream.social DNS and tunnel routes are set by hand in Cloudflare, not by external-dns |

## Infra

| Component | Type | Prometheus | SSO | Notes |
| --- | --- | --- | --- | --- |
| `argocd` | Helm based | Yes | Yes |  |
| `authentik` | Helm based | Yes | N/A | SSO provider; Database Backups (CNPG) |
| `blocky` | Plain manifests | Yes | N/A | LAN DNS and ad-blocker; MetalLB IP `192.168.20.242` port 53 |
| `cloudnative-pg` | Helm based | Yes | N/A |  |
| `envoy-gateway` | Helm based | Yes | N/A |  |
| `external-dns` | Helm based | No | N/A |  |
| `external-secrets` | Helm based | No | N/A |  |
| `fluent-bit` | Helm based | Yes | N/A |  |
| `garage` | Helm based | Yes | N/A |  |
| `garage-ui` | Helm based | N/A | Yes |  |
| `kube-prometheus-stack` | Helm based | Yes | Yes |  |
| `longhorn` | Helm based | Yes | Yes |  |
| `metallb` | Plain manifests | No | N/A |  |
| `status` | Plain manifests | N/A | No | Intentionally not behind SSO |
| `umami` | Plain manifests | No | Yes | Web analytics for the landing page, Kangaroo Court (`roocourt.com`, `play.roocourt.com`) and SubStream (`substream.social` and its Android app); Database Backups (CNPG); SSO via the `umami-sso` bridge; behind Cloudflare Access except the paths in the `umami.erasmus.works tracking` Bypass app: `/script.js`, `/api/send`, and for the public share link `/share/<id>`, `/api/share/<id>`, `/api/websites/<website-id>`, `/_next`, `/images`, `/favicon.ico`, `/site.webmanifest`, `/datamaps.world.json` |
| `victorialogs` | Helm based | N/A | N/A |  |
| `volsync` | Helm based | Yes | N/A |  |
| `volume-snapshots` | Helm based | N/A | N/A |  |
