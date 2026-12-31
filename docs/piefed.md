# PieFed (substream.social)

Our own Fediverse server. `substream.social` is its name on other servers (`@name@substream.social`), which can never
change. People see the SubStream web app there; PieFed's own website is the backup, at `piefed.substream.social`.

- `kubernetes/apps/piefed`: PieFed (web and Celery in one pod), Postgres, Redis, backups, routes.
- `kubernetes/apps/substream-social`: the web app (`web.yaml`) and the static pages.

## Who answers what on substream.social

| Request | Goes to |
| --- | --- |
| Asks for ActivityPub JSON, or any `POST` | PieFed |
| `/api`, `/static`, `/.well-known/webfinger`, `/nodeinfo`, `/auth/…`, `/delete_account`, `/u/name/report` and a few more | PieFed |
| `/auth/register`, `/api/alpha/user/register` | Refused, on `piefed.substream.social` too: accounts are made in the app (`docs/substream.md`, Phone check) |
| `/api/test-data` | The test data service (`docs/substream.md`) |
| `/api/sync` | The sync service (`docs/substream.md`) |
| `/api/phone-check` | The phone check (`docs/substream.md`) |
| `/privacy.html`, `/terms.html` and the other static pages | nginx |
| Everything else, also PieFed's own page addresses (`/u/name`, `/post/1`, `/about`) in a browser | SubStream web app |

Nothing redirects to `piefed.substream.social`: it's a backup, and where the admin pages are. SubStream opens PieFed's
addresses itself, but only in an image built with `EXPO_PUBLIC_OWN_INSTANCE=substream.social` (newer than `sha-4c09f34`). Without
it, `/u/name` and `/about` have no page and `/post/1` opens a post of piefed.social.

The rules are in both apps' `httproute.yaml`. Signing in on one hostname doesn't sign you in on the other.

## First setup

1. Cloudflare, by hand (external-dns only manages `erasmus.works`; done 2026-12-22): a tunnel route and DNS record for
   `piefed.substream.social`, to the same Envoy service as `substream.social`. No Access app on either: other servers
   and the app have to get in. Keep Bot Fight Mode off for the domain: it would block other servers, and the free plan
   can't make exceptions to it.
2. Push. The pod runs but stays unready, and PieFed's paths answer 503, until the database is set up. Once, and only
   ever on an empty server, because **it drops every table**:

   ```bash
   kubectl --kubeconfig talos/kubeconfig -n app-piefed exec -it deploy/piefed -c web -- \
     env FLASK_APP=pyfedi.py flask init-db
   ```

   It asks for the admin's name, email address and password.
3. Sign in at `https://piefed.substream.social/admin`. The server starts **private**, with registration **closed**.
   Turn private off before SubStream can read it signed out, and set registration to **open**: closed refuses the app too,
   and the proxy keeps everyone else out. Leave signing in with Google, Mastodon, Discord and OIDC off, as it makes accounts too.
4. In the SubStream repo, `substream.social` has to be in `src/domain/vettedInstances.ts`. The build already names it as
   our server (`Dockerfile`). New accounts go to our server once it's in that list, public and open for registration;
   until then to the other servers.
5. Try the build on `acc.substream.social`, then merge the app's `acceptance` into `main`. Every new version goes live this way. Both sites
   use the same PieFed server, so what you post while testing is real.

## What it follows

It copies piefed.zip, so nobody has to choose:

- **Communities:** every day at 06:15 the CronJob `piefed-follow` (`follow.py`) follows up to 100 more of the communities
  piefed.zip's people follow, most active first: no NSFW, and only with 10 or more active people a week. That was about
  1,380 on 2026-12-22. The numbers are in `follow.yaml`. PieFed also fetches some recent posts of each one.
- **Unfollowing:** it leaves a community that none of piefed.zip's people follow any more, or that turned NSFW, after three days in
  a row, and at once when its server is blocked. What only our admin account follows stays, and so does what our own users follow.
  Posts already here stay.
- **Blocked servers:** PieFed's nightly maintenance copies piefed.zip's list ("Auto-defederate" on `/admin/federation`), on top of
  our own.
- **Off:** set `suspend: true` in `follow.yaml`. Follows go out from the admin account (user 1): don't delete it.
- **Did it run:** `kubectl --kubeconfig talos/kubeconfig -n app-piefed logs -l app=piefed-follow`.

## No NSFW on our server

Nobody can make an NSFW or NSFL community here; those on other servers stay readable for accounts on servers that allow it.

- **From other servers:** "NSFW" and "NSFL" are off on `/admin/misc`, so PieFed takes in no new ones.
- **Made here:** PieFed's API doesn't check, so the database refuses it. The CronJob `piefed-guard` (`guard.py`, every day at 06:45)
  adds that rule when it's missing, also in a restored database. Making one then answers "Community with that name already exists"
  (PieFed's own words for any refusal by the database), and marking one NSFW answers "This server does not allow NSFW communities".
- **What to look at:** the same job tells the admins, once each, in the notifications on `piefed.substream.social` (SubStream doesn't
  list them): communities here that are NSFW, and posts marked NSFW or NSFL in the last two days by our people or in our communities.
  It removes nothing.
- **Run it now**, for instance after a restore:
  `kubectl --kubeconfig talos/kubeconfig -n app-piefed create job --from=cronjob/piefed-guard piefed-guard-now`.
- **Did it run:** `kubectl --kubeconfig talos/kubeconfig -n app-piefed logs -l app=piefed-guard`.

## Day to day

- **Updates:** Renovate bumps the image, in both containers together. PieFed migrates its database at start. Big
  versions can need extra steps: check https://piefed.social/c/piefed_meta first.
- **Temporary fix, remove when updating past 1.9.10:** `resolve-microblog.py` replaces one file in the image, so that
  `/resolve_object` finds Mastodon posts (upstream commit `62e95c09`, in the next release) and the replies to them (our own
  few lines, standing in for upstream commit `93122d38`). In the same change as the new version, delete that file and its
  parts in `kustomization.yaml` and `app.yaml`.
- **Source:** PieFed moved from Codeberg to https://git.piefed.social/PieFed/PieFed (December 2026). Our image,
  `ghcr.io/dockur/piefed`, was still built from Codeberg's release tags on 2026-12-30, and those are gone: if no new
  versions appear, look there first.
- **Logs:** `kubectl --kubeconfig talos/kubeconfig -n app-piefed logs deploy/piefed -c web` (or `-c celery`).
- **Email** comes from `no-reply@erasmus.works` until `substream.social` is a verified sender in SMTP2GO (`MAIL_FROM`).
- **Network:** PieFed can reach the internet on 80, 443 and 587 and nothing on the LAN (`networkpolicy.yaml`).
- **Pictures** are on the NAS: dataset `/mnt/tank/piefed`, 1 TB quota, shared over NFS to the cluster's nodes only
  (`pv-media-nfs.yaml`). Cloudflare caches them for a year. The database stays on Longhorn: every page reads it.
- **Backups:** Postgres 04:30 (14 days), media 04:35 (also on the NAS, so it guards against deletes, not against losing the NAS). Upstream expects about 40 GB in the long run, from the
  communities people follow.
