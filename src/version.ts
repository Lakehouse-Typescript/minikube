/** Version of this package. A test keeps it equal to package.json. */
export const VERSION = "0.1.1";

/** The minikube release whose on-disk formats, defaults and CLI this package follows. */
export const MINIKUBE_VERSION = "v1.39.0";

/** Node image used by the Docker and Podman drivers, pinned by digest. */
export const KIC_BASE_IMAGE =
  "gcr.io/k8s-minikube/kicbase:v0.0.51@sha256:4a1c825b61479e6c898851ea66f13c620aaeab6002746e95067fc2c4b38a0b24";

/** Mirrors tried in order when the main registry cannot serve {@link KIC_BASE_IMAGE}. */
export const KIC_FALLBACK_IMAGES: readonly string[] = [
  "docker.io/kicbase/stable:v0.0.51@sha256:4a1c825b61479e6c898851ea66f13c620aaeab6002746e95067fc2c4b38a0b24",
];

/** Schema version of the preloaded image tarballs. */
export const PRELOAD_VERSION = "v18";

/** Kubernetes version used when none is asked for. */
export const DEFAULT_KUBERNETES_VERSION = "v1.37.0";

/** Kubernetes version that `latest` resolves to. */
export const NEWEST_KUBERNETES_VERSION = "v1.38.0";

/** Oldest Kubernetes version that starts without `force`. */
export const OLDEST_KUBERNETES_VERSION = "v1.28.0";

/** Marker version of a cluster that runs no Kubernetes at all. */
export const NO_KUBERNETES_VERSION = "v0.0.0";
