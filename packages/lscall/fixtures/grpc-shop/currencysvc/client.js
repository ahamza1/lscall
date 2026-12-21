// manual smoke-test client
const grpc = require("@grpc/grpc-js");
const protoLoader = require("@grpc/proto-loader");
const shopProto = grpc.loadPackageDefinition(protoLoader.loadSync("proto/shop.proto")).shop;
const client = new shopProto.Currency("localhost:7000", grpc.credentials.createInsecure());
client.convert({}, () => {});
