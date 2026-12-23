"""Keeps NSFW and NSFL communities off our own server, and tells the admins what to look at (docs/piefed.md).

Runs in PieFed's own image. PieFed's settings refuse such communities from other servers, but its
API doesn't check one made here, so the database refuses those.
"""

import sys
from datetime import timedelta

from sqlalchemy import or_, text

from pyfedi import app
from app import db
from app.constants import NOTIF_DEFAULT
from app.models import Community, Notification, Post, User, utcnow
from app.utils import notify_admin

RULE = "no_local_nsfw_community"
HOME = f"https://{app.config['SERVER_NAME']}/"

# A trigger, not a CHECK: a failed CHECK names the whole row, and PieFed's API passes errors on.
# `check_violation`, because PieFed catches that one when a community is made; any other error there
# would answer with the new community's private key. The columns are named only in the body, so
# PieFed's migrations can still change them.
FUNCTION = f"""
CREATE OR REPLACE FUNCTION {RULE}() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (coalesce(NEW.nsfw, false) OR coalesce(NEW.nsfl, false))
     AND starts_with(coalesce(NEW.ap_profile_id, ''), '{HOME}')
     AND (TG_OP = 'INSERT' OR NOT (coalesce(OLD.nsfw, false) OR coalesce(OLD.nsfl, false))) THEN
    RAISE EXCEPTION 'This server does not allow NSFW communities' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$
"""


def add_rule():
    """Adds the rule when it isn't there, as in a new or restored database."""
    there = text("SELECT 1 FROM pg_trigger WHERE tgname = :rule AND tgrelid = 'community'::regclass")
    # Waits for whoever uses the table, and everyone else waits behind us: give up soon.
    db.session.execute(text("SET LOCAL lock_timeout = '10s'"))
    db.session.execute(text(FUNCTION))
    if not db.session.execute(there, {"rule": RULE}).scalar():
        db.session.execute(
            text(f"CREATE TRIGGER {RULE} BEFORE INSERT OR UPDATE ON community FOR EACH ROW EXECUTE FUNCTION {RULE}()")
        )
        print("added the rule")
    db.session.commit()


def tell(title, url):
    """A notification for the admins, once for each address while they keep it."""
    if not Notification.query.filter_by(url=url, subtype=RULE).first():
        notify_admin(title[:150], url, 1, NOTIF_DEFAULT, RULE, {"gen": "0"})


def report():
    """Tells the admins what is marked NSFW or NSFL here. Removes nothing."""
    communities = Community.query.filter(
        or_(Community.nsfw.is_(True), Community.nsfl.is_(True)), Community.banned.is_not(True)
    ).all()
    # Two days, so a missed run misses nothing.
    since = utcnow() - timedelta(days=2)
    posts = (
        Post.query.join(Community, Community.id == Post.community_id)
        .join(User, User.id == Post.user_id)
        .filter(
            or_(Post.nsfw.is_(True), Post.nsfl.is_(True)),
            Post.deleted.is_not(True),
            or_(Post.created_at > since, Post.edited_at > since),
            # By one of our people, or in one of our communities.
            or_(User.ap_id.is_(None), Community.ap_id.is_(None)),
        )
        .all()
    )
    for community in communities:
        print("NSFW community:", community.ap_profile_id)
        tell(f"NSFW community here: {community.link()}", f"/c/{community.link()}")
    for post in posts:
        print("NSFW post:", post.id)
        tell(f"NSFW post here: {post.title}", f"/post/{post.id}")
    print(f"{len(communities)} communities and {len(posts)} posts to look at")


with app.app_context():
    failed = False
    try:
        add_rule()
    except Exception as error:  # The report still goes out; the job fails, and tries again.
        db.session.rollback()
        print("could not add the rule:", error)
        failed = True
    report()
    sys.exit(1 if failed else 0)
