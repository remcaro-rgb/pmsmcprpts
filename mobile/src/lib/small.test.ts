import { money } from "@web/home";
import { olderThan } from "./session";
import { texts } from "./texts";
import { pictureName } from "./useAttachments";

jest.mock("@react-native-async-storage/async-storage", () => require("@react-native-async-storage/async-storage/jest/async-storage-mock"));

test("versions compare by number, not by letter", () => {
  expect(olderThan("1.2.9", "1.2.10")).toBe(true);
  expect(olderThan("1.10.0", "1.9.9")).toBe(false);
  expect(olderThan("2.0.0", "2.0.0")).toBe(false);
});

test("photos get a name the server knows", () => {
  expect(pictureName({ fileName: "IMG_1.HEIC", uri: "file:///a" })).toBe("IMG_1.HEIC");
  expect(pictureName({ fileName: null, uri: "file:///cache/ABC.jpg" })).toBe("ABC.jpg");
  expect(pictureName({ fileName: null, uri: "ph://ABC", mimeType: "image/png" })).toBe("ABC.png");
});

test("the app's own texts come with the website's, in both languages", () => {
  expect(texts("es").app.tabs.account).toBe("Cuenta");
  expect(texts("es").signOut).toBe("Cerrar sesión");
  expect(Object.keys(texts("es").app)).toEqual(Object.keys(texts("en").app));
});

test("amounts read as on the website", () => {
  expect(money(186_400_000, "COP", "es").replace(/\s/g, " ")).toBe("COP 186.4 M");
});
