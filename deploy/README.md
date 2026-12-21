# Cavix self-host

Four ways to run it, smallest first:

| Where | What | Guide |
|---|---|---|
| Render | the free blueprint | [`render.yaml`](../render.yaml), GUIDE section 8D |
| One server | Docker Compose with its own Postgres, Redis and HTTPS | [`oracle/README.md`](oracle/README.md) |
| Kubernetes | this page | below |
| Kubernetes, air-gapped | this page | below |

## Layout
```
deploy/
  oracle/            one box: compose file, installer, backups, the Dockerfiles
  helm/cavix/        Helm chart: edge, orchestrator, control-plane, in-cluster model,
                     deny-all-egress NetworkPolicy, hardened pods
  terraform/         namespace + secrets + helm_release (cluster-agnostic)
  sign-images.sh     cosign signing + offline verification
```

You bring **Postgres** and **Redis**; the chart does not create them.

## 1. Build the images

From the root of the repo. The two Node services share one image.
```bash
REG=registry.internal/cavix TAG=0.3.0
docker build -f deploy/oracle/Dockerfile.node -t $REG/control-plane:$TAG -t $REG/orchestrator:$TAG .
docker build -f deploy/oracle/Dockerfile.edge -t $REG/edge:$TAG .
for i in control-plane orchestrator edge; do docker push $REG/$i:$TAG; done
```
Air-gapped also needs `model-runtime`: any OpenAI-compatible server (vLLM, for
example) with your model's weights inside it. Then sign them:
```bash
COSIGN_PASSWORD=... deploy/sign-images.sh $REG $TAG cosign.key
```

## 2. Create the secret
```bash
kubectl create namespace cavix
kubectl -n cavix create secret generic cavix-secrets \
  --from-literal=DATABASE_URL='postgres://cavix:PASSWORD@cavix-postgres:5432/cavix' \
  --from-literal=CAVIX_REDIS_URL='redis://:PASSWORD@cavix-redis:6379' \
  --from-literal=CAVIX_SESSION_SECRET=$(openssl rand -hex 32) \
  --from-literal=CAVIX_SECRET_KEY=$(openssl rand -hex 32) \
  --from-literal=CAVIX_INTERNAL_TOKEN=$(openssl rand -hex 32) \
  --from-literal=CAVIX_WEBHOOK_SECRET=$(openssl rand -hex 32) \
  --from-literal=CAVIX_ADMIN_EMAILS=you@company.com
```
**Keep a copy of `CAVIX_SECRET_KEY`.** It decrypts every stored key; without it a
restored database has lost them all. The other keys the secret may hold are listed
in [`values.yaml`](helm/cavix/values.yaml).

## 3a. Install on a connected cluster
```bash
helm lint deploy/helm/cavix
helm install cavix deploy/helm/cavix -n cavix \
  --set airGapped=false --set image.registry=$REG --set image.tag=$TAG \
  --set ingress.enabled=true --set ingress.host=cavix.company.com \
  --set ingress.tlsSecretName=cavix-tls
```

## 3b. Install air-gapped
```bash
helm install cavix deploy/helm/cavix -n cavix \
  --set image.registry=$REG --set image.tag=$TAG \
  --set ingress.enabled=true --set ingress.host=cavix.bank.local \
  --set scm.gitlabUrl=https://gitlab.bank.local \
  --set scm.egressCidrs='{10.20.0.15/32}'
```
`airGapped=true` is the default. It renders `cavix-default-deny-egress`
(`egress: []`) and runs the in-cluster model. The only addresses outside the
cluster that can be reached are the ones you put in `scm.egressCidrs`, for the
code host in your own network, and the chart refuses a `/0` there.

The orchestrator runs under the `gvisor` RuntimeClass, because it executes code
from the pull requests it reviews. On a cluster without gVisor, install it or set
`sandbox.runtimeClassName=""` and read the note beside it.

Terraform does steps 2 and 3 together, given the same values:
```bash
cd deploy/terraform
terraform init
terraform apply -var image_registry=$REG -var image_tag=$TAG -var-file=secrets.tfvars
```

## Prove nothing leaves the cluster
```bash
kubectl -n cavix get networkpolicy cavix-default-deny-egress -o yaml   # egress: []
kubectl -n cavix exec deploy/cavix-orchestrator -- \
  sh -c 'wget -T3 -qO- https://api.anthropic.com || echo BLOCKED'      # BLOCKED
```
Two independent layers enforce this. The **NetworkPolicy** (in the network plugin,
which has to be one that enforces policies: Calico, Cilium) drops the packet. The
**egress guard** in both Node services refuses any host that is not the model, the
dashboard, or a code host you named, and logs the list when it starts. See
`docs/compliance/AIR_GAPPED_DATA_FLOW.md`.

## The license file

An offline Ed25519 license can be mounted from the `cavix-license` secret, and
`@cavix/license` verifies one with no network. The running services do not check
it yet: nothing is switched off without one.

## Validation
`helm lint` and
`helm template cavix deploy/helm/cavix | kubectl apply --dry-run=server -n cavix -f -`
check the chart against the API server before you install. CI renders it in both
modes on every push.
