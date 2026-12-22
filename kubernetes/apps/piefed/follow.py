"""Follows and unfollows communities as another server's people do (docs/piefed.md).

Runs in PieFed's own image. Follows go out from the admin account (user 1), as PieFed's own
"Pre-load communities" does, through Celery.
"""

import os
import time
from urllib.parse import urlparse

import httpx

from pyfedi import app
from app import db, redis_client
from app.community.routes import do_subscribe
from app.models import Community, CommunityMember
from app.shared.tasks.follows import leave_community
from app.utils import instance_banned

SOURCE = os.environ["FOLLOW_SOURCE"]
BATCH = int(os.environ["FOLLOW_BATCH"])
MIN_WEEKLY = int(os.environ["FOLLOW_MIN_WEEKLY"])
OWN = app.config["SERVER_NAME"]
# One that didn't work (a dead server, say) is tried again after this, so it can't fill every batch.
RETRY_AFTER = 30 * 24 * 3600
# Days in a row a community has to be gone there before we leave it: the list shifts while we read it.
GONE_DAYS = 3
MOST_PAGES = 400


def followed_there():
    """Each community SOURCE's people follow, NSFW left out, with its people active this week.
    Fails rather than give half a list: what isn't in it gets unfollowed."""
    found = {}
    with httpx.Client(timeout=30, transport=httpx.HTTPTransport(retries=3)) as client:
        for page in range(1, MOST_PAGES + 1):
            answer = client.get(
                f"https://{SOURCE}/api/alpha/community/list",
                params={"type_": "All", "sort": "Active", "show_nsfw": "false", "limit": 50, "page": page},
            )
            answer.raise_for_status()
            communities = answer.json()["communities"]
            for c in communities:
                counts = c["counts"]
                if c["community"].get("nsfw") or not counts.get("subscriptions_count"):
                    continue
                url = urlparse(c["community"]["actor_id"])
                address = f"{url.path.rstrip('/').split('/')[-1]}@{url.netloc.lower()}"
                found[address] = counts.get("active_weekly") or 0
            if len(communities) < 50:
                return found
            time.sleep(0.5)
    raise RuntimeError(f"{SOURCE} lists more than {MOST_PAGES} pages")


def host_of(address):
    return address.split("@")[-1]


with app.app_context():
    there = followed_there()
    lowered = {address.lower() for address in there}
    ours = {
        ap_id.lower(): community_id
        for (ap_id, community_id) in db.session.query(Community.ap_id, Community.id)
        .join(CommunityMember, CommunityMember.community_id == Community.id)
        .filter(CommunityMember.user_id == 1, Community.ap_id.isnot(None))
    }

    # Leave what they followed once and no longer do. What only our admin follows was never theirs: it stays.
    left = 0
    for address, community_id in ours.items():
        banned = instance_banned(host_of(address))
        if address in lowered and not banned:
            redis_client.hset("follow-gone-days", address, 0)
            continue
        if not redis_client.hexists("follow-gone-days", address):
            continue
        if redis_client.hincrby("follow-gone-days", address, 1) < GONE_DAYS and not banned:
            continue
        leave_community.delay(True, user_id=1, community_id=community_id)
        db.session.query(CommunityMember).filter_by(user_id=1, community_id=community_id).delete()
        db.session.commit()
        redis_client.hdel("follow-gone-days", address)
        left += 1

    asked = 0
    for address, weekly in sorted(there.items(), key=lambda item: -item[1]):
        if asked >= BATCH:
            break
        host = host_of(address)
        if weekly < MIN_WEEKLY or host == OWN or address.lower() in ours or instance_banned(host):
            continue
        if not redis_client.set(f"follow-tried:{address.lower()}", 1, nx=True, ex=RETRY_AFTER):
            continue
        do_subscribe.delay(address, 1, admin_preload=True)
        asked += 1
    print(f"they follow {len(there)}, we follow {len(ours)}: asked for {asked} more, left {left}")
