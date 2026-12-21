package com.acme.notify;

import jakarta.persistence.Entity;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "notifications")
public class Notification {
  @Id @GeneratedValue private Long id;
  private String orderId;
  private String message;

  protected Notification() {}

  public Notification(String orderId, String message) {
    this.orderId = orderId;
    this.message = message;
  }
}
