package main

import (
	"context"
	"net"

	"google.golang.org/grpc"
	healthpb "google.golang.org/grpc/health/grpc_health_v1"

	pb "github.com/example/shop/checkoutsvc/genproto"
)

type checkout struct{}

func main() {
	lis, _ := net.Listen("tcp", ":5050")
	srv := grpc.NewServer()
	svc := &checkout{}
	pb.RegisterCheckoutServer(srv, svc)
	healthpb.RegisterHealthServer(srv, svc)
	srv.Serve(lis)
}

func (c *checkout) PlaceOrder(ctx context.Context, req *pb.PlaceOrderRequest) (*pb.PlaceOrderResponse, error) {
	conn, _ := grpc.Dial("cartsvc:7070")
	pb.NewCartClient(conn).EmptyCart(ctx, &pb.EmptyCartRequest{})
	pb.NewCurrencyClient(conn).Convert(ctx, &pb.ConvertRequest{})
	pb.NewEmailClient(conn).SendConfirmation(ctx, &pb.SendRequest{})
	return nil, nil
}

func (c *checkout) Check(ctx context.Context, req *healthpb.HealthCheckRequest) (*healthpb.HealthCheckResponse, error) {
	return nil, nil
}
