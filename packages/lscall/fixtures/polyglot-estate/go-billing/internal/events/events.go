package events

import (
	"context"
	"log"

	"github.com/IBM/sarama"
	"github.com/segmentio/kafka-go"
)

const settledTopic = "payments.settled"

type Charger interface {
	Insert(ctx context.Context, orderID string, cents int64) (string, error)
}

// ConsumeOrders reads orders.created and charges each order.
func ConsumeOrders(c Charger) {
	reader := kafka.NewReader(kafka.ReaderConfig{
		Brokers: []string{"kafka:9092"},
		GroupID: "go-billing",
		Topic:   "orders.created",
	})
	defer reader.Close()
	for {
		m, err := reader.ReadMessage(context.Background())
		if err != nil {
			log.Println(err)
			return
		}
		if _, err := c.Insert(context.Background(), string(m.Key), 1000); err != nil {
			log.Println(err)
		}
	}
}

// PublishSettled emits payments.settled through a sarama sync producer.
func PublishSettled(paymentID string) error {
	producer, err := sarama.NewSyncProducer([]string{"kafka:9092"}, sarama.NewConfig())
	if err != nil {
		return err
	}
	defer producer.Close()
	_, _, err = producer.SendMessage(&sarama.ProducerMessage{
		Topic: settledTopic,
		Value: sarama.StringEncoder(paymentID),
	})
	return err
}
