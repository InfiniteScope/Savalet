import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";

function privateIp(host: string) {
  return isIPv4(host) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host);
}

type Adapter = { address: string; internal: boolean; netmask: string };
export function rankedHosts(interfaces: Record<string, Adapter[] | undefined>, automatic: boolean) {
  const rows = Object.entries(interfaces).flatMap(([name, list]) =>
    (list ?? []).filter(n => !n.internal && privateIp(n.address)).map(n => {
      const physical = /^(wi-?fi|wlan|ethernet|无线|以太网|en\d|en[opsx]|eth\d|wl[opsx])/i.test(name);
      const overlay = /tailscale|zerotier|wireguard/i.test(name);
      const virtual = /virtual|vmware|docker|vEthernet|vbox|wsl|hyper-v|vet[h]|^br-|virbr|(?:^|[-_ ])u?tu[np]|vgate|loopback|bridge|clash|wintun/i.test(name)
        || n.netmask === "255.255.255.255";
      const rank = overlay ? 2 : virtual ? 3 : physical ? 0 : 1;
      return { host: n.address, rank };
    }));
  return [...new Set(rows.filter(n => !automatic || n.rank !== 3)
    .sort((a, b) => a.rank - b.rank).map(item => item.host))];
}

export function mobileHosts(automatic = false) {
  return rankedHosts(networkInterfaces(), automatic);
}

export function checkHost(host: string) {
  if (host !== "127.0.0.1" && !mobileHosts().includes(host))
    throw new Error("Use 127.0.0.1 or the private IPv4 address of one local network adapter.");
  return host;
}
