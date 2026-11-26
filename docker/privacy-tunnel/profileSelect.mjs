// Which OpenVPN profile the container should use, and which "plan" that represents.
//
//   pro.ovpn      used when VPN account credentials are present (a premium login)
//   free.ovpn     used when there are no credentials (the free setup)
//   profile.ovpn  single-profile setups (older layout): plan is "custom"
//
// So signing in with a premium account switches free -> pro, and signing out switches back.
// Pure function: the caller passes what exists on disk.

export function selectProfile({ dir = "/vpn", exists, hasCredentials }) {
  const pro = `${dir}/pro.ovpn`;
  const free = `${dir}/free.ovpn`;
  const single = `${dir}/profile.ovpn`;

  if (exists(pro) && hasCredentials) return { file: pro, plan: "pro" };
  if (exists(free)) return { file: free, plan: "free" };
  if (exists(single)) return { file: single, plan: "custom" };
  // Only a pro profile exists and nobody is signed in: pick it so the status can ask for the login
  if (exists(pro)) return { file: pro, plan: "pro" };
  return null;
}

/** Credentials from the environment, or from files (Docker secrets). Returns null when unset/invalid. */
export function credentialsFromEnv(env, readFile) {
  const read = (name) => {
    const direct = env[name];
    if (direct) return direct;
    const file = env[`${name}_FILE`];
    if (!file) return "";
    try { return String(readFile(file)).replace(/\r?\n$/, ""); } catch { return ""; }
  };
  const username = read("TUNNEL_USERNAME");
  const password = read("TUNNEL_PASSWORD");
  const bad = (v) => !v || v.length > 256 || /[\u0000-\u001f\u007f]/.test(v);
  if (bad(username) || bad(password)) return null;
  return { username, password };
}
