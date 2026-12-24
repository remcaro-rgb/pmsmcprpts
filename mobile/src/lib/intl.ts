// Number formats: the website's code writes "COP 186.4 M" with the system's own formatter. Phones
// whose formatter can't shorten amounts get one that can.

function writesShortAmounts(): boolean {
  try {
    const write = (locale: string) =>
      new Intl.NumberFormat(locale, { style: "currency", currency: "COP", currencyDisplay: "code", notation: "compact", maximumFractionDigits: 1 }).format(1_500_000);
    return /^COP\s1\.5\s?M$/.test(write("en-US")) && /^COP\s1\.5\sM$/.test(write("es-419"));
  } catch {
    return false;
  }
}

if (!writesShortAmounts()) {
  require("@formatjs/intl-locale/polyfill.js");
  require("@formatjs/intl-pluralrules/polyfill.js");
  require("@formatjs/intl-pluralrules/locale-data/en.js");
  require("@formatjs/intl-pluralrules/locale-data/es.js");
  require("@formatjs/intl-numberformat/polyfill-force.js");
  require("@formatjs/intl-numberformat/locale-data/en.js");
  require("@formatjs/intl-numberformat/locale-data/es-419.js");
}

export {};
