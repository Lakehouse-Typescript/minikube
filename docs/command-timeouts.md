# Bound a command on a running cluster

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md)

With an existing cluster handle, give each command its own budget in milliseconds.

```ts
import { Minikube } from "minikube";

const cluster = await new Minikube().cluster("demo");
const result = await cluster.exec(["hostname"], { timeout: 5_000 });
console.log(result.stdout.toString());
```

The local command runner sends SIGTERM to its child process when the timer
expires. If the child is still running five seconds later, the runner sends
SIGKILL. A timeout raises a command error with the output captured so far.
An abort signal can stop the same wait earlier.

The cluster stays available for the next command. Work submitted to a remote
service has its own lifetime. Check that service before retrying a command
that changes state, and use its cancellation API to stop submitted work.
