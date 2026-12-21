package shop;

import io.grpc.stub.StreamObserver;

public final class AdService {
  private static class AdsImpl extends AdsGrpc.AdsImplBase {
    @Override
    public void getAds(AdRequest req, StreamObserver<AdResponse> responseObserver) {
    }
  }
}
