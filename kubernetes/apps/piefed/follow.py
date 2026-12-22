"""Follows what another server's people follow, a batch a day (docs/piefed.md).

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
from app.utils import instance_banned

SOURCE = os.environ["FOLLOW_SOURCE"]
BATCH = int(os.environ["FOLLOW_BATCH"])
MIN_WEEKLY = int(os.environ["FOLLOW_MIN_WEEKLY"])
OWN = app.config["SERVER_NAME"]
# One that didn't work (a dead server, say) is tried again after this, so it can't fill every batch.
RETRY_AFTER = 30 * 24 * 3600


def followed_there():
    """The communities SOURCE's people follow, most active first."""
    with httpx.Client(timeout=30, transport=httpx.HTTPTransport(retries=3)) as client:
        for page in range(1, 301):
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
                if (counts.get("active_weekly") or 0) < MIN_WEEKLY:
                    continue
                url = urlparse(c["community"]["actor_id"])
                yield url.netloc.lower(), url.path.rstrip("/").split("/")[-1]
            if len(communities) < 50:
                return
            time.sleep(0.5)


with app.app_context():
    ours = {
        ap_id.lower()
        for (ap_id,) in db.session.query(Community.ap_id)
        .join(CommunityMember, CommunityMember.community_id == Community.id)
        .filter(CommunityMember.user_id == 1, Community.ap_id.isnot(None))
    }
    queued = 0
    for host, name in followed_there():
        if queued >= BATCH:
            break
        address = f"{name}@{host}"
        if host == OWN or address.lower() in ours or instance_banned(host):
            continue
        if not redis_client.set(f"follow-tried:{address.lower()}", 1, nx=True, ex=RETRY_AFTER):
            continue
        do_subscribe.delay(address, 1, admin_preload=True)
        queued += 1
    print(f"following {len(ours)}, asked for {queued} more")
