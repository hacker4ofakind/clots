import type { Metadata } from "next";
import { ModelSettings } from "@/components/clots/settings/models";

export const metadata: Metadata = { title: "Model settings" };

export default function Page() {
  return <ModelSettings />;
}
