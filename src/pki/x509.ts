import { X509Certificate, createHash, createPrivateKey, createPublicKey, generateKeyPair, randomBytes, sign, type KeyObject } from "node:crypto";
import { isIP } from "node:net";
import { promisify } from "node:util";
import { MinikubeError } from "../errors.js";
import { bits, boolean, explicit, implicit, integer, nullValue, octets, oid, sequence, set, time, utf8 } from "./der.js";

/** A certificate and its key, both as PEM text. */
export interface KeyPair {
  cert: string;
  key: string;
}

/** What goes into a certificate. */
export interface CertificateOptions {
  commonName?: string;
  organization?: string;
  /** How long the certificate is valid, in milliseconds. */
  lifetime: number;
  /** Names and IP addresses the certificate is for. */
  hosts?: readonly string[];
  /** Allow the certificate to sign others. */
  authority?: boolean;
  /** Who signs. The certificate signs itself when this is missing. */
  issuer?: KeyPair;
}

const DAY = 86_400_000;
const SHA256_WITH_RSA = sequence(oid("1.2.840.113549.1.1.11"), nullValue);
const generate = promisify(generateKeyPair);

function name(options: { commonName?: string; organization?: string }): Buffer {
  const attribute = (type: string, value: string | undefined): Buffer[] => (value ? [set(sequence(oid(type), utf8(value)))] : []);
  return sequence(...attribute("2.5.4.10", options.organization), ...attribute("2.5.4.3", options.commonName));
}

function extension(id: string, critical: boolean, value: Uint8Array): Buffer {
  return sequence(oid(id), ...(critical ? [boolean(true)] : []), octets(value));
}

function ipBytes(address: string): Buffer {
  if (isIP(address) === 4) return Buffer.from(address.split(".").map(Number));
  const [head = "", tail] = address.split("::");
  const groups = (part: string | undefined): number[] => (part ? part.split(":").map((group) => Number.parseInt(group, 16)) : []);
  const left = groups(head);
  const right = groups(tail);
  const all = tail === undefined ? left : [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
  return Buffer.from(all.flatMap((group) => [group >> 8, group & 0xff]));
}

function pem(label: string, body: Uint8Array): string {
  const lines = Buffer.from(body).toString("base64").match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

/** Subject of an existing certificate, byte for byte, so that chains always match. */
function subjectOf(certificate: X509Certificate): Buffer {
  const { raw } = certificate;
  const header = (at: number): { start: number; end: number } => {
    let size = raw[at + 1]!;
    let start = at + 2;
    if (size & 0x80) {
      const count = size & 0x7f;
      size = raw.readUIntBE(start, count);
      start += count;
    }
    return { start, end: start + size };
  };
  let at = header(header(0).start).start;
  if (raw[at] === 0xa0) at = header(at).end;
  // serial number, signature algorithm, issuer, validity
  for (let skip = 0; skip < 4; skip++) at = header(at).end;
  return raw.subarray(at, header(at).end);
}

/** Identifier of a key: the SHA-1 of its bits, as RFC 5280 suggests. */
function keyId(publicKey: KeyObject): Buffer {
  const jwk = publicKey.export({ format: "jwk" });
  const number = (value: string | undefined): Buffer => integer(Buffer.from(value ?? "", "base64url"));
  return createHash("sha1").update(sequence(number(jwk.n), number(jwk.e))).digest();
}

/** Makes an RSA key and a certificate for it. */
export async function createCertificate(options: CertificateOptions): Promise<KeyPair> {
  const { publicKey, privateKey } = await generate("rsa", { modulusLength: 2048 });
  const issuerKey = options.issuer ? createPrivateKey(options.issuer.key) : privateKey;
  const issuerName = options.issuer ? subjectOf(new X509Certificate(options.issuer.cert)) : name(options);
  const now = Date.now();
  const serial = randomBytes(16);
  serial[0]! &= 0x7f;
  const hosts = (options.hosts ?? []).map((host) => (isIP(host) ? implicit(7, ipBytes(host)) : implicit(2, Buffer.from(host))));
  const extensions = [
    // digitalSignature and keyEncipherment, plus keyCertSign for an authority
    extension("2.5.29.15", true, options.authority ? bits(Buffer.from([0xa4]), 2) : bits(Buffer.from([0xa0]), 5)),
    extension("2.5.29.37", false, sequence(oid("1.3.6.1.5.5.7.3.2"), oid("1.3.6.1.5.5.7.3.1"))),
    extension("2.5.29.19", true, options.authority ? sequence(boolean(true)) : sequence()),
    ...(options.authority ? [extension("2.5.29.14", false, octets(keyId(publicKey)))] : []),
    ...(options.issuer ? [extension("2.5.29.35", false, sequence(implicit(0, keyId(createPublicKey(issuerKey)))))] : []),
    ...(hosts.length > 0 ? [extension("2.5.29.17", false, sequence(...hosts))] : []),
  ];
  const body = sequence(
    explicit(0, integer(Buffer.from([2]))),
    integer(serial),
    SHA256_WITH_RSA,
    issuerName,
    // One day of slack for nodes whose clock runs behind.
    sequence(time(new Date(now - DAY)), time(new Date(now + options.lifetime))),
    name(options),
    publicKey.export({ type: "spki", format: "der" }),
    explicit(3, sequence(...extensions)),
  );
  const certificate = sequence(body, SHA256_WITH_RSA, bits(sign("sha256", body, issuerKey)));
  return { cert: pem("CERTIFICATE", certificate), key: privateKey.export({ type: "pkcs1", format: "pem" }).toString() };
}

/** How long a certificate is still valid, in milliseconds, or `undefined` when it does not fit the key or cannot be read. */
export function remainingLifetime(pair: KeyPair): number | undefined {
  try {
    const certificate = new X509Certificate(pair.cert);
    if (!certificate.checkPrivateKey(createPrivateKey(pair.key))) return undefined;
    return Date.parse(certificate.validTo) - Date.now();
  } catch {
    return undefined;
  }
}

/** Reports whether one certificate signed another. */
export function isSignedBy(cert: string, authority: string): boolean {
  try {
    const issuer = new X509Certificate(authority);
    return new X509Certificate(cert).verify(issuer.publicKey);
  } catch {
    return false;
  }
}

/** Reports whether text holds at least one certificate. */
export function holdsCertificate(text: string): boolean {
  const block = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(text);
  if (!block) return false;
  try {
    return new X509Certificate(block[0]).raw.length > 0;
  } catch {
    return false;
  }
}

/** Public half of an RSA key in the format of `authorized_keys`. */
export function sshPublicKey(privateKeyPem: string): string {
  const jwk = createPublicKey(createPrivateKey(privateKeyPem)).export({ format: "jwk" });
  if (!jwk.n || !jwk.e) throw new MinikubeError("GUEST_CERT", "the SSH key of the node is not an RSA key");
  const field = (content: Uint8Array): Buffer => {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(content.length);
    return Buffer.concat([size, content]);
  };
  const number = (value: string): Buffer => {
    const bytes = Buffer.from(value, "base64url");
    return field(bytes[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
  };
  return `ssh-rsa ${Buffer.concat([field(Buffer.from("ssh-rsa")), number(jwk.e), number(jwk.n)]).toString("base64")}\n`;
}

/** Makes a new RSA key in PEM form. */
export async function createRsaKey(): Promise<string> {
  const { privateKey } = await generate("rsa", { modulusLength: 2048 });
  return privateKey.export({ type: "pkcs1", format: "pem" }).toString();
}
