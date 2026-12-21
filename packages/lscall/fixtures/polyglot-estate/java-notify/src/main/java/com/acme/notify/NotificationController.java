package com.acme.notify;

import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/notifications")
public class NotificationController {
  private final NotificationRepository repository;

  public NotificationController(NotificationRepository repository) {
    this.repository = repository;
  }

  @PostMapping
  public Notification create(@RequestBody NotificationRequest req) {
    return repository.save(new Notification(req.orderId(), req.message()));
  }

  public record NotificationRequest(String orderId, String message) {}
}
