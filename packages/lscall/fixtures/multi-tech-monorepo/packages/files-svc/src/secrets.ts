import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";

const secrets = new SecretsManagerClient({ region: "us-east-1" });

// SIGNING_KEY_SECRET_ID is defined only in the k8s ConfigMap (deploy/k8s/files-svc-configmap.yaml) -> exact
export async function signingKey(): Promise<string> {
  const out = await secrets.send(new GetSecretValueCommand({ SecretId: process.env.SIGNING_KEY_SECRET_ID }));
  return out.SecretString ?? "";
}
