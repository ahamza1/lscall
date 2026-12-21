import { Controller, Post } from "@nestjs/common";

@Controller("refunds")
export class RefundsController {
  @Post(":id")
  refund() {
    return { ok: true };
  }
}
