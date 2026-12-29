import assert from "node:assert/strict";
import { test } from "node:test";
import { describeServices, type KubeService } from "../src/index.js";
import { KubeClient } from "../src/kube/client.js";

const first: KubeService = {
  kind: "Service", metadata: { namespace: "sales", name: "receipt" },
  spec: { type: "NodePort", clusterIP: "fd00::5", ports: [{ name: "http", port: 80, nodePort: 31080 }] },
};
const second: KubeService = { metadata: { name: "admin" }, spec: { ports: [{ port: 2020 }] } };

test("ServiceList discovery formats IPv6 authorities and preserves raw template variables", () => {
  const list = { items: [first, second] };
  const services = describeServices(list, { nodeIp: "2001:db8::7", https: true });
  assert.equal(services[0]!.ports[0]!.url, "https://[2001:db8::7]:31080");
  assert.equal(services[1]!.ports[0]!.url, undefined);
  assert.equal(services[1]!.namespace, "default");
  const custom = describeServices(list, { nodeIp: "::1", format: "{{.Name}} via {{.IP}}" });
  assert.equal(custom[0]!.ports[0]!.url, "http/80 via ::1");
  assert.equal(describeServices(list)[0]!.ports[0]!.url, undefined);
  assert.deepEqual(describeServices({ items: null }), []);
});

test("paginated service reads carry opaque continuation tokens and the original selector", async () => {
  const client = new KubeClient({ host: "localhost", port: 8443, ca: "" });
  const pages = [
    { items: [first], metadata: { continue: "first+/=" } },
    { items: null, metadata: { continue: "next" } },
    { items: [second], metadata: { continue: "" } },
  ];
  const tokens: (string | undefined)[] = [];
  client.raw = (_method, _path, options) => {
    assert.equal(options?.query?.labelSelector, "release=007");
    tokens.push(options.query.continue);
    return Promise.resolve({ status: 200, body: JSON.stringify(pages.shift()) });
  };
  try {
    assert.deepEqual(await client.list("/api/v1/services", "release=007"), [first, second]);
    assert.deepEqual(tokens, [undefined, "first+/=", "next"]);
    client.raw = () => Promise.resolve({ status: 200, body: JSON.stringify({ items: [], metadata: { continue: "same" } }) });
    await assert.rejects(client.list("/api/v1/services"), /repeated a list continuation token/);
  } finally {
    client.close();
  }
});
