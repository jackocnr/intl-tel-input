import * as withUtils from "intl-tel-input/intlTelInputWithUtils";
import * as core from "intl-tel-input";

describe("intlTelInputWithUtils exports", () => {
  test("has the same named exports as intlTelInput", () => {
    const named = Object.keys(core).filter((name) => name !== "default");
    expect(named).toContain("NUMBER_TYPE");
    for (const name of named) {
      expect(withUtils).toHaveProperty(name);
    }
  });
});
