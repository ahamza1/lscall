package main

import (
	"context"
	"net/http"

	"github.com/gorilla/mux"
	"google.golang.org/grpc"

	pb "github.com/example/shop/frontend/genproto"
)

type frontendServer struct {
	catalog pb.CatalogClient
	cart    pb.CartClient
	ads     pb.AdsClient
}

func main() {
	conn, _ := grpc.Dial("catalogsvc:3550")
	svc := &frontendServer{catalog: pb.NewCatalogClient(conn), cart: pb.NewCartClient(conn), ads: pb.NewAdsClient(conn)}
	r := mux.NewRouter()
	r.HandleFunc("/", svc.home).Methods(http.MethodGet, http.MethodHead)
	r.HandleFunc("/product/{id}", svc.product).Methods(http.MethodGet)
	r.HandleFunc("/cart", svc.viewCart).Methods(http.MethodGet)
	r.HandleFunc("/cart", svc.addToCart).Methods(http.MethodPost)
	r.HandleFunc("/_healthz", func(w http.ResponseWriter, _ *http.Request) {})
	api := r.PathPrefix("/api").Subrouter()
	api.HandleFunc("/products", svc.home).Methods("GET")
	http.ListenAndServe(":8080", r)
}

func (fe *frontendServer) home(w http.ResponseWriter, r *http.Request) {
	fe.catalog.ListProducts(context.Background(), &pb.Empty{})
	fe.ads.GetAds(context.Background(), &pb.AdRequest{})
}
func (fe *frontendServer) product(w http.ResponseWriter, r *http.Request) {
	fe.catalog.GetProduct(context.Background(), &pb.GetProductRequest{})
}
func (fe *frontendServer) viewCart(w http.ResponseWriter, r *http.Request) {
	fe.cart.GetCart(context.Background(), &pb.GetCartRequest{})
}
func (fe *frontendServer) addToCart(w http.ResponseWriter, r *http.Request) {
	fe.cart.AddItem(context.Background(), &pb.AddItemRequest{})
}
