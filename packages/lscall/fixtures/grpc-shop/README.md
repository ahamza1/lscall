# grpc-shop fixture

Original code modeled on the *shape* of GoogleCloudPlatform/microservices-demo, to pin the
behaviours that repo exposed (see tests/golden-grpc-shop.test.ts):

- one shared `protos/` folder (no code) plus vendored copies inside currencysvc and adsvc
- manifest names that differ from folder names (adsvc `rootProject.name = "shopads"`,
  currencysvc package.json `grpc-currency-service`), a csproj under `cartsvc/src/`, and Python
  services marked only by `requirements.txt` / `Dockerfile`
- gRPC servers and clients in Go, C#, Node, Python and Java
- per-workload Kubernetes env with a template placeholder (`CATALOG_TABLE_NAME_VAL`) and another
  workload defining the same variable
- gorilla/mux routes, a Locust load generator, Redis via StackExchange, test clients, health checks
