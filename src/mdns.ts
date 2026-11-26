// Advertise a friendly Bonjour name (default lanes.local) for this server on macOS, using the
// built-in `dns-sd`. It registers a proxy host record pointing at the Mac's current LAN IP and
// re-registers if that IP changes (new Wi-Fi, DHCP renewal). Disable with LANES_MDNS_NAME="".
import type { Subprocess } from "bun";

function currentIP(): string | null {
  try {
    const route = Bun.spawnSync(["route", "-n", "get", "default"]).stdout.toString();
    const iface = route.match(/interface:\s*(\S+)/)?.[1];
    if (!iface) return null;
    const ip = Bun.spawnSync(["ipconfig", "getifaddr", iface]).stdout.toString().trim();
    return /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip : null;
  } catch {
    return null;
  }
}

export function advertise(port: number): string | null {
  const name = (process.env.LANES_MDNS_NAME ?? "lanes").trim().replace(/\.local\.?$/, "");
  if (!name || process.platform !== "darwin" || !Bun.which("dns-sd")) return null;
  if (!/^[a-z0-9-]{1,63}$/i.test(name)) {
    console.warn(`LANES_MDNS_NAME "${name}" isn't a valid host label; not advertising`);
    return null;
  }
  const host = `${name}.local`;
  let child: Subprocess | null = null;
  let ip: string | null = null;

  const register = () => {
    const next = currentIP();
    if (next === ip && child && child.exitCode === null) return;
    child?.kill();
    child = null;
    ip = next;
    if (!ip) return; // offline; try again on the next tick
    // dns-sd -P <service name> <type> <domain> <port> <host> <ip>: keeps running while registered.
    child = Bun.spawn(["dns-sd", "-P", "Lanes", "_http._tcp", "local", String(port), host, ip], {
      stdout: "ignore",
      stderr: "ignore",
    });
  };

  register();
  setInterval(register, 30_000).unref();
  const stop = () => child?.kill();
  process.on("exit", stop);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => { stop(); process.exit(0); });
  return host;
}
