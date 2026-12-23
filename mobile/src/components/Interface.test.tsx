import catalog from "../../../agent/pms_agent/genui_catalog.json";
import { COMPONENTS } from "./Interface";

jest.mock("./Chart", () => ({ Chart: () => null }));
jest.mock("./Markdown", () => ({ Markdown: () => null }));

test("the app draws every component the assistant can use", () => {
  expect(Object.keys(COMPONENTS).sort()).toEqual(Object.keys(catalog.components).sort());
});
