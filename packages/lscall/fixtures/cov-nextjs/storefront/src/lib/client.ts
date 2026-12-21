export const loadItems = (cartId: string) => fetch(`/api/carts/${cartId}/items`);
export const search = () => fetch("/api/search?q=shoes");
export const docsHome = () => fetch("/api/docs");
