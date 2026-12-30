import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";

function privateIp(host: string) {
  return isIPv4(host) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host);
}

// A native listener is explicitly enabled on one assigned address only.
// Prefer physical LAN adapters over virtual ones without excluding VPN users.
export function mobileHosts() {
  const rows = Object.entries(networkInterfaces()).flatMap(([name, list]) =>
    (list ?? []).filter(n => !n.internal && privateIp(n.address)).map(n => ({
      host: n.address,
      rank: Number(/virtual|vmware|docker|vEthernet|vbox|tun\d|tailscale|wsl/i.test(name) || n.address.startsWith("100.")),
    })));
  return [...new Set(rows.sort((a, b) => a.rank - b.rank).map(item => item.host))];
}

export function checkHost(host: string) {
  if (host !== "127.0.0.1" && !mobileHosts().includes(host))
    throw new Error("Use 127.0.0.1 or the private IPv4 address of one local network adapter.");
  return host;
}
