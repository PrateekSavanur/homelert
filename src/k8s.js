import { readFileSync, existsSync } from 'fs';
import yaml from 'js-yaml';

const SA_TOKEN_PATH = '/var/run/secrets/kubernetes.io/serviceaccount/token';

export function k8sConfigured() {
  return Boolean(
    process.env.K8S_KUBECONFIG_PATH ||
    (process.env.KUBERNETES_SERVICE_HOST && existsSync(SA_TOKEN_PATH))
  );
}

function getConnection() {
  const kubeconfigPath = process.env.K8S_KUBECONFIG_PATH;
  if (!kubeconfigPath) {
    // Running as a pod: use the mounted ServiceAccount token (re-read each call, it rotates).
    // The cluster CA must be trusted via NODE_EXTRA_CA_CERTS.
    return {
      server: `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT || 443}`,
      token: readFileSync(SA_TOKEN_PATH, 'utf8').trim()
    };
  }

  const kubeconfig = yaml.load(readFileSync(kubeconfigPath, 'utf8'));
  const server = kubeconfig.clusters?.[0]?.cluster?.server;
  if (!server) throw new Error('Invalid kubeconfig: no server');
  return { server, token: kubeconfig.users?.[0]?.user?.token };
}

export async function k8sFetch(path, { method = 'GET', body, contentType = 'application/json', raw = false, timeout = 10000 } = {}) {
  const { server, token } = getConnection();
  const headers = { 'Content-Type': contentType };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${server}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout)
  });

  if (!res.ok) {
    const detail = await res.json().catch(() => null);
    const err = new Error(detail?.message || `K8s API HTTP ${res.status}`);
    err.statusCode = res.status;
    throw err;
  }
  return raw ? res : res.json();
}
