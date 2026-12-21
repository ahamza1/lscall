package main

import (
	"context"
	"net"
	"os"

	"github.com/jackc/pgx/v5/pgxpool"
	"google.golang.org/grpc"

	pb "github.com/example/shop/catalogsvc/genproto"
)

type catalog struct{}

func main() {
	lis, _ := net.Listen("tcp", ":3550")
	srv := grpc.NewServer()
	pb.RegisterCatalogServer(srv, &catalog{})
	srv.Serve(lis)
}

func (c *catalog) ListProducts(ctx context.Context, _ *pb.Empty) (*pb.Products, error) { return nil, nil }
func (c *catalog) GetProduct(ctx context.Context, _ *pb.GetProductRequest) (*pb.Product, error) {
	return nil, nil
}

func load(pool *pgxpool.Pool) {
	table := os.Getenv("TABLE_NAME")
	query := "SELECT id, name, price FROM " + table
	pool.Query(context.Background(), query)
}
