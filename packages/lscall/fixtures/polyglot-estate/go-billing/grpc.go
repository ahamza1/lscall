package main

import (
	"context"

	pb "github.com/acme/go-billing/gen/billing"
)

func (s *server) Charge(ctx context.Context, req *pb.ChargeRequest) (*pb.ChargeReply, error) {
	id, err := s.payments.Insert(ctx, req.OrderId, req.AmountCents)
	if err != nil {
		return nil, err
	}
	return &pb.ChargeReply{PaymentId: id}, nil
}
