import { ApiFailure } from "./api-client";

type Refused = { unreached?: boolean; details?: { needsAddress?: boolean; unreached?: boolean } } | null;
const bodyOf = (error: unknown): Refused => (error instanceof ApiFailure ? (error.body as Refused) : null);

/** Whether the daemon refused something for want of the server's public address. */
export const needsAddress = (error: unknown): boolean => bodyOf(error)?.details?.needsAddress === true;

/** Whether a typed address was refused because it did not reach this server: it can still be saved anyway. */
export const isUnreached = (error: unknown): boolean => bodyOf(error)?.unreached === true || bodyOf(error)?.details?.unreached === true;
