# Internet Outage

For when the home line half works: the public sites still load, but Argo CD, External Secrets, external-dns and CI all fail at once. On 2026-12-16 the Ziggo modem got stuck after a short signal loss. Ping and UDP worked, all new outbound TCP was dropped, and restarting the modem fixed it.

The sites stay up because the Cloudflare tunnels run over QUIC (UDP).

It happened again on 2026-12-21, from 11:39 to 17:14. The modem lost upstream channel 25 (16 T3 time-outs in its log) and all outbound TCP failed a minute later. This time the tunnels dropped too, so nothing at home could be reached. It came back without a restart.

## Automatic restart

`modem-watchdog` (`kubernetes/infra/status/manifests/modem-watchdog.py`) restarts the modem after about 10 minutes without outbound TCP, and at most once every 3 hours. It works from inside, so it needs no tunnel. It reports to ntfy like Gatus does, which may only arrive once the line is back.

- Its log: `kubectl -n monitoring logs deploy/modem-watchdog`. It should say `modem login works` at the start.
- It signs in with the Bitwarden secret `ziggo-modem-password`. Changed the modem's password? Change it there too; it is picked up within about an hour.
- To turn it off, for example while working on the line, set `replicas: 0` in `modem-watchdog-deployment.yaml`.

Only restart by hand (below) if this didn't.

## Get in

From outside, use one of these:

- **WARP** (`warp-cli connect`): reaches `192.168.20.0/24` through the `homelab` tunnel. Run `warp-cli disconnect` afterwards. While it is on, the laptop's GitLab runner thinks it is home and takes jobs ([gitlab.md](../gitlab.md), "Laptop Runner").
- **[UniFi Site Manager](https://unifi.ui.com/)**: router settings only.
- **`homevpn`** (WireGuard): failed during this outage and can break the laptop's own internet while it can't connect. Turn it off if nothing loads.

## Check

```bash
export KUBECONFIG=talos/kubeconfig
kubectl -n authentik exec -i deploy/authentik-worker -c worker -- python3 - <<'PY'
import socket
for host in ("1.1.1.1", "api.github.com", "identity.bitwarden.eu"):
    try:
        socket.create_connection((host, 443), 3).close(); print(host, "ok")
    except OSError as e:
        print(host, "FAILED", e)
PY
```

- All fail: the line, the modem or the router. Carry on below.
- Only the names fail: DNS, so look at Blocky.
- All ok: not this problem.

## Restart the modem

Everything at home goes offline for 2 to 10 minutes. If the modem doesn't come back, remote access is gone until someone can get to it.

1. Site Manager → UX7 → Settings → Management → tick **SSH** and set a password.
2. With WARP on, forward the modem's page to the laptop and leave this open:

   ```bash
   ssh -L 18443:192.168.100.1:443 root@192.168.20.1
   ```

3. Open `https://127.0.0.1:18443`, accept the certificate warning and sign in with the modem password.
4. Admin → Reset or Reboot → **Reboot**. Never **Restore default**: that is the factory reset and can turn off bridge mode.
5. When the sites are back, run the check again. The cluster recovers by itself in about 10 minutes.
6. Turn **SSH** off again.

The modem's log is readable without signing in: `https://127.0.0.1:18443/rest/v1/cablemodem/eventlog`. Look for `T3 time-out` around the time it broke.

## If the gateway doesn't answer ARP

Outbound traffic then comes and goes, and the tunnels can't reconnect after a drop. On the router:

```bash
ip -4 route show default table all          # gateway IP
ip neigh show dev eth1                      # INCOMPLETE or FAILED = no answer
tcpdump -c 10 -eni eth1 ip and inbound      # source MAC = the gateway
ip neigh replace <gateway-ip> lladdr <gateway-mac> dev eth1 nud permanent
```

Undo it once the line is healthy: `ip neigh del <gateway-ip> dev eth1`. A router restart also clears it.

## Still broken

Call Ziggo: 0900-1884, or +31 88 121 2817 from abroad, 08:00 to 20:00. The chat is only a bot. Ask for a fault check and a remote restart, with **no factory reset** and **bridge mode left on**.
