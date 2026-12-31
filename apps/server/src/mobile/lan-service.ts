import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";

const GROUP = "224.0.0.251";
const PORT = 5353;
const SERVICE = "_savalet._tcp.local";
const address = (ip: string) => Buffer.from(ip.split(".").map(Number));
function name(text: string) {
  return Buffer.concat([...text.split(".").map(label => Buffer.from(String.fromCharCode(label.length) + label, "ascii")), Buffer.alloc(1)]);
}
function record(owner: string, type: number, value: Buffer, ttl: number) {
  const header = Buffer.alloc(10);
  header.writeUInt16BE(type);
  header.writeUInt16BE(type === 12 ? 1 : 0x8001, 2);
  header.writeUInt32BE(ttl, 4);
  header.writeUInt16BE(value.length, 8);
  return Buffer.concat([name(owner), header, value]);
}

// Only a fixed service type is browsable. No names, grants, pairing code
// or device metadata. Android still has to verify the *full* TLS fingerprint.
export function advertisement(pin: string, ip: string, port: number, ttl = 60) {
  const label = "sv-" + pin.slice(0, 16);
  const instance = label + "." + SERVICE;
  const host = label + ".local";
  const header = Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 3]);
  const srv = Buffer.alloc(6);
  srv.writeUInt16BE(port, 4);
  return Buffer.concat([header, record(SERVICE, 12, name(instance), ttl),
    record(instance, 33, Buffer.concat([srv, name(host)]), ttl),
    record(instance, 16, Buffer.from([0]), ttl), record(host, 1, address(ip), ttl)]);
}

// Narrow mDNS question reader. Reject malformed or compressed questions
// instead of following pointers, and never echo the peer's data.
export function browsing(packet: Buffer, pin: string) {
  if (packet.length < 17 || packet.length > 4096 || packet[2] !== 0) return false;
  let offset = 12;
  for (let n = Math.min(16, packet.readUInt16BE(4)); n > 0; n--) {
    const labels = [];
    while (packet[offset]) {
      const size = packet[offset++]!;
      if (size > 63 || offset + size > packet.length || labels.length >= 16) return false;
      labels.push(packet.toString("latin1", offset, offset + size));
      offset += size;
    }
    if (++offset + 4 > packet.length) return false;
    const query = labels.join(".").toLowerCase();
    const type = packet.readUInt16BE(offset);
    const internet = (packet.readUInt16BE(offset + 2) & 0x7fff) === 1;
    offset += 4;
    const label = "sv-" + pin.slice(0, 16);
    if (internet && (query === SERVICE && [12, 255].includes(type) ||
      query === label + "." + SERVICE && [16, 33, 255].includes(type) ||
      query === label + ".local" && [1, 255].includes(type))) return true;
  }
  return false;
}

export function answerDiscovery(pin: string, ip: string, port: number) {
  const nic = Object.values(networkInterfaces()).flat().find(n => n?.address === ip && !n.internal);
  if (!nic || ip === "127.0.0.1") return () => {};
  const mask = address(nic.netmask).readUInt32BE(0);
  const subnet = address(ip).readUInt32BE(0) & mask;
  const socket = createSocket({ type: "udp4", reuseAddr: true });
  const packet = advertisement(pin, ip, port);
  let closed = false, joined = false, last = 0;
  function close() {
    if (closed) return;
    closed = true;
    try {
      if (joined && last) socket.send(advertisement(pin, ip, port, 0), PORT, GROUP, () => socket.close());
      else socket.close();
    } catch { /* interface already gone */ }
  }
  socket.unref();
  socket.on("error", close);
  socket.on("message", (request, from) => {
    if (!joined || closed || from.port !== PORT || from.address === ip || Date.now() - last < 1000 ||
        (address(from.address).readUInt32BE(0) & mask) !== subnet || !browsing(request, pin)) return;
    last = Date.now();
    socket.send(packet, PORT, GROUP);
  });
  // Name discovery is optional. A busy UDP port must not prevent direct
  // HTTPS or an already approved relay from working.
  try {
    socket.bind(PORT, () => {
      if (closed) return;
      try {
        socket.setMulticastInterface(ip);
        socket.setMulticastTTL(255);
        socket.addMembership(GROUP, ip);
        joined = true;
      } catch { close(); }
    });
  } catch { close(); }
  return close;
}
