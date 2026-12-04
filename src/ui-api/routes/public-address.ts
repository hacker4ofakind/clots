import { setAddressSchema, type AddressState } from "@clots/ui-api-schemas";
import type { PublicAddress } from "../../public-address.js";
import { ApiError, parseBody, type UiApi } from "../server.js";

/** The server's public address, for the places that ask for it when something needs it. */
export function registerPublicAddressRoutes(api: UiApi, address: Pick<PublicAddress, "find" | "set">): void {
  // One that is not set is looked for in Tailscale first, so asking again is also "Check again".
  api.route("GET", "/public-address", () => address.find());

  api.route("POST", "/public-address", async (req): Promise<AddressState> => {
    const saved = await address.set(parseBody(setAddressSchema, req.body).url);
    if (!saved.ok) throw new ApiError(400, saved.error);
    return address.find();
  });
}
