package store

import (
	"context"
	"database/sql"

	_ "github.com/lib/pq"
)

type Payments struct {
	db *sql.DB
}

func Open(dsn string) (*Payments, error) {
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		return nil, err
	}
	return &Payments{db: db}, nil
}

func (p *Payments) Insert(ctx context.Context, orderID string, cents int64) (string, error) {
	var id string
	err := p.db.QueryRowContext(ctx, "INSERT INTO payments (order_id, amount_cents) VALUES ($1, $2) RETURNING id", orderID, cents).Scan(&id)
	return id, err
}

func (p *Payments) Get(ctx context.Context, id string) (int64, error) {
	var cents int64
	err := p.db.QueryRowContext(ctx, "SELECT amount_cents FROM payments WHERE id = $1", id).Scan(&cents)
	return cents, err
}
