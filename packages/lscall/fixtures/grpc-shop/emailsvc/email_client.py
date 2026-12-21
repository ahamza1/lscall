import grpc
import shop_pb2_grpc


def send():
    channel = grpc.insecure_channel("localhost:8080")
    stub = shop_pb2_grpc.EmailStub(channel)
    stub.SendConfirmation(None)
