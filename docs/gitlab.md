# GitLab

GitLab CE runs as the single-container Omnibus image in `app-gitlab`, partly tuned per GitLab's
memory-constrained guide (10 Sidekiq threads, bundled Prometheus and exporters off) but with two
Puma workers for parallel CI jobs. Expect about 3.5–4 GiB resident. The cloud-native Helm chart
needs a lot more memory spread over many pods, so it is not used here.

- Web: `https://gitlab.erasmus.works` (Cloudflare tunnel → Envoy). There is no `gitlab.homelab`
  web route: GitLab rejects logins from any host other than `external_url`.
- Cloudflare Access (`Homelab-Admin` policy, set in the Zero Trust dashboard, not in Git) guards the
  public hostname. That blocks git over HTTPS, API tokens and webhooks from outside; use SSH, or add
  a Bypass path like ArgoCD's `/api/webhook`.
- The Access app `gitlab.erasmus.works API` bypasses `/api/v4` and `/api/graphql` (reusable `Bypass`
  policy), so `glab` and scripts work from anywhere with a personal access token; GitLab checks the
  token itself. It also bypasses `erasmusworks/roocourt.git` and `erasmusworks/substream.git`, so the Kangaroo
  Court and SubStream repos clone and push over HTTPS from outside (the laptop runner relies on this and on
  `/api/v4`; another project needs its own path here first, or its jobs end on the Access login page). Log in with
  `glab auth login --hostname gitlab.erasmus.works --ssh-hostname gitlab-ssh.homelab --git-protocol ssh`
  so glab maps the `gitlab-ssh.homelab` remotes to the API host.
- SSH: `git@gitlab-ssh.homelab` → MetalLB `192.168.20.243:22`, LAN only.
- Database: CNPG `gitlab-postgres`, backed up to Garage `cnpg-gitlab`. Redis is bundled.
- Volumes: `gitlab-config` (`/etc/gitlab`) and `gitlab-data` (`/var/opt/gitlab`), both VolSync.

## First Deploy

1. Create the Bitwarden secrets:

   ```bash
   ./linux/bws-secrets.sh create gitlab-postgres-password:hex gitlab-cnpg-backup-secret-access-key:hex gitlab-root-password:hex
   ./linux/bws-secrets.sh missing kubernetes/apps/gitlab
   ```

2. Add the public hostname `gitlab.erasmus.works` to the Cloudflare tunnel in the Zero Trust
   dashboard (same as other public apps).
3. Commit and let Argo sync `infra` (namespace, Garage bucket, NFS PV, Blocky entry), then `gitlab`.
4. The first start loads the schema and seeds the database. It takes 5–15 minutes, and the
   startup probe allows 20:

   ```bash
   kubectl --kubeconfig talos/kubeconfig -n app-gitlab logs deploy/gitlab -f
   ```

5. Log in as `root` with the `gitlab-root-password` value. In Admin → Users → Administrator → Edit,
   change the email from the `@example.com` placeholder to `admin@erasmus.works` (SMTP2GO bounces
   `example.com`). Then, in Admin → Settings → General →
   Sign-up restrictions, turn sign-ups off (or keep admin approval on). In Admin → Settings →
   Metrics and profiling, turn off Prometheus metrics too.

If the pod comes up but login says the database is not set up, seed it once by hand:

```bash
kubectl --kubeconfig talos/kubeconfig -n app-gitlab exec deploy/gitlab -- gitlab-rake gitlab:db:configure
```

## Authentik Login

GitLab offers "Authentik" on its login page (`kubernetes/infra/authentik/blueprints/gitlab.yaml`,
bound to `ErasmusWorksAdmin` in `access.yaml`). The client secret is the Bitwarden secret
`gitlab-oauth2-client-secret`, read by both `authentik-env` and `gitlab-app-secrets`.

The first Authentik login creates a regular GitLab user from the Authentik username. `root`
(password login, email `admin@erasmus.works`) stays the only administrator and is the way in when
Authentik is down. GitLab CE can't take admin rights from OIDC groups: to give an SSO user more,
do it as `root` in Admin → Users.

## Config

All `gitlab.rb` settings live in `GITLAB_OMNIBUS_CONFIG` in `kubernetes/apps/gitlab/app.yaml`, and
GitLab applies them on every start. Leave `/etc/gitlab/gitlab.rb` on the PVC at its defaults.

## CI and the AI Agent

The runner (`kubernetes/apps/gitlab-runner/`) is one instance runner with the Kubernetes executor:
up to six jobs at a time (`concurrent`; why six is in `values.yaml`), privileged for docker:dind, with CPU and memory limits per job pod. Containers
that dind starts are not counted in those limits (they land outside the pod's cgroup), so heavy work
such as image builds should not run in dind; Kangaroo Court builds with rootless BuildKit. Heavy jobs request
2Gi and wait up to an hour for room; light jobs ask for less
(`KUBERNETES_MEMORY_REQUEST`), and Kangaroo Court's `ai-issue` more (4 CPUs and 4Gi, at most 6 CPUs and 8Gi), since it runs
the e2e suite next to Claude Code: two agents on node 1 at once starved each other, so its 4 CPUs fit one per node, and none
on node 2. Agents go to the laptop runner first (below); the cluster is their fallback. How far a job may change its own size is capped by the
`*_overwrite_max_allowed` settings in `values.yaml`. Since node 1 went to 40 GB, six heavy jobs fit at once. It talks to
GitLab in-cluster, because Cloudflare Access blocks the public hostname for tokens.

Job artifacts may be up to 300 MB (Admin → Settings → CI/CD → Continuous Integration and Deployment → Maximum artifacts
size; a GitLab setting, not in this repo): SubStream's `android-release` keeps an app bundle and an APK with native code
for four CPU types, which went over the default 100 MB.

Job caches (`cache:` in a project's `.gitlab-ci.yml`, such as Kangaroo Court's npm cache) go to the Garage
bucket `gitlab-runner-cache`, whose objects expire after 14 days. The runner reads its key from the
Bitwarden secret `gitlab-runner-cache-secret-access-key` (`externalsecret.yaml`); the bucket
provisioner uses the same secret. Create it once before the first sync:

```bash
./linux/bws-secrets.sh create gitlab-runner-cache-secret-access-key:hex
```

Then let Argo sync `infra` (bucket and key) before `gitlab-runner`. A job log shows
`Uploading cache.zip to …gitlab-runner-cache…` when it works.

Kangaroo Court hands issues labelled `ai::ready` to Claude Code in CI (`docs/ai-agent.md` in its repo).
Everything for it lives in GitLab settings, not in this repo:

- Admin → Settings → Network → Outbound requests: `gitlab.app-gitlab.svc.cluster.local` is in
  "Local IP addresses and domain names that hooks and integrations can access", so the Kangaroo Court
  webhook can call GitLab's own trigger API in-cluster.
- Kangaroo Court CI/CD variable `AI_GITLAB_URL=http://gitlab.app-gitlab.svc.cluster.local`: cluster jobs reach
  the API and push through it. The laptop runner can't reach that address and overrides it with the
  public URL (`pre_build_script` in its config).
- Kangaroo Court project access token `ai-agent` (Developer) in `AI_GITLAB_TOKEN`, and
  `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`. Both expire within a year.
- Kangaroo Court pipeline trigger token `ai-issue-webhook`: in the webhook URL (masked) and in `AI_TRIGGER_TOKEN`.

## Laptop Runner

The laptop joins as a second runner while it is on the home LAN, and Kangaroo Court's and SubStream's AI agents run there
first: it has more and faster CPUs than node 1. Its runner tag `ai-agent` is each project's `AI_RUNNER_TAG`;
while it is online (`AI_RUNNERS_TOKEN` lets the agent check), agent runs go only to it, otherwise to any
runner (Kangaroo Court's `docs/ai-agent.md`, "Preferred runner and restarts"). It still takes untagged jobs too.
It is a project runner on `erasmusworks/roocourt`, also enabled for `erasmusworks/substream`, with the Docker executor, files in
`linux/gitlab-runner/`: three jobs at a time, privileged, `localhost` forwarded to the jobs' docker:dind (`pre_build_script`), job containers
capped at 8 CPUs and 24 GB (SubStream's Android builds need that much; `pre_build_script` lets them use it) plus 4 CPUs and 4 GB for dind; `AI_PARALLEL=2` keeps one project's agents within 16 of its 20 CPUs (it counts per project, so with both busy three heavy jobs share the 20). It reaches GitLab at the public URL through the Access bypass paths above, and its
npm cache is local (the Garage cache is in-cluster only).

Set up once:

1. Kangaroo Court → Settings → CI/CD → Runners → Create project runner: tag `ai-agent`, tick "Run untagged
   jobs", leave Protected off (MR pipelines need it), description `laptop`. Copy the `glrt-` token.
2. In a terminal, from the repo root: `linux/gitlab-runner/setup.sh` and paste the token. It writes
   `linux/gitlab-runner/config/config.toml` (git-ignored) and installs the systemd user timer
   `gitlab-runner-lan`.

The timer runs `lan-watch.sh` every 30s: it starts the `gitlab-runner-laptop` container when
`gitlab-ssh.homelab` (`192.168.20.243:22`) answers and stops it after four failed checks in a row (about 2
minutes), so a hiccup on bad Wi-Fi or the VPN doesn't cost a job. Stopping aborts its running jobs
(SIGTERM, `compose.yml`), so GitLab hears about it straight away. `touch
linux/gitlab-runner/paused` stops it gently instead: it takes no new jobs and stops once the running ones
have finished (SIGQUIT; watch them with `docker logs -f gitlab-runner-laptop`). Do that before leaving or
when the laptop needs its memory for the local AI model. A job that is running when the laptop sleeps is
lost without a word: GitLab drops it after an hour. Either way Kangaroo Court gets a lost run back by itself:
`ai-park` retries, and `ai-restart` starts a lost agent run again on whichever runner is up.

Bump the image in `compose.yml` with GitLab itself (Renovate doesn't track it).

## Recovery

`/etc/gitlab/gitlab-secrets.json` (on `gitlab-config`) holds the keys that encrypt CI variables,
2FA secrets and runner tokens. A restored database is only usable with the matching file, so
restore `gitlab-config` together with the CNPG backup from the same night.

## Upgrades

Renovate bumps `gitlab/gitlab-ce`. GitLab only supports upgrading through required stops: check
the [upgrade path tool](https://gitlab-com.gitlab.io/support/toolbox/upgrade-path/) before
merging a minor or major jump. Patch releases are safe.
