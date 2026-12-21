import grpc
import shop_pb2_grpc
from grpc_health.v1 import health_pb2_grpc


class EmailService(shop_pb2_grpc.EmailServicer):
    def SendConfirmation(self, request, context):
        return None

    def Check(self, request, context):
        return None


def serve():
    server = grpc.server(None)
    service = EmailService()
    shop_pb2_grpc.add_EmailServicer_to_server(service, server)
    health_pb2_grpc.add_HealthServicer_to_server(service, server)
    server.start()
