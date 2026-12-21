package com.acme.notify;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.reactive.function.client.WebClient;

@Component
public class OrdersClient {
  private final WebClient webClient;

  public OrdersClient(WebClient.Builder builder, @Value("${orders.url}") String ordersUrl) {
    this.webClient = builder.baseUrl(ordersUrl).build();
  }

  public String getOrder(String id) {
    return webClient.get().uri("/orders/{id}", id).retrieve().bodyToMono(String.class).block();
  }
}
