from locust import HttpUser, task


class Shopper(HttpUser):
    @task
    def index(self):
        self.client.get("/")

    @task
    def browse(self):
        self.client.get("/product/OLJCESPC7Z")

    @task
    def add_to_cart(self):
        self.client.post("/cart", {"product_id": "OLJCESPC7Z", "quantity": 1})
