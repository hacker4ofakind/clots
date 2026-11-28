import { notFound } from "next/navigation";
import { Gallery } from "./gallery";

export const dynamic = "force-dynamic";

/**
 * Test only: draws a sample of every Claritee component, or the source in `?source=`, for the Playwright suite. It exists
 * only where CLOTS_E2E_HARNESS=1 is set (the e2e runs); everywhere else it is an ordinary 404.
 */
export default function ClariteeGallery() {
  if (process.env.CLOTS_E2E_HARNESS !== "1") notFound();
  return <Gallery />;
}
