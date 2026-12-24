import { deviceRoute } from "@/lib/devices";
import { MIN_PASSWORD } from "@/lib/form";

export const dynamic = "force-dynamic";

/** The password someone chooses in place of the temporary one they signed in with. */
export const POST = deviceRoute("password", ["password"], ({ password }, e) => ({
  path: "password/first",
  body: { password },
  refusals: { 400: password.length < MIN_PASSWORD ? e.short : e.same },
}));
