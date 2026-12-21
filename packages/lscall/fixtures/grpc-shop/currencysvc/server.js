const grpc = require("@grpc/grpc-js");
const protoLoader = require("@grpc/proto-loader");

const shopProto = grpc.loadPackageDefinition(protoLoader.loadSync("proto/shop.proto")).shop;
const healthProto = grpc.loadPackageDefinition(protoLoader.loadSync("proto/health.proto")).grpc.health.v1;

function convert(call, callback) {}
function check(call, callback) {}

const server = new grpc.Server();
server.addService(shopProto.Currency.service, { convert });
server.addService(healthProto.Health.service, { check });
