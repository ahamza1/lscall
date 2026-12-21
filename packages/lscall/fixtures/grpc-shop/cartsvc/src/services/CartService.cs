using System.Threading.Tasks;
using Grpc.Core;

namespace cartsvc.services
{
    public class CartService : Shop.Cart.CartBase
    {
        public override Task<Empty> AddItem(AddItemRequest request, ServerCallContext context) { return null; }
        public override Task<CartView> GetCart(GetCartRequest request, ServerCallContext context) { return null; }
        public override Task<Empty> EmptyCart(EmptyCartRequest request, ServerCallContext context) { return null; }
    }
}
