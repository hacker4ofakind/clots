import { setAddressSchema, type AddressState } from "@clots/ui-api-schemas";
import type { PublicAddress } from "../../public-address.js";
import { ApiError, parseBody, type UiApi } from "../server.js";

/** The server's public address, for the places that ask for it when something needs it. */
export function registerPublicAddressRoutes(api: UiApi, address: Pick<PublicAddress, "find" | "set">): void {
  // One that is not set is looked for in Tailscale first, so asking again is also "Check again".
  api.route("GET", "/public-address", () => address.find());

  api.route("POST", "/public-address", async (req): Promise<AddressState> => {
    const { url, anyway } = parseBody(setAddressSchema, req.body);
    const saved = await address.set(url, { anyway });
    if (!saved.ok) throw new ApiError(400, saved.error, saved.unreached ? { unreached: true } : undefined);
    return address.find();
  });
}
