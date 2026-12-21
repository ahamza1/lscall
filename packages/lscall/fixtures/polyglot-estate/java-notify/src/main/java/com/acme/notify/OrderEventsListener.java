package com.acme.notify;

import org.springframework.kafka.annotation.KafkaListener;
import org.springframework.stereotype.Component;

@Component
public class OrderEventsListener {
  private final OrdersClient orders;
  private final BillingClient billing;
  private final NotificationRepository repository;

  public OrderEventsListener(OrdersClient orders, BillingClient billing, NotificationRepository repository) {
    this.orders = orders;
    this.billing = billing;
    this.repository = repository;
  }

  @KafkaListener(topics = "orders.created", groupId = "java-notify")
  public void onOrderCreated(String orderId) {
    String order = orders.getOrder(orderId);
    billing.charge(orderId, 0L);
    repository.save(new Notification(orderId, "order received: " + order));
  }
}
