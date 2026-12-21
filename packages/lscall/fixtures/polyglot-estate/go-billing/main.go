package main

import (
	"log"
	"net"
	"os"

	"github.com/gin-gonic/gin"
	"google.golang.org/grpc"

	pb "github.com/acme/go-billing/gen/billing"
	"github.com/acme/go-billing/internal/events"
	"github.com/acme/go-billing/internal/store"
)

type server struct {
	pb.UnimplementedBillingServer
	payments *store.Payments
}

func main() {
	payments, err := store.Open(os.Getenv("DATABASE_URL"))
	if err != nil {
		log.Fatal(err)
	}

	go events.ConsumeOrders(payments)

	// HTTP API
	r := gin.Default()
	billing := r.Group("/billing")
	{
		billing.POST("/charges", createCharge(payments))
		billing.GET("/charges/:id", getCharge(payments))
	}
	go r.Run(":8080")

	// gRPC API
	lis, err := net.Listen("tcp", ":9090")
	if err != nil {
		log.Fatal(err)
	}
	s := grpc.NewServer()
	pb.RegisterBillingServer(s, &server{payments: payments})
	log.Fatal(s.Serve(lis))
}

func createCharge(p *store.Payments) gin.HandlerFunc {
	return func(c *gin.Context) {
		id, err := p.Insert(c.Request.Context(), c.PostForm("order_id"), 1000)
		if err != nil {
			c.AbortWithStatus(500)
			return
		}
		if err := events.PublishSettled(id); err != nil {
			c.AbortWithStatus(500)
			return
		}
		c.JSON(201, gin.H{"id": id})
	}
}

func getCharge(p *store.Payments) gin.HandlerFunc {
	return func(c *gin.Context) {
		amount, err := p.Get(c.Request.Context(), c.Param("id"))
		if err != nil {
			c.AbortWithStatus(404)
			return
		}
		c.JSON(200, gin.H{"amount": amount})
	}
}
