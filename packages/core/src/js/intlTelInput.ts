import allCountries, { type Country, type Iso2, isIso2 } from "./data.js";
import {
  defaults,
  normaliseOptions,
  applyOptionSideEffects,
  validateOptions,
} from "./core/options.js";
import type {
  UtilsLoader,
  ItiUtils,
  NumberFormat,
  NumberType,
  ValidationError,
  AllOptions,
  SomeOptions,
  SelectedCountry,
} from "./types/public-api.js";
import { getNumeric } from "./helpers/string.js";
import UI from "./core/ui.js";
import {
  processAllCountries,
  processDialCodes,
  sortCountries,
  generateCountryNames,
} from "./data/country-data.js";
import {
  buildSearchTokens,
  type SearchTokensMap,
} from "./core/countrySearch.js";
import { hasRegionlessDialCode } from "./data/intl-regionless.js";
import {
  stripSeparateDialCode,
  formatNumberAsYouType,
} from "./format/formatting.js";
import { computeNewCaretPosition } from "./format/caret.js";
import { isRegionlessNanp } from "./data/nanp-regionless.js";
import type { ItiEventMap, StrictRejectReason } from "./types/events.js";
import {
  EVENTS,
  REGEX,
  DATA_KEYS,
  UK,
  INPUT_TYPES,
  DIAL_CODE,
  E164_MAX_DIGITS,
  US,
  NUMBER_FORMAT,
  NUMBER_TYPE,
  VALIDATION_ERROR,
  PLACEHOLDER_POLICY,
  COUNTRY_SELECTOR_MODE,
} from "./constants.js";
// Re-export the enum constant objects so consumers can write
// VALIDATION_ERROR.TOO_SHORT / NUMBER_TYPE.MOBILE / NUMBER_FORMAT.E164 /
// PLACEHOLDER_POLICY.POLITE / COUNTRY_SELECTOR_MODE.DROPDOWN instead of
// typo-prone bare strings — especially useful in plain JS where the literal
// union types don't apply.
export {
  NUMBER_FORMAT,
  NUMBER_TYPE,
  VALIDATION_ERROR,
  PLACEHOLDER_POLICY,
  COUNTRY_SELECTOR_MODE,
} from "./constants.js";
import { Numerals } from "./core/numerals.js";
import type { ForEachInstanceArgsMap } from "./types/forEachInstanceArgsMap.js";

type StrictPasteSnapshot = {
  pastedRaw: string;
  value: string;
  selectionStart: number;
  selectionEnd: number;
};

// Re-export the full public type surface, so consumers who resolve
// "intl-tel-input" to this source file (via tsconfig paths) see the same
// exports as consumers of the bundled dist/js/intlTelInput.d.ts. Without
// these re-exports dist is broader than source, because dts-bundle-generator
// hoists every reachable type to the top level of the dist output while the
// source file only exposes what's explicitly re-exported. Keep this list in
// sync with what dist exports; scripts/typecheck-dts.ts is the smoke test.
export type { Iso2, Country } from "./data.js";
export type { UiTranslations } from "./locale/types.js";
export type { ForEachInstanceArgsMap } from "./types/forEachInstanceArgsMap.js";
export type {
  AllOptions,
  SomeOptions,
  SelectedCountry,
  UtilsLoader,
  ItiClassNames,
  ItiSlot,
  ItiUtils,
  ArrayValues,
  NumberFormat,
  NumberType,
  ValidationError,
  ValueOf,
} from "./types/public-api.js";

declare global {
  interface HTMLInputElement {
    iti?: Iti;
  }
}

//* These vars persist through all instances of the core library.
let nextId = 0;

const ensureUtils = (methodName: string): void => {
  if (!intlTelInput.utils) {
    throw new Error(
      `intlTelInput.utils is required for ${methodName}(). See: https://intl-tel-input.com/docs/utils`,
    );
  }
};

//* Mimics Promise.withResolvers (ES2024) for older runtimes (Safari < 17.4, Node < 21).
type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};
const createDeferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

//* This is our core library class that we will create an instance of
export class Iti {
  //* PUBLIC FIELDS - READONLY
  //* Can't be private as it's called from intlTelInput convenience wrapper.
  public readonly id: number;
  // accessed externally via iti.promise.then(...)
  public readonly promise: Promise<void>;

  //* PRIVATE FIELDS
  readonly #ui: UI;
  readonly #options: AllOptions;
  readonly #isAndroid: boolean;
  // country data
  readonly #countries: Country[];
  readonly #dialCodeMaxLength: number;
  readonly #dialCodeToIso2Map: Record<string, Iso2[]>;
  readonly #dialCodes: Set<string>;
  readonly #countryByIso2: Map<Iso2, Country>;
  #searchTokens!: SearchTokensMap;

  #selectedCountry: Country | null = null;
  #maxCoreNumberLength: number | null = null;
  #fallbackCountryIso2!: Iso2;
  // is this instance still active (not destroyed)
  #isActive = true;
  #abortController!: AbortController;
  #numerals!: Numerals;
  //* Tracks whether the user has typed/pasted their own formatting chars, so AYT-formatting should back off.
  #userOverrideFormatting = false;
  #strictPasteSnapshot: StrictPasteSnapshot | null = null;

  #autoCountryDeferred?: Deferred<void>;
  #utilsDeferred?: Deferred<void>;

  public constructor(input: HTMLInputElement, customOptions: SomeOptions = {}) {
    this.id = nextId++;

    UI.validateInput(input);
    const validatedOptions = validateOptions(customOptions);

    //* Process specified options / defaults.
    this.#options = { ...defaults, ...validatedOptions } as AllOptions;
    normaliseOptions(this.#options);
    applyOptionSideEffects(this.#options);

    this.#ui = new UI(input, this.#options, this.id);
    this.#isAndroid =
      typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);
    this.#numerals = new Numerals(input.value);
    this.promise = this.#createInitPromise(this.#options);

    //* Process onlyCountries or excludeCountries array if present.
    this.#countries = processAllCountries(this.#options);

    //* Generate this.dialCodes and this.dialCodeToIso2Map.
    const { dialCodes, dialCodeMaxLength, dialCodeToIso2Map } =
      processDialCodes(this.#countries);
    this.#dialCodes = dialCodes;
    this.#dialCodeMaxLength = dialCodeMaxLength;
    this.#dialCodeToIso2Map = dialCodeToIso2Map;

    //* Build fast iso2 -> country map for O(1) lookups (used by setSelectedCountry).
    this.#countryByIso2 = new Map(this.#countries.map((c) => [c.iso2, c]));

    this.#init();
  }

  #getTelInputValue(): string {
    const inputValue = this.#ui.telInputEl.value.trim();
    return this.#numerals.normalise(inputValue);
  }

  #setTelInputValue(asciiValue: string): void {
    this.#ui.telInputEl.value = this.#numerals.denormalise(asciiValue);
  }

  #createInitPromise(options: AllOptions): Promise<void> {
    const { initialCountry, initialCountryLookup, loadUtils } = options;
    //* Only run the lookup when there is no explicit initialCountry — explicit country wins.
    const needsAutoCountryDeferred =
      !initialCountry && Boolean(initialCountryLookup);
    const needsUtilsDeferred = Boolean(loadUtils) && !intlTelInput.utils;

    //* These promises get resolved when their individual requests complete.
    //* This way the dev can do something like iti.promise.then(...) to know when all requests are complete.
    if (needsAutoCountryDeferred) {
      this.#autoCountryDeferred = createDeferred<void>();
    }
    if (needsUtilsDeferred) {
      this.#utilsDeferred = createDeferred<void>();
    }

    return Promise.all([
      this.#autoCountryDeferred?.promise,
      this.#utilsDeferred?.promise,
    ]).then(() => {});
  }

  #init(): void {
    // init event controller
    this.#abortController = new AbortController();

    //* Process the country data: country name translations, countryOrder etc.
    this.#processCountryData();

    //* generate the markup.
    this.#ui.buildMarkup(this.#countries, this.#searchTokens);

    //* Set the initial state of the input value and the selected country.
    this.#setInitialState();

    //* Start all of the event listeners: input keydown, selectedCountryEl click.
    this.#initListeners();

    //* Utils script, and auto country.
    this.#startAsyncLoads();

    if (this.#options.dropdownAlwaysOpen) {
      this.openCountrySelector();
    }
  }

  //********************
  //*  PRIVATE METHODS
  //********************

  //* Prepare all of the country data, including onlyCountries, excludeCountries, countryOrder options.
  #processCountryData(): void {
    //* Generate country names using Intl.DisplayNames
    generateCountryNames(this.#countries, this.#options);

    //* Sort countries by countryOrder option (if present), then name.
    sortCountries(this.#countries, this.#options);

    //* Precompute country search tokens (kept off the Country object since they're search-only).
    this.#searchTokens = buildSearchTokens(this.#countries);
  }

  //* Set the initial state of the input value and the selected country by:
  //* 1. Extracting a dial code from the given number
  //* 2. Using explicit initialCountry
  #setInitialState(overrideAutoCountry: boolean = false): void {
    //* Fix firefox bug: when first load page (with input with value set to number with intl dial code)
    //* and initialising core library removes the dial code from the input, then refresh page,
    //* and we try to init core library again but this time on number without dial code so show globe icon.
    const attributeValueRaw = this.#ui.telInputEl.getAttribute("value");
    const attributeValue = this.#numerals.normalise(attributeValueRaw ?? "");
    const inputValue = this.#getTelInputValue();
    const useAttribute =
      attributeValue &&
      attributeValue.startsWith("+") &&
      (!inputValue || !inputValue.startsWith("+"));
    const value = useAttribute ? attributeValue : inputValue;

    const dialCode = this.#getDialCode(value);
    const isRegionlessNanpNumber = isRegionlessNanp(value);
    const { initialCountry, initialCountryLookup } = this.#options;
    const isAutoCountry = !initialCountry && Boolean(initialCountryLookup);
    //* If auto country has already been loaded (e.g. from a previous instance), use it synchronously to avoid a broken initial state.
    const resolvedInitialCountry =
      isAutoCountry && intlTelInput.autoCountry
        ? intlTelInput.autoCountry
        : initialCountry;
    const doingAutoCountryLookup =
      isAutoCountry && !overrideAutoCountry && !intlTelInput.autoCountry;
    const isValidInitialCountry = isIso2(resolvedInitialCountry);

    if (dialCode) {
      if (isRegionlessNanpNumber) {
        //* For regionless NANP numbers, we can't tell from the number which country to select, so defer to initialCountry, else auto country lookup, else default to US.
        if (isValidInitialCountry) {
          this.#updateSelectedCountry(resolvedInitialCountry);
        } else if (!doingAutoCountryLookup) {
          this.#updateSelectedCountry(US.ISO2);
        }
      } else {
        //* Pre-select initialCountry so that for numbers from a range shared between multiple countries (e.g. +358 4xx mobile, shared between FI and AX), we stick with the user's preference instead of defaulting to the main country.
        if (isValidInitialCountry) {
          this.#updateSelectedCountry(resolvedInitialCountry);
        }
        this.#updateCountryFromNumber(value);
      }
    } else if (isValidInitialCountry) {
      this.#updateSelectedCountry(resolvedInitialCountry);
    } else if (!doingAutoCountryLookup) {
      //* No valid dial code, no valid initialCountry, and no country lookup, so default to empty (globe icon).
      this.#updateSelectedCountry("");
    }

    //* Format - note this wont be run after updateDialCode as that's only called if no value.
    if (value) {
      const resolvedValue = this.#resolveInternationalPrefix(value);
      if (resolvedValue !== value) {
        this.#updateCountryFromNumber(resolvedValue);
      }
      this.#updateValueFromNumber(resolvedValue);
    }
  }

  //* Initialise the main event listeners: input keyup, and click selected country.
  #initListeners(): void {
    this.#bindAllTelInputListeners();

    if (this.#options.countrySelectorMode !== COUNTRY_SELECTOR_MODE.OFF) {
      this.#ui.bindAllInitialCountrySelectorListeners(
        this.#abortController!.signal,
        () => this.openCountrySelector(),
        () => this.#closeCountrySelectorInternal(),
      );
    }
    this.#ui.bindHiddenInputSubmitListener(
      this.#abortController!.signal,
      () => this.getNumber(),
      () => this.#selectedCountry?.iso2 || "",
    );
  }

  //* Init requests: utils script / initial country lookup.
  #startAsyncLoads(): void {
    //* (1) UTILS SCRIPT — deferred only exists when loadUtils was set and utils aren't loaded yet.
    if (this.#utilsDeferred) {
      const { loadUtils } = this.#options;
      const doAttachUtils = () => {
        //* Catch and ignore any errors to prevent unhandled-promise failures.
        //* The error from `attachUtils()` is also surfaced in each instance's
        //* `promise` property, so it's not getting lost by being ignored here.
        intlTelInput.attachUtils(loadUtils!).catch(() => {});
      };

      //* If the core library is being initialised after the window.load event has already been fired.
      if (intlTelInput.documentReady()) {
        doAttachUtils();
      } else {
        //* Wait until the load event so we don't block any other requests e.g. the flags image.
        window.addEventListener("load", doAttachUtils, {
          signal: this.#abortController!.signal,
        });
      }
    }

    //* (2) AUTO COUNTRY — deferred only exists when initialCountryLookup is set and no explicit initialCountry was provided.
    if (this.#autoCountryDeferred) {
      //* Don't bother with IP lookup if we already have a selected country.
      if (this.#selectedCountry) {
        this.#autoCountryDeferred.resolve();
      } else {
        this.#loadAutoCountry();
      }
    }
  }

  //* Perform the initial country lookup.
  async #loadAutoCountry(): Promise<void> {
    //* 3 options:
    //* 1) Already loaded (we're done)
    //* 2) Another instance has already started loading (do nothing - just wait for loading callback to fire)
    //* 3) Not already started loading (start)
    if (intlTelInput.autoCountry) {
      this.#handleAutoCountryLoaded();
      return;
    }

    this.#ui.setLoading(true);

    //* Don't do this twice!
    if (intlTelInput.startedLoadingAutoCountry) {
      return;
    }
    intlTelInput.startedLoadingAutoCountry = true;

    if (typeof this.#options.initialCountryLookup === "function") {
      //* Cap the wait so a hanging lookup (e.g. fetch with no timeout against a flaky IP service) doesn't leave the loading spinner up forever.
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      try {
        const iso2 = await Promise.race([
          this.#options.initialCountryLookup(),
          new Promise<never>((_, reject) => {
            timeoutId = setTimeout(
              () => reject(new Error("intl-tel-input: initialCountryLookup timed out after 10s")),
              10000,
            );
          }),
        ]);
        const iso2Lower = typeof iso2 === "string" ? iso2.toLowerCase() : "";
        if (!isIso2(iso2Lower)) {
          //* Reset so a later instance with a different lookup can retry.
          intlTelInput.startedLoadingAutoCountry = false;
          Iti.forEachInstance("handleAutoCountryFailure");
          return;
        }
        intlTelInput.autoCountry = iso2Lower;
        //* Tell all instances the auto country is ready.
        //* UPDATE: use setTimeout in case their initialCountryLookup function resolves straight away
        //* (e.g. if they have already done the lookup somewhere else). Using
        //* setTimeout means that the current thread of execution will finish before executing
        //* this, which allows the core library to finish initialising.
        setTimeout(() => Iti.forEachInstance("handleAutoCountryLoaded"));
      } catch {
        //* Reset so a later instance with a different lookup can retry — important for both timeouts and rejections.
        intlTelInput.startedLoadingAutoCountry = false;
        Iti.forEachInstance("handleAutoCountryFailure");
      } finally {
        if (timeoutId !== undefined) {
          clearTimeout(timeoutId);
        }
      }
    }
  }

  #openCountrySelectorWithPlus(): void {
    this.openCountrySelector();
    this.#ui.prefillSearchWithPlus();
  }

  //* Delete the character just typed (the one immediately before the caret). Used by Android workarounds where we can't preventDefault on keydown.
  #removeJustTypedChar(inputValue: string): number {
    const currentCaretPos = this.#ui.telInputEl.selectionStart || 0;
    const valueBeforeCaret = inputValue.substring(0, currentCaretPos - 1);
    const valueAfterCaret = inputValue.substring(currentCaretPos);
    this.#setTelInputValue(valueBeforeCaret + valueAfterCaret);
    return currentCaretPos - 1;
  }

  //* Initialize the tel input listeners.
  #bindAllTelInputListeners(): void {
    this.#bindInputListener();
    this.#bindKeydownListener();
    this.#bindStrictPasteListener();
  }

  //* Android workaround for handling plus when separateDialCode enabled (as impossible to handle with keydown/keyup, for which e.key always returns "Unidentified", see https://stackoverflow.com/q/59584061/217866)
  #handleAndroidPlusKey(inputValue: string): void {
    this.#removeJustTypedChar(inputValue);
    this.#openCountrySelectorWithPlus();
  }

  //* Android strictMode workaround: the keydown-based filter can't block these because e.key is "Unidentified" on Android virtual keyboards, so strip them here on input.
  #handleAndroidStrictReject(inputValue: string, rejectedInput: string): void {
    const newCaretPos = this.#removeJustTypedChar(inputValue);
    this.#ui.telInputEl.setSelectionRange(newCaretPos, newCaretPos);
    this.#ui.playStrictRejectAnimation();
    this.#dispatchEvent(EVENTS.STRICT_REJECT, {
      source: "key",
      rejectedInput,
      reason: "invalid",
    });
  }

  //* Format the input value using libphonenumber's AYT formatter, preserving caret position (called after an input event).
  #formatAsYouType(inputValue: string, isDeleteForwards: boolean): void {
    const currentCaretPos = this.#ui.telInputEl.selectionStart || 0;
    const valueBeforeCaret = inputValue.substring(0, currentCaretPos);
    const relevantCharsBeforeCaret = valueBeforeCaret.replace(
      REGEX.NON_PLUS_NUMERIC_GLOBAL,
      "",
    ).length;
    const fullNumber = this.#getFullNumber();
    const formattedValue = formatNumberAsYouType(
      fullNumber,
      inputValue,
      intlTelInput.utils,
      this.#selectedCountry,
      this.#options.separateDialCode,
    );
    const newCaretPos = computeNewCaretPosition(
      relevantCharsBeforeCaret,
      formattedValue,
      currentCaretPos,
      isDeleteForwards,
    );
    // Preserve user's numeral set in displayed value
    this.#setTelInputValue(formattedValue);
    // WARNING: calling setSelectionRange triggers a focus on iOS
    this.#ui.telInputEl.setSelectionRange(newCaretPos, newCaretPos);
  }

  //* If separateDialCode AND typed dial code (e.g. from paste or autofill, or from typing a dial code when countrySearch disabled), then remove the typed dial code.
  //* Only strip when a full dial code is actually present — otherwise a lone typed "+" (or partial prefix) would get erased.
  #stripTypedDialCode(inputValue: string): void {
    if (
      inputValue.startsWith("+") &&
      this.#selectedCountry &&
      this.#getDialCode(inputValue)
    ) {
      const cleanNumber = stripSeparateDialCode(
        inputValue,
        true,
        true,
        this.#selectedCountry,
      );
      this.#setTelInputValue(cleanNumber);
    }
  }

  #bindInputListener(): void {
    //* If the initial value contains any alpha chars (e.g. the extension separator "ext."), then set the override, as libphonenumber's AYT-formatter cannot handle alphas.
    this.#userOverrideFormatting = REGEX.ALPHA_UNICODE.test(
      this.#getTelInputValue(),
    );
    //* This handles individual key presses as well as cut/paste events
    //* the advantage of the "input" event over "keyup" etc is that "input" only fires when the value changes,
    //* whereas "keyup" fires even for shift key, arrow key presses etc.
    this.#ui.telInputEl.addEventListener(
      "input",
      this.#handleInputEvent as EventListener,
      {
        signal: this.#abortController!.signal,
      },
    );
  }

  //* On input event: (1) Update selected country, (2) Format-as-you-type.
  //* Note that this fires AFTER the input is updated.
  #handleInputEvent = (e: InputEvent): void => {
    const {
      strictMode,
      formatAsYouType,
      separateDialCode,
      countrySelectorMode,
      countrySearch,
    } = this.#options;
    //* This listener receives both native InputEvents (from typing) and synthetic CustomEvents (from setNumber/setSelectedCountry), so we read detail via a cast.
    const detail = e?.detail as unknown as
      | Record<string, unknown>
      | null
      | undefined;
    //* Skip re-entry from our own synthetic input events fired after a country change —
    //* selectListItem/setSelectedCountry have already done the country + formatting work.
    if (detail?.["isCountryChange"]) {
      return;
    }
    let inputValue = this.#getTelInputValue();
    const isPaste = e?.inputType === INPUT_TYPES.PASTE;
    const isStrictPaste = strictMode && isPaste;

    //* Android workaround for handling plus when separateDialCode enabled
    if (
      this.#isAndroid &&
      !isPaste &&
      e?.data === "+" &&
      separateDialCode &&
      countrySelectorMode !== COUNTRY_SELECTOR_MODE.OFF &&
      countrySearch
    ) {
      this.#handleAndroidPlusKey(inputValue);
      return;
    }

    //* Android strictMode workaround: the keydown-based filter can't block these
    if (
      this.#isAndroid &&
      !isPaste &&
      strictMode &&
      (e?.data === " " || e?.data === "-" || e?.data === ".")
    ) {
      this.#handleAndroidStrictReject(inputValue, e.data);
      return;
    }

    if (isStrictPaste) {
      const didRejectPaste = this.#handleStrictPasteInputEvent();
      if (didRejectPaste) {
        return;
      }
      inputValue = this.#getTelInputValue();
    }

    //* Update selected country.
    if (this.#updateCountryFromNumber(inputValue)) {
      this.#dispatchCountryChangeEvent();
      //* Also dispatch a synthetic input event so input-only listeners (validation, framework wrappers) re-read the country after we update it — the original input event's listeners ran before us with the stale country.
      this.#dispatchEvent(EVENTS.INPUT, { isCountryChange: true });
    }

    //* If user types their own formatting char (not a plus or a numeric), or they paste something, then set the override.
    const isFormattingChar =
      !isStrictPaste && e?.data && REGEX.NON_PLUS_NUMERIC.test(e.data);
    const isNonStrictPaste = isPaste && inputValue && !strictMode;
    if (isFormattingChar || isNonStrictPaste) {
      this.#userOverrideFormatting = true;
    } else if (!REGEX.NON_PLUS_NUMERIC.test(inputValue)) {
      //* If user removes all formatting chars, then reset the override.
      this.#userOverrideFormatting = false;
    }

    //* Handle format-as-you-type, unless userOverrideFormatting, or isSetNumber.
    // only do formatAsYouType if userNumeralSet is ascii as too complicated to maintain caret position with RTL numeral sets - when these numbers contain spaces, they're treated as words, and so they get reversed in a way that breaks our calculations
    if (
      formatAsYouType &&
      !this.#userOverrideFormatting &&
      !detail?.["isSetNumber"] &&
      this.#numerals.isAscii()
    ) {
      this.#formatAsYouType(
        inputValue,
        e?.inputType === INPUT_TYPES.DELETE_FORWARD,
      );
    }

    //* Strip any typed dial code when separateDialCode enabled
    if (separateDialCode) {
      this.#stripTypedDialCode(inputValue);
    }
  };

  #bindKeydownListener(): void {
    const { strictMode, separateDialCode } = this.#options;
    if (!strictMode && !separateDialCode) {
      return;
    }
    this.#ui.telInputEl.addEventListener("keydown", this.#handleKeydownEvent, {
      signal: this.#abortController!.signal,
    });
  }

  //* On keydown event: (1) if strictMode then prevent invalid characters, (2) if separateDialCode then handle plus key
  //* Note that this fires BEFORE the input is updated.
  #handleKeydownEvent = (e: KeyboardEvent): void => {
    const { strictMode, separateDialCode, countrySelectorMode, countrySearch } =
      this.#options;
    //* Only interested in actual character presses, rather than ctrl, alt, command, arrow keys, delete/backspace, cut/copy/paste etc.
    if (!e.key || e.key.length !== 1 || e.altKey || e.ctrlKey || e.metaKey) {
      return;
    }

    //* If separateDialCode, handle the plus key differently: open the country selector and put plus in the search input instead.
    if (separateDialCode && countrySelectorMode !== COUNTRY_SELECTOR_MODE.OFF && countrySearch && e.key === "+") {
      e.preventDefault();
      this.#openCountrySelectorWithPlus();
      return;
    }
    //* If strictMode disabled: do nothing, else: enforce strictMode by preventing invalid characters.
    if (!strictMode) {
      return;
    }

    const inputValue = this.#getTelInputValue();
    const alreadyHasPlus = inputValue.startsWith("+");
    const isInitialPlus =
      !alreadyHasPlus &&
      this.#ui.telInputEl.selectionStart === 0 &&
      e.key === "+";
    const normalisedKey = this.#numerals.normalise(e.key);
    const isNumeric = /^[0-9]$/.test(normalisedKey);
    const isAllowedChar = separateDialCode
      ? isNumeric
      : isInitialPlus || isNumeric;

    // insert the new character in the right place
    const input = this.#ui.telInputEl;
    const selStart = input.selectionStart;
    const selEnd = input.selectionEnd;
    const before = inputValue.slice(0, selStart ?? undefined);
    const after = inputValue.slice(selEnd ?? undefined);
    const newValue = before + normalisedKey + after;
    const newFullNumber = this.#buildFullNumber(newValue);

    //* Always enforce the E.164 ceiling, which no valid number can exceed. This is the only cap when there's no country-specific max (e.g. no selected country, so we're in the empty/globe state), and a backstop when there is one, as getCoreNumber returns empty for anything it fails to parse, which would otherwise leave the length unbounded.
    let hasExceededMaxLength =
      getNumeric(newFullNumber).length > E164_MAX_DIGITS;
    if (
      !hasExceededMaxLength &&
      intlTelInput.utils &&
      this.#maxCoreNumberLength
    ) {
      const coreNumber = intlTelInput.utils.getCoreNumber(
        newFullNumber,
        this.#selectedCountry?.iso2,
      );
      hasExceededMaxLength = coreNumber.length > this.#maxCoreNumberLength;
    }

    const newCountry = this.#resolveCountryChangeFromNumber(newFullNumber);
    const isChangingDialCode = newCountry !== null;

    // ignore the char if (1) it's not an allowed char, or (2) this new char will exceed the max length and this char will not change the selected country and it's not the initial plus (aka they're starting to type a dial code)
    if (
      !isAllowedChar ||
      (hasExceededMaxLength && !isChangingDialCode && !isInitialPlus)
    ) {
      this.#ui.playStrictRejectAnimation();
      this.#dispatchEvent(EVENTS.STRICT_REJECT, {
        source: "key",
        rejectedInput: e.key,
        reason: !isAllowedChar ? "invalid" : "max-length",
      });
      e.preventDefault();
    }
  };

  #bindStrictPasteListener(): void {
    // Sanitise pasted values in strictMode
    if (!this.#options.strictMode) {
      return;
    }

    this.#ui.telInputEl.addEventListener("paste", this.#handleStrictPasteEvent, {
      signal: this.#abortController!.signal,
    });
  }

  // In strict mode, remember paste details before the browser inserts the pasted text.
  // The actual sanitisation runs on the following input event so native paste stays enabled.
  #handleStrictPasteEvent = (e: ClipboardEvent): void => {
    const input = this.#ui.telInputEl;
    const inputValue = this.#getTelInputValue();
    this.#strictPasteSnapshot = {
      pastedRaw: e.clipboardData?.getData("text") ?? "",
      value: inputValue,
      selectionStart: input.selectionStart ?? inputValue.length,
      selectionEnd: input.selectionEnd ?? inputValue.length,
    };
  };

  // Handle paste input events when strictMode is enabled by sanitising the pasted content after
  // the browser inserts it, and rejecting it entirely if it would result in an invalid number.
  #handleStrictPasteInputEvent(): boolean {
    const input = this.#ui.telInputEl;
    const pasteSnapshot = this.#strictPasteSnapshot;
    this.#strictPasteSnapshot = null;
    if (!pasteSnapshot) {
      return false;
    }

    const pastedRaw = pasteSnapshot.pastedRaw;
    const originalValue = pasteSnapshot.value;
    const selStart = pasteSnapshot.selectionStart;
    const selEnd = pasteSnapshot.selectionEnd;
    const before = originalValue.slice(0, selStart);
    const after = originalValue.slice(selEnd);
    const iso2 = this.#selectedCountry?.iso2;

    const pasted = this.#numerals.normalise(pastedRaw);
    // only allow a plus in the pasted content if there's not already one in the input, or the existing one is selected to be replaced by the pasted content
    const initialCharSelected = selStart === 0 && selEnd > 0;
    const allowLeadingPlus =
      !originalValue.startsWith("+") || initialCharSelected;
    // just numerics and pluses
    const allowedChars = pasted.replace(REGEX.NON_PLUS_NUMERIC_GLOBAL, "");
    const hasLeadingPlus = allowedChars.startsWith("+");
    // just numerics
    const numerics = allowedChars.replace(/\+/g, "");
    const sanitised =
      hasLeadingPlus && allowLeadingPlus ? `+${numerics}` : numerics;
    let newValue = before + sanitised + after;

    // track the most-severe modification reason to emit as strict:reject at the end
    let rejectReason: StrictRejectReason | null =
      sanitised !== pasted ? "invalid" : null;

    // Reject super long pastes upfront, before any libphonenumber work.
    // E.164 caps numbers at 15 digits; 30 leaves headroom for formatting chars.
    if (newValue.length > 30) {
      this.#rejectStrictPasteAsTooLong(pasteSnapshot);
      return true;
    }

    // Always enforce the E.164 ceiling, which no valid number can exceed. This is the only cap when
    // there's no country-specific max (e.g. no selected country, so we're in the empty/globe state,
    // or utils are not loaded), and a backstop when there is one, as the getCoreNumber checks below
    // can't measure a number they can't parse.
    const excessDigits =
      getNumeric(this.#buildFullNumber(newValue)).length - E164_MAX_DIGITS;
    if (excessDigits > 0) {
      // if they try to paste too many digits in the middle, then just ignore the paste entirely
      if (selEnd !== originalValue.length) {
        this.#rejectStrictPasteAsTooLong(pasteSnapshot);
        return true;
      }
      // else they pasted too many digits at the end, so just trim the excess
      newValue = newValue.slice(0, newValue.length - excessDigits);
      rejectReason = "max-length";
    }

    // utils.getCoreNumber doesn't work for very short numbers, so only bother checking once we have a few chars
    // (fixes bug where you couldn't paste the first digit of a number)
    if (
      this.#maxCoreNumberLength &&
      newValue.length > 5 &&
      intlTelInput.utils
    ) {
      let coreNumber = intlTelInput.utils!.getCoreNumber(newValue, iso2);

      // utils.getCoreNumber returns empty string for very long numbers
      // if this is the case, keep trimming the new value until we have a valid core number (or nothing left)
      while (coreNumber.length === 0 && newValue.length > 0) {
        newValue = newValue.slice(0, -1);
        coreNumber = intlTelInput.utils!.getCoreNumber(newValue, iso2);
      }
      // if no valid core number can be found, then just ignore the paste (defensive path for pathologically long input)
      if (!coreNumber) {
        this.#rejectStrictPasteAsTooLong(pasteSnapshot);
        return true;
      }
      if (coreNumber.length > this.#maxCoreNumberLength) {
        if (selEnd === originalValue.length) {
          // if they try to paste too many digits at the end, then just trim the excess
          const trimLength = coreNumber.length - this.#maxCoreNumberLength;
          newValue = newValue.slice(0, newValue.length - trimLength);
          rejectReason = "max-length";
        } else {
          // if they try to paste too many digits in the middle, then just ignore the paste entirely
          this.#rejectStrictPasteAsTooLong(pasteSnapshot);
          return true;
        }
      }
    }
    // preserve pasted numeral set in display
    this.#setTelInputValue(newValue);
    const caretPos = selStart + sanitised.length;
    input.setSelectionRange(caretPos, caretPos);

    if (rejectReason) {
      // If the paste had content but every character was stripped, treat it as a whole-input rejection.
      if (pasted.length > 0 && sanitised.length === 0) {
        this.#ui.playStrictRejectAnimation();
      }
      this.#dispatchEvent(EVENTS.STRICT_REJECT, {
        source: "paste",
        rejectedInput: pastedRaw,
        reason: rejectReason,
      });
    }
    return false;
  }

  // Reject a paste entirely because it would exceed the max length, restoring the previous value.
  #rejectStrictPasteAsTooLong(pasteSnapshot: StrictPasteSnapshot): void {
    this.#ui.playStrictRejectAnimation();
    this.#dispatchEvent(EVENTS.STRICT_REJECT, {
      source: "paste",
      rejectedInput: pasteSnapshot.pastedRaw,
      reason: "max-length",
    });
    this.#restoreValueBeforeStrictPaste(pasteSnapshot);
  }

  #restoreValueBeforeStrictPaste(pasteSnapshot: StrictPasteSnapshot): void {
    this.#setTelInputValue(pasteSnapshot.value);
    this.#ui.telInputEl.setSelectionRange(
      pasteSnapshot.selectionStart,
      pasteSnapshot.selectionEnd,
    );
  }

  //* Adhere to the input's maxlength attr.
  #truncateToMaxLength(number: string): string {
    const max = Number(this.#ui.telInputEl.getAttribute("maxlength"));
    return max && number.length > max ? number.substring(0, max) : number;
  }

  //* Trigger a custom event on the input (typed via ItiEventMap).
  #dispatchEvent<K extends keyof ItiEventMap>(
    name: K,
    detailProps: ItiEventMap[K] = {} as ItiEventMap[K],
  ): void {
    const e = new CustomEvent(name, {
      bubbles: true,
      cancelable: true,
      detail: detailProps,
    });
    this.#ui.telInputEl.dispatchEvent(e);
  }

  //* Open the country selector. Bail if already open — otherwise the existing AbortController gets overwritten
  //* and its listeners leak. Reachable via openCountrySelectorWithPlus when dropdownAlwaysOpen is set.
  //* Public so consumers can programmatically open the country selector.
  public openCountrySelector(): void {
    if (this.#ui.isCountrySelectorOpen()) {
      return;
    }
    this.#ui.openCountrySelector(
      (li) => this.#selectListItem(li),
      () => this.#closeCountrySelectorInternal(),
    );
    this.#dispatchEvent(EVENTS.OPEN_COUNTRY_SELECTOR);
  }

  //* Update the input's value to the given number (format first if possible)
  //* NOTE: this is called from setInitialState, handleUtilsLoaded and setNumber.
  #updateValueFromNumber(fullNumber: string): void {
    const { numberDisplayFormat, separateDialCode } = this.#options;
    let number = fullNumber;
    if (intlTelInput.utils && this.#selectedCountry) {
      const isRegionless = hasRegionlessDialCode(fullNumber);
      //* Preserve user-typed national format: if no leading `+` and not separateDialCode, keep national.
      //* numberDisplayFormat is a dev preference for synthetic display (placeholders, setNumber, initial values),
      //* it shouldn't override what the user actually typed.
      const preserveUserNational =
        !number.startsWith("+") && !separateDialCode;
      const useNational =
        (numberDisplayFormat === NUMBER_FORMAT.NATIONAL && !isRegionless) ||
        preserveUserNational;
      let format: NumberFormat;
      if (useNational) {
        format = NUMBER_FORMAT.NATIONAL;
      } else if (
        numberDisplayFormat === NUMBER_FORMAT.E164 &&
        !isRegionless
      ) {
        format = NUMBER_FORMAT.E164;
      } else {
        format = NUMBER_FORMAT.INTERNATIONAL;
      }
      number = intlTelInput.utils.formatNumber(
        number,
        this.#selectedCountry?.iso2,
        format,
      );
    }

    number = this.#prepareNumberForInput(number);
    this.#setTelInputValue(number);
  }

  //* Check if need to select a new country based on the given number
  //* Note: called from setInitialState, keyup handler, setNumber.
  #updateCountryFromNumber(fullNumber: string): boolean {
    const iso2 = this.#resolveCountryChangeFromNumber(fullNumber);
    if (iso2 !== null) {
      return this.#updateSelectedCountry(iso2);
    }
    return false;
  }

  // if there is a selected country, and the number doesn't start with a dial code, then add it
  #withDialCodePrefix(number: string): string {
    const dialCode = this.#selectedCountry?.dialCode;
    const nationalPrefix = this.#selectedCountry?.nationalPrefix;
    const alreadyHasPlus = number.startsWith("+");
    if (alreadyHasPlus || !dialCode) {
      return number;
    }
    //* Don't remove "nationalPrefix" digit if separateDialCode is enabled, as it can be part of a valid area code e.g. in Russia then have area codes starting with 8, which is also the national prefix digit.
    const hasPrefix =
      nationalPrefix &&
      number.startsWith(nationalPrefix) &&
      !this.#options.separateDialCode;
    const cleanNumber = hasPrefix ? number.substring(1) : number;
    return `+${dialCode}${cleanNumber}`;
  }

  //* A number can start with the international dialling prefix of the selected country instead of a plus
  //* (e.g. "011 44 ..." in the US, "00 44 ..." in the UK). libphonenumber resolves that prefix when formatting,
  //* so the formatted number would start with "+44" while the selected country would still be the US, and the
  //* dial code stripping / country matching would then work on the wrong number. Resolve the prefix to a plus
  //* number up front when it leads to a different country; national numbers are returned as they are.
  #resolveInternationalPrefix(number: string): string {
    const iso2 = this.#selectedCountry?.iso2;
    if (!intlTelInput.utils || !iso2 || number.startsWith("+")) {
      return number;
    }
    const e164 = intlTelInput.utils.formatNumber(number, iso2, NUMBER_FORMAT.E164);
    if (!e164.startsWith("+")) {
      return number;
    }
    const dialCode = getNumeric(this.#getDialCode(e164));
    return dialCode && dialCode !== this.#selectedCountry?.dialCode ? e164 : number;
  }

  //* Get the new country iso2 (or "" for empty/globe state) based on the input number, or return null if no change.
  #resolveCountryChangeFromNumber(fullNumber: string): Iso2 | "" | null {
    const plusIndex = fullNumber.indexOf("+");
    //* If it contains a plus, discard any chars before it e.g. accidental space char.
    //* This keeps the selected country auto-updating correctly, which we want as
    //* libphonenumber's validation/getNumber methods will ignore these chars anyway.
    let number = plusIndex > 0 ? fullNumber.substring(plusIndex) : fullNumber;
    const selectedIso2 = this.#selectedCountry?.iso2;

    //* Ensure the number starts with the dial code (if there is a selected country), for getDialCode to work properly (e.g. if number is entered in national format, or with separateDialCode enabled)
    number = this.#withDialCodePrefix(number);

    //* Try and extract valid dial code (plus area code digits) from input.
    const dialCodeMatch = this.#getDialCode(number, true);
    const numeric = getNumeric(number);
    if (dialCodeMatch) {
      // we have a match, so we WILL be selecting a country (unless it's already selected)
      const dialCodeMatchNumeric = getNumeric(dialCodeMatch);
      const iso2Codes = this.#dialCodeToIso2Map[dialCodeMatchNumeric];

      // SINGLE country found for the typed dialcode/areacode
      if (iso2Codes.length === 1) {
        // if it's already selected, then no change
        if (iso2Codes[0] === selectedIso2) {
          return null;
        }
        // it's not already selected, so change
        return iso2Codes[0];
      }

      // MULTIPLE countries found for the typed dialcode/areacode
      return this.#resolveCountryChangeFromMultiMatch(
        iso2Codes,
        dialCodeMatchNumeric,
        numeric,
      );
    } else if (number.startsWith("+") && numeric.length) {
      //* NO DIAL CODE MATCH
      //* If the user is still typing a prefix of the currently selected country's dial code, don't change yet.
      const currentDial = this.#selectedCountry?.dialCode || "";
      if (currentDial && currentDial.startsWith(numeric)) {
        return null;
      }
      //* Already in the empty state, so no change (e.g. they're typing more digits after an invalid dial code).
      if (!selectedIso2) {
        return null;
      }
      //* Invalid dial code (or prefix of a different country), so empty.
      return "";
    } else if (
      (!number || number === "+") &&
      !selectedIso2 &&
      this.#fallbackCountryIso2
    ) {
      //* If no selected country, and user either clears the input, or just types a plus, then show default.
      return this.#fallbackCountryIso2;
    }
    return null;
  }

  //* Resolve the country when multiple countries share the matched dial code.
  #resolveCountryChangeFromMultiMatch(
    iso2Codes: Iso2[],
    dialCodeMatchNumeric: string,
    numeric: string,
  ): Iso2 | null {
    const selectedIso2 = this.#selectedCountry?.iso2;
    const selectedDialCode = this.#selectedCountry?.dialCode;

    //* If they've just typed a dial code (from empty state), and it matches the last selected country (this.fallbackCountryIso2), then stick to that country e.g. if they select Aland Islands, then type it's dial code +358, we should stick to that country and not switch to Finland!
    if (
      !selectedIso2 &&
      this.#fallbackCountryIso2 &&
      iso2Codes.includes(this.#fallbackCountryIso2)
    ) {
      return this.#fallbackCountryIso2;
    }

    // if they're typing a regionless NANP number and they already have a NANP country selected, then don't change the country
    const isRegionlessNanpNumber =
      selectedDialCode === DIAL_CODE.NANP && isRegionlessNanp(numeric);
    if (isRegionlessNanpNumber) {
      return null;
    }

    // if the currently selected country has area codes and the entered number already has a full match to one of them, then don't change the country
    const areaCodes = this.#selectedCountry?.areaCodes;
    const priority = this.#selectedCountry?.priority;
    if (areaCodes) {
      const dialCodeAreaCodes = areaCodes.map(
        (areaCode) => `${selectedDialCode}${areaCode}`,
      );
      for (const dialCodeAreaCode of dialCodeAreaCodes) {
        if (numeric.startsWith(dialCodeAreaCode)) {
          // it's a full area code match, so the right country is already selected
          return null;
        }
      }
    }

    // If the currently selected country has area codes (and it's not the "main" country, which only has partial area code coverage), and they've typed more digits than the best area code match, then that means none of the area codes matched the input number, as a full area code match would have been caught above, so switch to the main country for that dial code (priority 0).
    const isMainCountry = priority === 0;
    const hasAreaCodesButNoneMatched =
      areaCodes &&
      !isMainCountry &&
      numeric.length > dialCodeMatchNumeric.length;
    const isValidSelection =
      selectedIso2 &&
      iso2Codes.includes(selectedIso2) &&
      !hasAreaCodesButNoneMatched;
    // extra protection: don't return isoCodes[0] if it's already selected
    const alreadySelected = selectedIso2 === iso2Codes[0];

    if (!isValidSelection && !alreadySelected) {
      return iso2Codes[0];
    }
    return null;
  }

  //* Update the selected country, dial code (if separateDialCode), placeholder, title, and selected list item.
  //* Note: called from setInitialState, updateCountryFromNumber, selectListItem, setSelectedCountry.
  #updateSelectedCountry(iso2: Iso2 | ""): boolean {
    const prevIso2 = this.#selectedCountry?.iso2 || "";

    this.#selectedCountry = iso2
      ? (this.#countryByIso2.get(iso2) as Country)
      : null;

    //* Update the fallbackCountryIso2 - we only need the iso2 from now on, so just store that.
    if (this.#selectedCountry) {
      this.#fallbackCountryIso2 = this.#selectedCountry.iso2;
    }

    this.#ui.setSelectedCountry(this.#selectedCountry);

    //* Update the input's placeholder.
    this.#updatePlaceholder();

    //* Update the maximum valid number length.
    this.#updateMaxCoreNumberLength();

    //* Return if the country has changed or not.
    return prevIso2 !== iso2;
  }

  //* Update the maximum valid number length for the currently selected country.
  #updateMaxCoreNumberLength(): void {
    const { strictMode, allowedNumberTypes } = this.#options;
    if (!strictMode || !intlTelInput.utils) {
      return;
    }

    if (!this.#selectedCountry) {
      this.#maxCoreNumberLength = null;
      return;
    }
    const { iso2, dialCode } = this.#selectedCountry;

    //* Start from the longest number E.164 allows and remove digits until libphonenumber accepts the length. We used to start from the example number and add digits, stopping at the first invalid length, which missed countries with non-contiguous valid lengths (e.g. Gambia allows 7 or 9 digits but not 8 - see #2213). The digit 9 is used because the parser leaves a run of 9s intact for every country (unlike e.g. 1, which it rewrites for China).
    let number = `+${dialCode}${"9".repeat(E164_MAX_DIGITS)}`;
    while (
      number.length > dialCode.length + 1 &&
      !intlTelInput.utils.isValidNumber(number, iso2, allowedNumberTypes)
    ) {
      number = number.slice(0, -1);
    }
    const coreNumber = intlTelInput.utils.getCoreNumber(number, iso2);
    this.#maxCoreNumberLength = coreNumber.length || null;

    // hack for Belarus, because for some reason, getCoreNumber("80294911911"), aka the placeholder number, returns "294911911" (9 digits), but getCoreNumber("8029491191"), aka you're typing the penultimate digit of the placeholder number, returns "8029491191" (10 digits) and so strictMode blocks it. so we increase the max length by 1 to allow this penultimate digit, and then when they type the final digit, getCoreNumber will return 9 digits again, so it will be fine.
    if (iso2 === "by" && this.#maxCoreNumberLength) {
      this.#maxCoreNumberLength += 1;
    }
  }

  //* Update the input placeholder to an example number from the currently selected country.
  #updatePlaceholder(): void {
    const {
      placeholderNumberPolicy,
      placeholderNumberType,
      numberDisplayFormat,
      customPlaceholder,
    } = this.#options;
    const shouldSetPlaceholder =
      placeholderNumberPolicy === PLACEHOLDER_POLICY.AGGRESSIVE ||
      (!this.#ui.hadInitialPlaceholder &&
        placeholderNumberPolicy === PLACEHOLDER_POLICY.POLITE);

    if (!intlTelInput.utils || !shouldSetPlaceholder) {
      return;
    }

    //* Note: Must set placeholder to empty string if no country selected (globe icon showing).
    let placeholder = this.#selectedCountry
      ? intlTelInput.utils.getExampleNumber(
          this.#selectedCountry.iso2,
          placeholderNumberType,
          numberDisplayFormat,
        )
      : "";

    placeholder = this.#prepareNumberForInput(placeholder);
    if (typeof customPlaceholder === "function") {
      placeholder = customPlaceholder(placeholder, this.#selectedCountry);
    }
    this.#ui.telInputEl.setAttribute("placeholder", placeholder);
  }

  //* Called when the user selects a list item from the country list (no-op if listItem is null).
  #selectListItem(listItem: HTMLElement | null): void {
    if (!listItem) {
      return;
    }
    //* Update selected country and active list item.
    const iso2 = listItem.dataset[DATA_KEYS.ISO2] as Iso2;
    const countryChanged = this.#updateSelectedCountry(iso2);
    this.#closeCountrySelectorInternal();

    const dialCode = listItem.dataset[DATA_KEYS.DIAL_CODE];
    this.#updateDialCode(dialCode!);

    // reformat any existing number to the new country
    const inputValue = this.#getTelInputValue();
    this.#updateValueFromNumber(inputValue);

    //* Focus the input.
    this.#ui.telInputEl.focus();

    if (countryChanged) {
      this.#dispatchCountryChangeEvent();
      //* Also dispatch a synthetic input event so generic input listeners (validation, framework wrappers) pick it up without needing a separate countrychange listener.
      this.#dispatchEvent(EVENTS.INPUT, { isCountryChange: true });
    }
  }

  //* Public: close the country selector (consumer-callable; delegates to the internal helper
  //* without the destroy-specific path).
  public closeCountrySelector(): void {
    this.#closeCountrySelectorInternal();
  }

  //* Close the country selector and unbind any listeners. The isDestroy flag forces close even
  //* when dropdownAlwaysOpen is set, so destroy() can fully tear down.
  #closeCountrySelectorInternal(isDestroy?: boolean): void {
    // we call closeCountrySelector in places where it might not even be open e.g. in destroy()
    if (
      !this.#ui.isCountrySelectorOpen() ||
      (this.#options.dropdownAlwaysOpen && !isDestroy)
    ) {
      return;
    }

    this.#ui.closeCountrySelector();
    this.#dispatchEvent(EVENTS.CLOSE_COUNTRY_SELECTOR);
  }

  //* Replace any existing dial code with the new one
  //* Note: called from selectListItem and setSelectedCountry
  #updateDialCode(newDialCodeDigits: string): void {
    const inputValue = this.#getTelInputValue();
    if (!inputValue.startsWith("+")) {
      return;
    }

    //* There's a plus so we're dealing with a replacement.
    const newDialCode = `+${newDialCodeDigits}`;
    const prevDialCode = this.#getDialCode(inputValue);
    let newNumber;
    if (prevDialCode) {
      //* Current number contains a valid dial code, so replace it.
      newNumber = inputValue.replace(prevDialCode, newDialCode);
    } else {
      //* Current number contains an invalid dial code, so ditch it
      //* (no way to determine where the invalid dial code ends and the rest of the number begins)
      newNumber = newDialCode;
    }
    this.#setTelInputValue(newNumber);
  }

  //* Try and extract a valid international dial code from a full telephone number.
  //* Note: returns the raw string inc plus character and any whitespace/dots etc.
  #getDialCode(number: string, includeAreaCode?: boolean): string {
    //* Only interested in international numbers (starting with a plus)
    if (!number.startsWith("+")) {
      return "";
    }

    let dialCode = "";
    let numericChars = "";
    let foundBaseDialCode = false;
    //* Iterate over chars
    for (let i = 0; i < number.length; i++) {
      const c = number.charAt(i);
      //* If char is not a number, skip it.
      if (!/[0-9]/.test(c)) {
        continue;
      }

      numericChars += c;
      const hasMapEntry = Boolean(this.#dialCodeToIso2Map[numericChars]);
      if (!hasMapEntry) {
        // if no mapping for this prefix, stop searching
        break;
      }

      // If we've hit a valid base dial code, record it
      if (this.#dialCodes.has(numericChars)) {
        dialCode = number.substring(0, i + 1);
        foundBaseDialCode = true;
        // if we're not considering area codes, we can stop at the first valid base dial code
        if (!includeAreaCode) {
          break;
        }
      } else if (includeAreaCode && foundBaseDialCode) {
        // Only extend beyond a valid base dial code (avoid partial prefixes like +88 for +880)
        dialCode = number.substring(0, i + 1);
      }

      //* Stop searching as soon as we can - in this case when we hit max len.
      if (numericChars.length === this.#dialCodeMaxLength) {
        break;
      }
    }
    return dialCode;
  }

  //* Build a full number from an already-normalised value, adding the dial code if separateDialCode is enabled.
  #buildFullNumber(value: string): string {
    const dialCode = this.#selectedCountry?.dialCode;
    const numericValue = getNumeric(value);
    //* When using separateDialCode, it is visible so is effectively part of the typed number.
    const usePrefix =
      this.#options.separateDialCode &&
      !value.startsWith("+") &&
      dialCode &&
      numericValue;
    return (usePrefix ? `+${dialCode}` : "") + value;
  }

  //* Get the input value as a full number, adding the dial code if separateDialCode is enabled.
  #getFullNumber(): string {
    const value = this.#getTelInputValue();
    return this.#buildFullNumber(value);
  }

  //* Remove the dial code if separateDialCode is enabled also cap the length if the input has a maxlength attribute
  #prepareNumberForInput(fullNumber: string): string {
    const hasValidDialCode = Boolean(this.#getDialCode(fullNumber));
    const number = stripSeparateDialCode(
      fullNumber,
      hasValidDialCode,
      this.#options.separateDialCode,
      this.#selectedCountry,
    );
    return this.#truncateToMaxLength(number);
  }

  //* Dispatch the 'countrychange' event.
  #dispatchCountryChangeEvent(): void {
    this.#dispatchEvent(EVENTS.COUNTRY_CHANGE, this.#selectedCountry ?? null);
  }

  //**************************
  //*  INTERNAL METHODS
  //**************************

  //* Called when the initial country lookup returns.
  #handleAutoCountryLoaded(): void {
    if (!this.#autoCountryDeferred || !intlTelInput.autoCountry) {
      return;
    }

    // If destroyed, abort any UI work but still resolve the init promise
    if (!this.#isActive) {
      this.#autoCountryDeferred.resolve();
      return;
    }

    //* If still loading, the user hasn't interrupted, so adopt the auto country. Otherwise the user has already selected a country or cleared to globe, so just stash the auto country as a fallback.
    //* Exception: if the user is focused and has typed a national-format value (no dial code match → no country selected → loading class still set), treat that as an interruption too, otherwise setSelectedCountry would reformat their value out from under them.
    const isFocused = document.activeElement === this.#ui.telInputEl;
    const hasTypedValue = Boolean(this.#getTelInputValue());
    if (this.#ui.isLoading() && !(isFocused && hasTypedValue)) {
      this.setSelectedCountry(intlTelInput.autoCountry);
    } else {
      this.#fallbackCountryIso2 = intlTelInput.autoCountry;
    }
    this.#ui.setLoading(false);
    this.#autoCountryDeferred.resolve();
  }

  //* Called when the initial country lookup fails or times out.
  #handleAutoCountryFailure(): void {
    // If instance destroyed, just reject the promise and avoid DOM/state ops
    if (!this.#isActive) {
      this.#autoCountryDeferred?.reject();
      return;
    }

    //* Same interruption check as #handleAutoCountryLoaded: a lookup can fail long after the
    //* user picked a country (selecting one clears the loading state), and #setInitialState
    //* would wipe that selection and reformat their value out from under them.
    if (this.#ui.isLoading()) {
      //* Reset the initial state
      this.#setInitialState(true);
    }
    this.#ui.setLoading(false);
    this.#autoCountryDeferred?.reject();
  }

  //* Called when the utils request completes.
  #handleUtilsLoaded(): void {
    // If instance destroyed, avoid touching DOM/state but still resolve promise
    if (!this.#isActive) {
      this.#utilsDeferred?.resolve();
      return;
    }

    //* If the request was not successful
    if (!intlTelInput.utils) {
      this.#utilsDeferred?.resolve();
      return;
    }

    const inputValue = this.#getTelInputValue();
    //* If there's an initial value in the input, then format it — but skip if the user is mid-edit, otherwise we'd reformat their value out from under them and bump the caret.
    const isFocused = document.activeElement === this.#ui.telInputEl;
    if (inputValue && !isFocused) {
      this.#updateValueFromNumber(inputValue);
    }
    if (this.#selectedCountry) {
      this.#updatePlaceholder();
      this.#updateMaxCoreNumberLength();
    }
    this.#utilsDeferred?.resolve();
  }

  //* Called when the utils request fails or times out.
  #handleUtilsFailure(error: unknown): void {
    // If instance destroyed, just reject the promise and avoid DOM/state ops
    if (!this.#isActive) {
      this.#utilsDeferred?.reject(error);
      return;
    }

    this.#utilsDeferred?.reject(error);
  }

  //********************
  //*  PUBLIC METHODS
  //********************

  //* Remove core library.
  public destroy(): void {
    if (!this.#isActive) {
      return;
    }
    this.#isActive = false;

    if (this.#options.countrySelectorMode !== COUNTRY_SELECTOR_MODE.OFF) {
      //* Make sure the country selector is closed (and unbind listeners).
      this.#closeCountrySelectorInternal(true);
    }

    //* Abort all listeners registered via the main controller
    this.#abortController.abort();

    //* Remove all added DOM elements and classes.
    this.#ui.destroy();

    //* Remove this instance from the global registry.
    intlTelInput.instances.delete(String(this.id));
  }

  // check if the instance is still valid (not destroyed)
  public isActive(): boolean {
    return this.#isActive;
  }

  //* Get the extension from the current number.
  public getExtension(): string {
    if (!this.#isActive) {
      return "";
    }
    ensureUtils("getExtension");

    return intlTelInput.utils!.getExtension(
      this.#getFullNumber(),
      this.#selectedCountry?.iso2,
    );
  }

  //* Format the number to the given format (defaults to "E164").
  public getNumber(format?: NumberFormat): string {
    if (!this.#isActive) {
      return "";
    }
    ensureUtils("getNumber");

    const iso2 = this.#selectedCountry?.iso2;
    const fullNumber = this.#getFullNumber();
    const formattedNumber = intlTelInput.utils!.formatNumber(
      fullNumber,
      iso2,
      format,
    );
    return this.#numerals.denormalise(formattedNumber);
  }

  //* Get the type of the entered number e.g. "FIXED_LINE" / "MOBILE", or null if it can't be determined / instance is destroyed.
  public getNumberType(): NumberType | null {
    if (!this.#isActive) {
      return null;
    }
    ensureUtils("getNumberType");

    return intlTelInput.utils!.getNumberType(
      this.#getFullNumber(),
      this.#selectedCountry?.iso2,
    );
  }

  //* Get the country data for the currently selected country.
  public getSelectedCountry(): SelectedCountry {
    return this.#selectedCountry ?? null;
  }

  //* Get the validation error e.g. "TOO_SHORT" / "TOO_LONG", or null if it can't be determined / instance is destroyed.
  public getValidationError(): ValidationError | null {
    if (!this.#isActive) {
      return null;
    }
    ensureUtils("getValidationError");

    const iso2 = this.#selectedCountry?.iso2;
    return intlTelInput.utils!.getValidationError(this.#getFullNumber(), iso2);
  }

  //* Validate the input value using number length only
  public isValidNumber(): boolean | null {
    if (!this.#isActive) {
      return null;
    }
    ensureUtils("isValidNumber");

    const dialCode = this.#selectedCountry?.dialCode;
    const iso2 = this.#selectedCountry?.iso2;
    const number = this.#getFullNumber();
    const coreNumber = intlTelInput.utils!.getCoreNumber(number, iso2);
    if (coreNumber) {
      // custom validation for UK mobile numbers - useful when allowedNumberTypes=["MOBILE", "FIXED_LINE"], where UK fixed_line numbers can be much shorter than mobile numbers
      if (dialCode === UK.DIAL_CODE) {
        // UK mobile numbers (starting with a 7) must have a core number that is 10 digits long (excluding dial code/national prefix)
        if (
          coreNumber[0] === UK.MOBILE_PREFIX &&
          coreNumber.length !== UK.MOBILE_CORE_LENGTH
        ) {
          return false;
        }
      }
      // Fix for NANP and similar countries: libphonenumber can auto-prepend area codes when
      // parsing local-format numbers (e.g. "2462501" for Barbados gets expanded to "2462462501"),
      // making incomplete numbers appear "possible". Detect this by comparing the digits actually
      // typed against the national number libphonenumber derived - if the derived national number
      // is longer, the library completed digits the user never typed, so the number is incomplete.
      // Skip this check for phonewords (alpha chars), since getNumeric would undercount their digits.
      const hasAlphaChar = REGEX.ALPHA_UNICODE.test(number);
      if (!hasAlphaChar && dialCode) {
        const nationalPortion = number.startsWith("+")
          ? number.slice(1 + dialCode.length)
          : number;
        const nationalDigitCount = getNumeric(nationalPortion).length;
        if (coreNumber.length > nationalDigitCount) {
          return false;
        }
      }
    }
    return this.#validateNumber("possible");
  }

  //* Validate the input value with precise validation
  public isValidNumberPrecise(): boolean | null {
    if (!this.#isActive) {
      return null;
    }
    ensureUtils("isValidNumberPrecise");

    return this.#validateNumber("precise");
  }

  //* Shared internal validation logic to handle alpha character extension rules.
  #validateNumber(mode: "possible" | "precise"): boolean | null {
    const { allowNumberExtensions, allowPhonewords, allowedNumberTypes } =
      this.#options;
    const iso2 = this.#selectedCountry?.iso2;
    const value = this.#getFullNumber();

    // If there's no selected country, still allow validation for regionless intl numbers (e.g. +800, +808, +870, +881, +882, +883, +888, +979).
    if (!this.#selectedCountry && !hasRegionlessDialCode(value)) {
      return false;
    }

    const check =
      mode === "precise"
        ? intlTelInput.utils!.isValidNumberPrecise
        : intlTelInput.utils!.isValidNumber;
    if (!check(value, iso2, allowedNumberTypes)) {
      return false;
    }

    // LPN says the number is valid - now run extra checks for extensions / phonewords.
    if (REGEX.ALPHA_UNICODE.test(value)) {
      const hasExtension = Boolean(
        intlTelInput.utils!.getExtension(value, iso2),
      );
      return hasExtension ? allowNumberExtensions : allowPhonewords;
    }
    return true;
  }

  //* Update the selected country, and update the input value accordingly.
  public setSelectedCountry(iso2: Iso2): void {
    if (!this.#isActive) {
      return;
    }
    const iso2Lower = iso2?.toLowerCase() as Iso2;
    // handle invalid iso2
    if (!isIso2(iso2Lower)) {
      throw new Error(`Invalid iso2 code: '${iso2Lower}'`);
    }

    const currentCountry = this.#selectedCountry?.iso2;
    //* There is a country change IF: either there is a new country and it's different to the current one, OR there is no new country (i.e. globe state) and there is a current country
    const isCountryChange =
      (iso2 && iso2Lower !== currentCountry) || (!iso2 && currentCountry);
    if (!isCountryChange) {
      return;
    }

    this.#updateSelectedCountry(iso2Lower);
    this.#updateDialCode(this.#selectedCountry?.dialCode || "");
    // reformat
    const inputValue = this.#getTelInputValue();
    this.#updateValueFromNumber(inputValue);
    this.#dispatchCountryChangeEvent();
    this.#dispatchEvent(EVENTS.INPUT, { isCountryChange: true });
  }

  //* Set the input value and update the country.
  public setNumber(number: string): void {
    if (!this.#isActive) {
      return;
    }
    const normalisedNumber = this.#resolveInternationalPrefix(
      this.#numerals.normalise(number),
    );
    //* We must update the country first, which updates this.selectedCountry, which is used for
    //* formatting the number before displaying it.
    const countryChanged = this.#updateCountryFromNumber(normalisedNumber);
    this.#updateValueFromNumber(normalisedNumber);
    if (countryChanged) {
      this.#dispatchCountryChangeEvent();
    }
    //* This is required for the React cmp to update its state correctly.
    this.#dispatchEvent(EVENTS.INPUT, { isSetNumber: true });
  }

  //* Set the placeholder number type
  public setPlaceholderNumberType(type: NumberType): void {
    if (!this.#isActive) {
      return;
    }
    this.#options.placeholderNumberType = type;
    this.#updatePlaceholder();
  }

  // Set the disabled state of the input and country selector.
  public setDisabled(disabled: boolean): void {
    if (!this.#isActive) {
      return;
    }
    this.#ui.setDisabled(disabled);
  }

  // Set the readonly state of the input and country selector.
  public setReadonly(readonly: boolean): void {
    if (!this.#isActive) {
      return;
    }
    this.#ui.setReadonly(readonly);
  }

  //********************
  //*  STATIC METHODS
  //********************

  // Internal instance notification used by utils/initial-country loaders.
  // Kept public so module-level helpers (e.g. attachUtils) can call it, while still allowing
  // access to private instance methods.
  static forEachInstance<M extends keyof ForEachInstanceArgsMap>(
    method: M,
    ...args: ForEachInstanceArgsMap[M]
  ): void {
    const values = [...intlTelInput.instances.values()];
    const arg = args[0];

    values.forEach((instance) => {
      if (!(instance instanceof Iti)) {
        return;
      }

      switch (method) {
        case "handleUtilsLoaded":
          instance.#handleUtilsLoaded();
          break;
        case "handleUtilsFailure":
          instance.#handleUtilsFailure(arg);
          break;
        case "handleAutoCountryLoaded":
          instance.#handleAutoCountryLoaded();
          break;
        case "handleAutoCountryFailure":
          instance.#handleAutoCountryFailure();
          break;
      }
    });
  }
}

/********************
 *  STATIC METHODS
 ********************/

//* Load the utils script.
const attachUtils = async (source: UtilsLoader): Promise<boolean | null> => {
  //* 2 Options:
  //* 1) Not already started loading (start)
  //* 2) Already started loading (do nothing - just wait for the onload callback to fire, which will
  //* trigger handleUtilsLoaded on all instances, resolving their #utilsDeferred promises)
  if (intlTelInput.utils || intlTelInput.startedLoadingUtils) {
    return null;
  }
  if (typeof source !== "function") {
    throw new TypeError(
      `The argument passed to attachUtils must be a function that returns a promise for the utils module, not ${typeof source}`,
    );
  }

  //* Only do this once.
  intlTelInput.startedLoadingUtils = true;

  try {
    const module = await source();
    const utils = module?.default;
    if (!utils || typeof utils !== "object") {
      throw new TypeError(
        "The loader function passed to attachUtils did not resolve to a module object with utils as its default export.",
      );
    }

    intlTelInput.utils = utils;
    Iti.forEachInstance("handleUtilsLoaded");
    return true;
  } catch (error) {
    Iti.forEachInstance("handleUtilsFailure", error as Error);
    throw error;
  }
};

export interface IntlTelInputInterface {
  (input: HTMLInputElement, options?: SomeOptions): Iti;
  autoCountry?: Iso2;
  defaults: AllOptions;
  documentReady: () => boolean;
  getAllCountries: () => Country[];
  getInstance: (input: HTMLInputElement) => Iti | null;
  instances: Map<string, Iti>;
  attachUtils: (source: UtilsLoader) => Promise<boolean | null>;
  startedLoadingAutoCountry: boolean;
  startedLoadingUtils: boolean;
  version: string | undefined;
  utils?: ItiUtils;
  // Enum constant objects, also exposed at module top-level. Available here so
  // <script>-tag consumers (no ES imports) can still write
  // window.intlTelInput.VALIDATION_ERROR.TOO_SHORT etc.
  NUMBER_FORMAT: typeof NUMBER_FORMAT;
  NUMBER_TYPE: typeof NUMBER_TYPE;
  VALIDATION_ERROR: typeof VALIDATION_ERROR;
  PLACEHOLDER_POLICY: typeof PLACEHOLDER_POLICY;
  COUNTRY_SELECTOR_MODE: typeof COUNTRY_SELECTOR_MODE;
}

//* Convenience wrapper.

const intlTelInput: IntlTelInputInterface = Object.assign(
  (input: HTMLInputElement, options?: SomeOptions): Iti => {
    const iti = new Iti(input, options);
    intlTelInput.instances.set(String(iti.id), iti);
    input.iti = iti;
    return iti;
  },
  {
    defaults,
    //* Using a static var like this allows us to mock it in the tests.
    documentReady: (): boolean => document.readyState === "complete",
    //* Get the full list of all countries the library knows about.
    getAllCountries: (): Country[] => allCountries,
    //* A getter for the core library instance.
    getInstance: (input: HTMLInputElement): Iti | null => {
      const id = input.dataset[DATA_KEYS.INSTANCE_ID];
      return id ? (intlTelInput.instances.get(id) ?? null) : null;
    },
    //* A map from instance ID to instance object.
    instances: new Map(),
    attachUtils,
    startedLoadingUtils: false,
    startedLoadingAutoCountry: false,
    version: process.env.VERSION,
    NUMBER_FORMAT,
    NUMBER_TYPE,
    VALIDATION_ERROR,
    PLACEHOLDER_POLICY,
    COUNTRY_SELECTOR_MODE,
  },
);

export default intlTelInput;
