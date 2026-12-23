import { describe, expect, it } from "vitest";
import { exportA2UICatalog } from "@copilotkit/react-core/v2/generative-ui";
import { ui } from "@/app/genui";
import { GENUI_ID, STANDARD_COMPONENTS, agentCatalog, catalog } from "./genui-catalog";

const manifest = ui.manifestComponents as unknown as Parameters<typeof agentCatalog>[0];

describe("the catalog of interface components", () => {
  it("adds the app's components to the standard A2UI ones", () => {
    const exported = exportA2UICatalog(ui) as { catalogId: string; components: Record<string, unknown> };
    expect(exported.catalogId).toBe(GENUI_ID);
    expect(Object.keys(exported.components)).toEqual(expect.arrayContaining([...Object.keys(catalog), ...Object.keys(STANDARD_COMPONENTS)]));
  });

  it("tells the assistant only about props the components have", () => {
    for (const [name, { props }] of Object.entries(STANDARD_COMPONENTS)) {
      const { props: schema, events, slots } = manifest[name];
      const known = { ...schema.properties, ...events, ...slots };
      expect(Object.keys(known), name).toEqual(expect.arrayContaining(props));
    }
  });

  it("offers nothing that loads or opens an outside address", () => {
    expect(JSON.stringify(agentCatalog(manifest))).not.toMatch(/"(href|src|url|html)":/i);
  });

  it("gives the assistant schemas that stand on their own", () => {
    expect(JSON.stringify(agentCatalog(manifest))).not.toContain('"$ref"');
  });

  // `npm test -- -u` writes it again.
  it("matches the agent service's copy", async () => {
    await expect(`${JSON.stringify(agentCatalog(manifest), null, 1)}\n`).toMatchFileSnapshot("../../agent/pms_agent/genui_catalog.json");
  });
});
