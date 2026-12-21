package com.acme.notify;

import com.acme.billing.v1.BillingGrpc;
import com.acme.billing.v1.ChargeReply;
import com.acme.billing.v1.ChargeRequest;
import io.grpc.ManagedChannel;
import io.grpc.ManagedChannelBuilder;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

@Component
public class BillingClient {
  private final ManagedChannel channel;

  public BillingClient(@Value("${billing.grpc.target}") String target) {
    this.channel = ManagedChannelBuilder.forTarget(target).usePlaintext().build();
  }

  public String charge(String orderId, long cents) {
    ChargeRequest req = ChargeRequest.newBuilder().setOrderId(orderId).setAmountCents(cents).build();
    ChargeReply reply = BillingGrpc.newBlockingStub(channel).charge(req);
    return reply.getChargeId();
  }
}
