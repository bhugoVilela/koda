import { expect, it } from "vitest";
import { pick } from "./planLookup";

const plans = [
  { id: "abc123", title: "Koda", ticket: "PAY-7" },
  { id: "def456", title: "Koda assistant" },
  { id: "ghi789", title: "Invoice drawer" },
];

it("finds one by id, whole title, ticket, or a part of its title", () => {
  const found = (text: string) => pick(text, plans, "plan").id;
  expect(["def456", "koda", "pay-7", "drawer"].map(found)).toEqual(["def456", "abc123", "abc123", "ghi789"]);
});

it("says when there's none, or several", () => {
  expect(() => pick("nope", plans, "plan")).toThrow('Koda has no plan "nope".');
  expect(() => pick("a", plans, "plan")).toThrow("could be 3 plans, so give its id: Koda (abc123)");
  expect(() => pick(" ", plans, "plan")).toThrow("Say which plan.");
});
