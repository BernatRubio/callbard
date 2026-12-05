import { describe, expect, it } from "vitest";
import { isAllowedInviter } from "./invites.js";

describe("isAllowedInviter", () => {
  it("only allows listed users", () => {
    expect(isAllowedInviter("@a:hs", ["@a:hs"])).toBe(true);
    expect(isAllowedInviter("@b:hs", ["@a:hs"])).toBe(false);
    expect(isAllowedInviter(undefined, ["@a:hs"])).toBe(false);
  });
});
