import os
import grpc
import shop_pb2_grpc


class Recommend(shop_pb2_grpc.RecommendServicer):
    def ListRecommendations(self, request, context):
        return catalog_stub.ListProducts(None)


channel = grpc.insecure_channel(os.environ.get("CATALOG_ADDR", "catalogsvc:3550"))
catalog_stub = shop_pb2_grpc.CatalogStub(channel)
server = grpc.server(None)
shop_pb2_grpc.add_RecommendServicer_to_server(Recommend(), server)
