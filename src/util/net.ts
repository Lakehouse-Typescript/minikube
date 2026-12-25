import { isIPv4 } from "node:net";
import { MinikubeError } from "../errors.js";

/** An IPv4 network. */
export interface Network4 {
  /** First address. */
  address: string;
  /** Prefix length. */
  prefix: number;
  /** `address/prefix`. */
  cidr: string;
  /** First usable address, which the bridge gets. */
  gateway: string;
}

/** Turns `192.168.49.1` into a number. */
export function ipToNumber(ip: string): number {
  if (!isIPv4(ip)) throw new MinikubeError("MK_USAGE", `${JSON.stringify(ip)} is not an IPv4 address`);
  return ip.split(".").reduce((total, part) => total * 256 + Number(part), 0);
}

/** Turns a number into `192.168.49.1`. */
export function numberToIp(value: number): string {
  return [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join(".");
}

/** Parses `address[/prefix]`; `/24` is the default prefix. */
export function parseNetwork(text: string): Network4 {
  const [ip = "", bits, extra] = text.split("/");
  const prefix = bits === undefined ? 24 : Number(bits);
  if (!isIPv4(ip) || extra !== undefined || (bits !== undefined && !/^\d{1,2}$/.test(bits)) || prefix > 32) {
    throw new MinikubeError("MK_USAGE", `${JSON.stringify(text)} is not an IPv4 network: use a form such as 192.168.49.0/24`);
  }
  const size = 2 ** (32 - prefix);
  const first = Math.floor(ipToNumber(ip) / size) * size;
  const address = numberToIp(first);
  return { address, prefix, cidr: `${address}/${prefix}`, gateway: numberToIp(first + 1) };
}

/** Reports whether two networks share an address. */
export function overlaps(left: Network4, right: Network4): boolean {
  const a = ipToNumber(left.address);
  const b = ipToNumber(right.address);
  return a < b + 2 ** (32 - right.prefix) && b < a + 2 ** (32 - left.prefix);
}

/** Reports whether an address lies in one of the private ranges. */
export function isPrivateIp(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const value = ipToNumber(ip);
  return ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"].some((range) => contains(parseNetwork(range), value));
}

/** Reports whether a network holds an address. */
export function contains(network: Network4, ip: string | number): boolean {
  const value = typeof ip === "number" ? ip : ipToNumber(ip);
  const first = ipToNumber(network.address);
  return value >= first && value < first + 2 ** (32 - network.prefix);
}

/** The n-th address after the first one of a network. */
export function addressAt(network: Network4, index: number): string {
  return numberToIp(ipToNumber(network.address) + index);
}
