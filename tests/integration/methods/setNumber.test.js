/**
 * @vitest-environment jsdom
 */
import { initIntlTelInput, teardown, checkFlagSelected, intlTelInput } from "../helpers/helpers";

describe("setNumber method", () => {
  describe("no utils", () => {
    let iti, input, container, utilsBackup;

    beforeEach(() => {
      ({ iti, input, container } = initIntlTelInput());
      utilsBackup = intlTelInput.utils;
      intlTelInput.utils = null;
    });

    afterEach(() => {
      teardown(iti);
      // replace intlTelInput.utils after setting it to null in one of the tests
      intlTelInput.utils = utilsBackup;
    });

    test("sets raw value", () => {
      iti.setNumber("+447733123456");
      expect(input.value).toEqual("7733123456");
    });

    test("updates flag", () => {
      iti.setNumber("+447733123456");
      expect(checkFlagSelected(container, "gb")).toBe(true);
    });
  });

  describe("with utils, numberDisplayFormat=NATIONAL, separateDialCode false", () => {
    let iti, input;
    const options = { numberDisplayFormat: "NATIONAL", separateDialCode: false };

    beforeEach(() => {
      ({ iti, input } = initIntlTelInput({ options }));
    });

    afterEach(() => teardown(iti));

    test("formats to national", () => {
      iti.setNumber("+447733123456");
      expect(input.value).toEqual("07733 123456");
    });
  });

  describe("with utils, numberDisplayFormat=INTERNATIONAL (default)", () => {
    let iti, input;
    const options = { numberDisplayFormat: "INTERNATIONAL" };

    beforeEach(() => {
      ({ iti, input } = initIntlTelInput({ options }));
    });

    afterEach(() => teardown(iti));

    test("formats to intl", () => {
      iti.setNumber("+447733123456");
      expect(input.value).toEqual("7733 123456");
    });
  });

  describe("with utils, number starting with the international dialling prefix of the selected country", () => {
    let iti, input, container;

    afterEach(() => teardown(iti));

    test("resolves the US prefix 011 and selects the country of the number", () => {
      ({ iti, input, container } = initIntlTelInput({ options: { initialCountry: "us" } }));
      iti.setNumber("011447733123456");
      expect(checkFlagSelected(container, "gb")).toBe(true);
      expect(input.value).toEqual("7733 123456");
      expect(iti.getNumber()).toEqual("+447733123456");
    });

    test("resolves the UK prefix 00 and selects the country of the number", () => {
      ({ iti, input, container } = initIntlTelInput({ options: { initialCountry: "gb" } }));
      iti.setNumber("0012025550123");
      expect(checkFlagSelected(container, "us")).toBe(true);
      expect(input.value).toEqual("202-555-0123");
      expect(iti.getNumber()).toEqual("+12025550123");
    });

    test("dispatches countrychange when the prefix leads to another country", () => {
      ({ iti, input, container } = initIntlTelInput({ options: { initialCountry: "us" } }));
      const handler = vi.fn();
      input.addEventListener("countrychange", handler);
      iti.setNumber("011447733123456");
      expect(handler).toHaveBeenCalledTimes(1);
    });

    test("keeps a national number of the selected country as it is", () => {
      ({ iti, input, container } = initIntlTelInput({ options: { initialCountry: "gb" } }));
      iti.setNumber("00447733123456");
      expect(checkFlagSelected(container, "gb")).toBe(true);
      expect(iti.getNumber()).toEqual("+447733123456");
    });
  });
});
