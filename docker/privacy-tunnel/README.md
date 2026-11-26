# Privacy tunnel (optional)

Lets 9Router send its outbound requests through a VPN, with a switch you control from the dashboard
(**Privacy Tunnel** in the sidebar). It is off by default and provider-agnostic: it applies to every
provider the same way.

```
9Router  --HTTP proxy-->  privacy-tunnel container  --OpenVPN-->  your VPN provider  -->  internet
```

## What you need

1. **An OpenVPN profile from your VPN provider** (a `.ovpn` file). The container cannot connect without one.
   - `free.ovpn`: used when nobody is signed in (the free setup). It may not need a login at all.
   - `pro.ovpn`: used when a premium login is present.
   - `profile.ovpn`: a single profile for either case (shown as "Custom").
2. Docker with Compose.

Signing in with a premium account switches the container from `free.ovpn` to `pro.ovpn`. Signing out
switches it back. If you only have one of the files, only that one is used.

### About Hotspot Shield (read this before you rely on it)
This container speaks **OpenVPN**. Hotspot Shield's current apps do not use OpenVPN: its support pages for the
Mac app describe Hydra, WireGuard and IKEv2, all managed inside the app, and the installed Mac app contains no
`.ovpn` file (checked). Renaming an app setting to `free.ovpn` does not turn it into an OpenVPN profile.

What is known:
- Hotspot Shield used to offer an **OpenVPN file for routers** (downloaded from the account page, with separate
  router credentials). GL.iNet's guide now says those files are
  [no longer available or supported](https://docs.gl-inet.com/router/sv/4/interface_guide/openvpn_client/).
  Hotspot Shield's own [router guide](https://support.hotspotshield.com/hc/en-us/articles/360038538012-How-do-I-install-Hotspot-Shield-on-my-GL-iNet-router-)
  says the router username and password differ from your account login.
- **If your account page still offers that file,** save it as `pro.ovpn` and sign in with the *router*
  credentials. That is exactly what this container expects. If the page offers nothing, there is no profile
  for this container to use.
- The free mode in the official app works through that app's own sign-in-less exchange. This container does not
  use it and does not copy it.
- No Hotspot Shield account was used to test this feature. It was tested with stand-in profiles.

Practical options if you have no OpenVPN file:
1. Use the **official Hotspot Shield app on the machine that runs Docker**. Docker Desktop shares the host's
   network, so 9Router follows the app's tunnel and this container is not needed (leave the dashboard switch off).
   Only one full-tunnel VPN is normally active at a time.
2. Use a provider or your own server that gives you an OpenVPN profile (this container) or a WireGuard
   configuration (not supported by this container yet).

## Deploy it with the rest of the service

```sh
mkdir -p vpn && cp free.ovpn vpn/free.ovpn            # and/or: cp pro.ovpn vpn/pro.ovpn
```

Add to `.env` (see `.env.example`):

```sh
TUNNEL_CONTROL_TOKEN=<output of: openssl rand -hex 24>
PRIVACY_TUNNEL_PROXY_URL=http://privacy-tunnel:8888
PRIVACY_TUNNEL_CONTROL_URL=http://privacy-tunnel:9000
# Premium login (optional; leave out to stay on the free profile):
TUNNEL_USERNAME=<your VPN account username>
TUNNEL_PASSWORD=<your VPN account password>
# Switch the tunnel on at deploy time (see the warning below). Default is off:
PRIVACY_TUNNEL_ENABLED=false
```

Then start everything, including the VPN container:

```sh
docker compose --profile privacy-tunnel up -d --build
```

Without `--profile privacy-tunnel`, the VPN container is not started and 9Router is not configured for a
tunnel. Keep `.env` private (`chmod 600 .env`); with a login in it, the VPN account is stored there.

**What happens on first start.** 9Router reads the `PRIVACY_TUNNEL_*` variables once and saves the tunnel
settings. After that, whatever you set in the dashboard wins, and the variables are not applied again. The VPN
container writes the login to `vpn/auth.txt` (mode 0600), picks `pro.ovpn` or `free.ovpn`, connects, and starts
its proxy only once the VPN is up.

> **Warning about `PRIVACY_TUNNEL_ENABLED=true`.** The tunnel is fail-closed: while it is on and the VPN is not
> connected, 9Router's outbound requests fail. Turn it on only after you have seen the state read *connected*
> in the dashboard and the test show a different address. That is why it defaults to off.

You can also do everything from the dashboard instead (**Privacy Tunnel**): enter the addresses and the token,
sign in with a premium account, test, then switch the tunnel on.

## Behaviour you can rely on

- **Fail-closed.** While the switch is on, if the tunnel is down, requests fail. They never fall back to a
  direct connection. Turn the switch off to go direct again.
- **The proxy only exists while the VPN is up.** The container starts it after OpenVPN reports success and
  stops it when the VPN drops.
- **Kill-switch inside the container.** Its firewall drops everything except the VPN server and the tunnel.
- **DNS** inside the container uses `TUNNEL_DNS` (default `1.1.1.1 9.9.9.9`) through the tunnel.
- **Local addresses are never tunnelled** (localhost, host.docker.internal, the proxy and control hosts, and
  anything in your bypass list).
- A request with its own explicit proxy (a per-connection proxy or proxy pool) keeps using that proxy.

## Limits

- Covers HTTP(S) requests the gateway makes with `fetch`. Raw sockets, child processes and OS-level DNS are
  not covered. For a tunnel around the whole 9Router container, use Mode B.
- The proxy and control API are for the Docker network only. **Do not publish ports 8888 or 9000.**
- A VPN hides your address from the sites you reach. It does not change a provider's terms or rules.

## Mode B: tunnel everything (network level)

Run 9Router inside the VPN container's network namespace, so every packet it sends uses the tunnel:

```yaml
services:
  9router:
    image: 9router-local:test
    network_mode: "service:privacy-tunnel"   # shares the VPN container's network
    depends_on: [privacy-tunnel]
  privacy-tunnel:
    ports: ["127.0.0.1:20128:20128"]         # publish 9Router's port here, on loopback only
```

In this mode you do not need the dashboard switch. The container firewall is the kill-switch.

## Files

- `control.mjs` supervises OpenVPN and the proxy and serves the control API.
- `tinyproxy.conf` is the proxy (private source ranges only, no request logging).
- Credentials live in `vpn/auth.txt`. Keep `vpn/` out of version control.
