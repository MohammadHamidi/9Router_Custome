"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Button, Card, Input, Toggle } from "@/shared/components";

const STATE_LABELS = {
  connected: { text: "Connected", variant: "success" },
  connecting: { text: "Connecting…", variant: "warning" },
  "no-profile": { text: "No VPN profile found", variant: "error" },
  "no-credentials": { text: "Needs your VPN login", variant: "warning" },
  disconnected: { text: "Disconnected", variant: "default" },
  error: { text: "Error", variant: "error" },
  idle: { text: "Idle", variant: "default" },
};

async function api(path, options) {
  const res = await fetch(path, { cache: "no-store", ...options, headers: { "Content-Type": "application/json", ...(options?.headers || {}) } });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

export default function PrivacyTunnelPageClient() {
  const [loading, setLoading] = useState(true);
  const [config, setConfig] = useState({ enabled: false, proxyUrl: "", noProxy: "", controlUrl: "", hasControlToken: false });
  const [active, setActive] = useState({ enabled: false });
  const [proxyUrl, setProxyUrl] = useState("");
  const [noProxy, setNoProxy] = useState("");
  const [controlUrl, setControlUrl] = useState("");
  const [controlToken, setControlToken] = useState("");
  const [notice, setNotice] = useState(null); // { kind: "ok" | "error", text }
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [vpn, setVpn] = useState(null); // { state, message }
  const [vpnBusy, setVpnBusy] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");

  const applyServerState = useCallback((data) => {
    if (!data?.config) return;
    setConfig(data.config);
    setActive(data.active || { enabled: false });
    setProxyUrl(data.config.proxyUrl || "");
    setNoProxy(data.config.noProxy || "");
    setControlUrl(data.config.controlUrl || "");
  }, []);

  useEffect(() => {
    let cancelled = false;
    api("/api/privacy-tunnel").then(({ data }) => {
      if (cancelled) return;
      applyServerState(data);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [applyServerState]);

  const save = async (patch, okText) => {
    setSaving(true);
    setNotice(null);
    const body = { enabled: config.enabled, proxyUrl, noProxy, controlUrl, ...patch };
    const { ok, data } = await api("/api/privacy-tunnel", { method: "PUT", body: JSON.stringify(body) });
    setSaving(false);
    if (!ok) {
      setNotice({ kind: "error", text: data.error || "Could not save" });
      return false;
    }
    applyServerState(data);
    setControlToken("");
    setNotice({ kind: "ok", text: okText || "Saved" });
    return true;
  };

  const toggle = async (next) => {
    // Turning on needs a saved, valid address; the server refuses otherwise and the switch stays off.
    await save({ enabled: next, proxyUrl }, next ? "Tunnel is on. 9Router requests now go through it." : "Tunnel is off. 9Router requests go out directly.");
  };

  const saveControl = async () => {
    const patch = { controlUrl };
    if (controlToken.trim()) patch.controlToken = controlToken.trim();
    await save(patch, "Control settings saved");
  };

  const runTest = async (probe) => {
    setTesting(probe);
    setTestResult(null);
    const { data } = await api("/api/privacy-tunnel/test", { method: "POST", body: JSON.stringify({ probe }) });
    setTestResult(data);
    setTesting(false);
  };

  const describeSide = (side, fallback) => {
    if (!side?.ok) return `unavailable (${side?.error || fallback || "no answer"})`;
    return [side.ip, side.country, side.isp].filter(Boolean).join(" · ");
  };

  const control = async (action, extra = {}) => {
    setVpnBusy(true);
    const { data } = await api("/api/privacy-tunnel/control", { method: "POST", body: JSON.stringify({ action, ...extra }) });
    setVpn({ state: data.state, plan: data.plan ?? vpn?.plan ?? null, message: data.message || data.error || "" });
    setVpnBusy(false);
    return data;
  };

  const signOut = async () => { await control("logout"); };

  const saveAccount = async () => {
    const data = await control("credentials", { username, password });
    setPassword(""); // never keep the password in the page after sending it
    if (data?.ok) setUsername("");
  };

  if (loading) return <p className="text-text-muted">Loading…</p>;

  const stateInfo = STATE_LABELS[vpn?.state] || null;

  return (
    <div className="flex flex-col gap-6 max-w-3xl">
      <div>
        <h1 className="text-2xl font-semibold">Privacy Tunnel</h1>
        <p className="text-text-muted mt-1">
          Send 9Router&apos;s outbound requests through a VPN container you run yourself. It applies to every provider
          the same way, and you can switch it on or off at any time.
        </p>
      </div>

      {notice ? (
        <div role="status" className={`rounded-lg border px-4 py-3 text-sm ${notice.kind === "error" ? "border-red-500/40 bg-red-500/10 text-red-600" : "border-green-500/40 bg-green-500/10 text-green-700"}`}>
          {notice.text}
        </div>
      ) : null}

      <Card title="Route 9Router traffic through the tunnel" icon="vpn_lock"
        action={<Badge variant={active.enabled ? "success" : "default"}>{active.enabled ? "Active" : "Off"}</Badge>}>
        <div className="flex flex-col gap-4">
          <Toggle
            checked={config.enabled}
            disabled={saving}
            onChange={toggle}
            label="Use the tunnel"
            description="While this is on, a down tunnel makes requests fail. They never fall back to a direct connection."
          />
          <Input label="Tunnel proxy address" placeholder="http://privacy-tunnel:8888" value={proxyUrl}
            onChange={(e) => setProxyUrl(e.target.value)} hint="The HTTP proxy of your VPN container. http:// or https:// only." />
          <Input label="Bypass list (optional)" placeholder="internal.corp, .lan" value={noProxy}
            onChange={(e) => setNoProxy(e.target.value)} hint="Hosts that should go direct. localhost and the tunnel itself are always direct." />
          <div>
            <Button onClick={() => save({}, "Saved")} loading={saving}>Save</Button>
          </div>
        </div>
      </Card>

      <Card title="Test the tunnel" icon="travel_explore">
        <p className="text-sm text-text-muted mb-3">
          Asks a public service which address, country and network it sees for this server, once directly and once
          through the tunnel. They should differ. This is the only time 9Router contacts that service, and only when
          you press a button.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => runTest("ipleak")} loading={testing === "ipleak"} disabled={!config.proxyUrl || !!testing}>Test with ipleak.net</Button>
          <Button variant="ghost" onClick={() => runTest("ipify")} loading={testing === "ipify"} disabled={!config.proxyUrl || !!testing}>Test with ipify</Button>
        </div>
        {testResult ? (
          <div className="mt-4 text-sm flex flex-col gap-1" role="status">
            <div>Direct: <bdi dir="ltr">{describeSide(testResult.direct)}</bdi></div>
            <div>Through the tunnel: <bdi dir="ltr">{describeSide(testResult.tunnel, testResult.error)}</bdi></div>
            <div className="font-medium mt-1">
              {testResult.masked === true
                ? (testResult.sameCountry ? "The tunnel gives a different address, but in the same country." : "The tunnel is giving a different address.")
                : testResult.masked === false && testResult.tunnel?.ok
                  ? "Both addresses are the same: the tunnel is not changing your address."
                  : "The tunnel did not answer. Check that the VPN container is connected."}
            </div>
          </div>
        ) : null}
        <ul className="mt-4 text-xs text-text-muted list-disc ps-5 flex flex-col gap-1">
          <li>If this computer already uses a VPN, &quot;Direct&quot; is that VPN&apos;s address, not your home address.</li>
          <li>DNS: requests through the tunnel are looked up by the VPN container&apos;s proxy, not by this computer.</li>
          <li>ipleak.net&apos;s web page tests your browser. To check 9Router, use these buttons.</li>
          <li>To confirm nothing leaks, stop the VPN container and send a chat message: it must fail, not go through.</li>
        </ul>
      </Card>

      <Card title="VPN container" icon="dns"
        action={stateInfo ? (
          <div className="flex gap-2">
            {vpn?.plan ? <Badge variant={vpn.plan === "pro" ? "success" : "default"}>{vpn.plan === "pro" ? "Pro" : vpn.plan === "free" ? "Free" : "Custom"}</Badge> : null}
            <Badge variant={stateInfo.variant}>{stateInfo.text}</Badge>
          </div>
        ) : null}>
        <div className="flex flex-col gap-4">
          <p className="text-sm text-text-muted">
            Your VPN provider&apos;s login goes straight to the container. 9Router does not store, log or show it.
            Setup steps are in <code>docker/privacy-tunnel/README.md</code>.
          </p>
          <Input label="Control address" placeholder="http://privacy-tunnel:9000" value={controlUrl} onChange={(e) => setControlUrl(e.target.value)} />
          <Input label="Control token" type="password" value={controlToken} onChange={(e) => setControlToken(e.target.value)}
            placeholder={config.hasControlToken ? "Saved. Type a new token to replace it" : "The TUNNEL_CONTROL_TOKEN you set"} autoComplete="off" />
          <div><Button variant="secondary" onClick={saveControl} loading={saving}>Save control settings</Button></div>

          <div className="border-t border-border-subtle pt-4 flex flex-col gap-3">
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" onClick={() => control("status")} loading={vpnBusy} disabled={!config.controlUrl || !config.hasControlToken}>Check status</Button>
              <Button variant="secondary" onClick={() => control("connect")} loading={vpnBusy} disabled={!config.controlUrl || !config.hasControlToken}>Connect</Button>
              <Button variant="secondary" onClick={() => control("disconnect")} loading={vpnBusy} disabled={!config.controlUrl || !config.hasControlToken}>Disconnect</Button>
            </div>
            {vpn?.message ? <p className="text-sm text-text-muted" role="status">{vpn.message}</p> : null}
          </div>

          <div className="border-t border-border-subtle pt-4 flex flex-col gap-3">
            <h3 className="text-sm font-semibold">Premium account</h3>
            <p className="text-sm text-text-muted">
              Without a login the container uses its free profile (<code>free.ovpn</code>). Signing in with your
              premium account switches it to the Pro profile (<code>pro.ovpn</code>); signing out switches it back.
            </p>
            <Input label="Username" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" />
            <Input label="Password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
            <div>
              <Button onClick={saveAccount} loading={vpnBusy} disabled={!username || !password || !config.controlUrl || !config.hasControlToken}>Sign in and switch to Pro</Button>
              <Button variant="ghost" onClick={signOut} loading={vpnBusy} disabled={!config.controlUrl || !config.hasControlToken} className="ms-2">Sign out (back to Free)</Button>
            </div>
          </div>
        </div>
      </Card>
    </div>
  );
}
