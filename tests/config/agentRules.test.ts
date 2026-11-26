import { expect, it } from "vitest";
import board from "@/next.config";
import landing from "@/templates/landing/next.config";

it("disables generated agent instructions in both applications", () => {
  expect(board.agentRules).toBe(false);
  expect(landing.agentRules).toBe(false);
});
