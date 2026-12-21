package com.acme.notify

import org.springframework.kafka.annotation.KafkaListener
import org.springframework.stereotype.Component

@Component
class PaymentsListener(private val repository: NotificationRepository) {

    @KafkaListener(topics = ["payments.settled"], groupId = "java-notify")
    fun onPaymentSettled(orderId: String) {
        repository.save(Notification(orderId, "payment settled"))
    }
}
