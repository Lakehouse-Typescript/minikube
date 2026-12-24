import assert from "node:assert/strict";
import { X509Certificate, createPrivateKey, createPublicKey } from "node:crypto";
import { createServer, connect } from "node:tls";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { createCertificate, createRsaKey, holdsCertificate, isSignedBy, remainingLifetime, sshPublicKey } from "../src/pki/x509.js";

const HOUR = 3_600_000;

describe("certificates", async () => {
  const authority = await createCertificate({ commonName: "minikubeCA", lifetime: 24 * HOUR, authority: true });
  const other = await createCertificate({ commonName: "minikubeCA", lifetime: 24 * HOUR, authority: true });
  const server = await createCertificate({
    commonName: "minikube", organization: "system:masters", lifetime: HOUR, issuer: authority,
    hosts: ["minikube", "kubernetes.default.svc.cluster.local", "127.0.0.1", "10.96.0.1", "::1", "fd00:10:244::a:1"],
  });

  it("holds what was asked for", () => {
    const certificate = new X509Certificate(server.cert);
    assert.equal(certificate.subject, "O=system:masters\nCN=minikube");
    assert.equal(certificate.issuer, "CN=minikubeCA");
    assert.equal(certificate.ca, false);
    assert.equal(certificate.subjectAltName, "DNS:minikube, DNS:kubernetes.default.svc.cluster.local, IP Address:127.0.0.1, IP Address:10.96.0.1, IP Address:0:0:0:0:0:0:0:1, IP Address:FD00:10:244:0:0:0:A:1");
    assert.deepEqual(certificate.keyUsage, ["1.3.6.1.5.5.7.3.2", "1.3.6.1.5.5.7.3.1"]);
    assert.ok(certificate.checkPrivateKey(createPrivateKey(server.key)));
    assert.ok(new X509Certificate(authority.cert).ca);
  });

  it("has a serial number of its own", () => {
    assert.notEqual(new X509Certificate(authority.cert).serialNumber, new X509Certificate(other.cert).serialNumber);
  });

  it("knows who signed", () => {
    assert.ok(isSignedBy(server.cert, authority.cert));
    assert.ok(!isSignedBy(server.cert, other.cert));
    assert.ok(!isSignedBy("nonsense", authority.cert));
  });

  it("tells how long a certificate lasts", async () => {
    const left = remainingLifetime(server)!;
    assert.ok(left > HOUR - 60_000 && left <= HOUR);
    assert.equal(remainingLifetime({ cert: server.cert, key: other.key }), undefined);
    assert.equal(remainingLifetime({ cert: "", key: "" }), undefined);
    const old = await createCertificate({ commonName: "old", lifetime: -1000, issuer: authority });
    assert.ok(remainingLifetime(old)! < 0);
  });

  it("works for both sides of a connection", async () => {
    const listener = createServer({ cert: server.cert, key: server.key, ca: authority.cert, requestCert: true, rejectUnauthorized: true }, (socket) => {
      socket.on("error", () => undefined);
      socket.end(String(socket.getPeerCertificate().subject.O));
    });
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const { port } = listener.address() as AddressInfo;
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = connect({ host: "127.0.0.1", port, ca: authority.cert, cert: server.cert, key: server.key });
      socket.once("error", reject);
      socket.once("data", (data: Buffer) => resolve(data.toString()));
    });
    listener.close();
    assert.equal(answer, "system:masters");
  });

  it("recognizes certificates in text", () => {
    assert.ok(holdsCertificate(`# comment\n${authority.cert}`));
    assert.ok(!holdsCertificate(authority.key));
    assert.ok(!holdsCertificate("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----"));
  });

  it("writes SSH keys that OpenSSH reads", async () => {
    const key = await createRsaKey();
    const line = sshPublicKey(key);
    assert.match(line, /^ssh-rsa AAAAB3NzaC1yc2EAAAADAQAB[A-Za-z0-9+/]+=*\n$/);
    const { n } = createPublicKey(createPrivateKey(key)).export({ format: "jwk" });
    assert.ok(Buffer.from(line.split(" ")[1]!, "base64").includes(Buffer.from(n!, "base64url")));
  });
});
