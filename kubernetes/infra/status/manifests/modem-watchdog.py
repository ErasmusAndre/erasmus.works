"""Restarts the Ziggo modem when home has had no outbound internet for a while.

Why, and how to do it by hand: docs/runbooks/internet-outage.md.
Runs as a long-lived pod, not a CronJob: during an outage a new pod may not be able to pull its image.
"""
import collections
import http.client
import json
import os
import socket
import ssl
import time
import urllib.error
import urllib.request

MODEM = os.environ.get("MODEM_URL", "https://192.168.100.1")
PASSWORD_FILE = os.environ.get("MODEM_PASSWORD_FILE", "/secrets/modem/password")
NTFY_URL = os.environ.get("NTFY_URL", "")
NTFY_TOKEN = os.environ.get("NTFY_TOKEN", "")
# IP addresses, so a DNS fault at home never restarts the modem.
TARGETS = [t.rsplit(":", 1) for t in os.environ.get("TARGETS", "1.1.1.1:443 8.8.8.8:443 9.9.9.9:443").split()]
INTERVAL = float(os.environ.get("INTERVAL_SECONDS", "30"))
WINDOW = float(os.environ.get("WINDOW_SECONDS", "600"))
FAIL_RATIO = float(os.environ.get("FAIL_RATIO", "0.8"))
# Read from the modem's own uptime, so it also holds after this pod restarts.
MIN_UPTIME = float(os.environ.get("MIN_MODEM_UPTIME_SECONDS", "10800"))
AFTER_RESTART = float(os.environ.get("WAIT_AFTER_RESTART_SECONDS", "600"))
AFTER_ERROR = float(os.environ.get("WAIT_AFTER_ERROR_SECONDS", "300"))

# The modem has a self-signed certificate.
TLS = ssl._create_unverified_context()
ERRORS = (OSError, http.client.HTTPException, KeyError, ValueError)


class BadPassword(Exception):
    pass


def log(message):
    print(time.strftime("%Y-%m-%dT%H:%M:%S"), message, flush=True)


def notify(title, message):
    log(f"{title}: {message}")
    if not NTFY_URL:
        return
    request = urllib.request.Request(NTFY_URL, data=message.encode(), headers={"Title": title, "Priority": "4"})
    if NTFY_TOKEN:
        request.add_header("Authorization", f"Bearer {NTFY_TOKEN}")
    try:
        urllib.request.urlopen(request, timeout=10).close()
    except (OSError, http.client.HTTPException) as error:
        log(f"ntfy failed: {error}")


def modem(method, path, body=None, token=None):
    request = urllib.request.Request(f"{MODEM}/rest/v1{path}", method=method)
    if body is not None:
        request.data = json.dumps(body).encode()
        request.add_header("Content-Type", "application/json")
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(request, timeout=15, context=TLS) as response:
        raw = response.read()
    return json.loads(raw) if raw else {}


def password():
    with open(PASSWORD_FILE) as file:
        return file.read().strip()


def login(secret):
    try:
        created = modem("POST", "/user/login", {"password": secret})["created"]
    except urllib.error.HTTPError as error:
        if error.code == 401:
            raise BadPassword from error
        raise
    return created["userId"], created["token"]


def logout(user, token):
    try:
        modem("DELETE", f"/user/{user}/token/{token}", token=token)
    except ERRORS as error:
        log(f"modem logout failed: {type(error).__name__}")


def modem_uptime():
    return modem("GET", "/cablemodem/state_")["cablemodem"]["upTime"]


def restart(secret):
    user, token = login(secret)
    try:
        # A plain restart, never a factory reset: that would turn off bridge mode.
        modem("POST", "/system/reboot", {"reboot": {"enable": True}}, token)
    except urllib.error.HTTPError:
        logout(user, token)
        raise
    except (OSError, http.client.HTTPException) as error:
        # It can go down before it answers.
        log(f"no answer to the restart: {type(error).__name__}")


def online(host, port):
    try:
        socket.create_connection((host, int(port)), 3).close()
        return True
    except OSError:
        return False


class Watchdog:
    def __init__(self):
        self.checks = collections.deque(maxlen=max(1, round(WINDOW / INTERVAL)))
        self.rejected = None  # a password the modem refused; trying it again could lock the login
        self.told = None

    def tell_once(self, title, message):
        if self.told != message:
            self.told = message
            notify(title, message)

    def check_password(self):
        """So a wrong password shows up now, not in the next outage."""
        secret = password()
        try:
            logout(*login(secret))
            log("modem login works")
        except BadPassword:
            self.rejected = secret
            self.tell_once("Modem watchdog", "The modem refused the password, so it can't be restarted.")
        except ERRORS as error:
            log(f"could not check the modem login: {type(error).__name__}: {error}")

    def step(self):
        """One check. Returns how long to wait before the next."""
        self.checks.append(sum(not online(*target) for target in TARGETS) / len(TARGETS))
        failed = sum(self.checks) / len(self.checks)
        if self.checks[-1] == 0:
            self.told = None
        # Only while it is still failing, and only with a full window.
        if self.checks[-1] < 1 or len(self.checks) < self.checks.maxlen or failed < FAIL_RATIO:
            return INTERVAL
        try:
            uptime = modem_uptime()
            if uptime < MIN_UPTIME:
                self.tell_once("Internet still down", "The modem restarted less than "
                               f"{MIN_UPTIME / 3600:g} hours ago, so it is left alone.")
                return INTERVAL
            secret = password()
            if secret == self.rejected:
                return INTERVAL
            restart(secret)
        except BadPassword:
            self.rejected = secret
            self.tell_once("Modem restart failed", "The modem refused the password.")
            return INTERVAL
        except ERRORS as error:
            self.tell_once("Modem restart failed", f"{type(error).__name__}: {error}")
            return AFTER_ERROR
        self.checks.clear()
        notify("Modem restarted", f"No outbound internet for about {WINDOW / 60:g} minutes, "
               f"so the modem was restarted (it was up for {uptime / 86400:.1f} days).")
        return AFTER_RESTART


def main():
    log(f"checking {len(TARGETS)} addresses every {INTERVAL:g}s")
    watchdog = Watchdog()
    watchdog.check_password()
    while True:
        time.sleep(watchdog.step())


if __name__ == "__main__":
    main()
