// The reports, their questions and who gets them, belong to whoever is signed in.

import { act } from "react";
import { createRoot } from "test-renderer";
import { ReportsProvider, useReports } from "./reports";
import { call, SignedOut } from "./server";

jest.mock("expo-router", () => ({ useRouter: () => ({ push: () => {} }) }));
jest.mock("@/components/Asking", () => ({ useAsking: () => ({ notice: () => {}, sure: async () => true }) }));
jest.mock("./hotels", () => ({ useHotels: () => ({ hotel: null }) }));
jest.mock("./session", () => ({ useSession: () => ({ me: { email: "ana@hotel.example" } }) }));
jest.mock("./settings", () => ({ useSettings: () => ({ t: jest.requireActual("./texts").texts("en"), locale: "en" }) }));
jest.mock("./server", () => ({ ...jest.requireActual("./server"), call: jest.fn() }));

let reports: ReturnType<typeof useReports>;
function Tab() {
  reports = useReports();
  return null;
}

test("leave with them when they sign out", async () => {
  const root = createRoot();
  const show = (on: boolean) => act(async () => root.render(<ReportsProvider on={on}><Tab /></ReportsProvider>));
  await show(true);
  (call as jest.Mock).mockResolvedValue({ reports: [{ id: "r1", question: "Ana's question" }], scheduling_available: true, send_time: "07:00" });
  await act(async () => reports.refresh());
  await act(async () => reports.write());
  expect(reports.list?.reports).toHaveLength(1);
  expect(reports.form).not.toBeNull();

  let late: (e: Error) => void = () => {};
  (call as jest.Mock).mockReturnValue(new Promise((_, reject) => (late = reject)));
  const pending = reports.refresh();
  await show(false);
  await act(async () => {
    late(new SignedOut());
    await pending;
  });
  expect(reports).toMatchObject({ list: null, form: null, failed: null });
});
