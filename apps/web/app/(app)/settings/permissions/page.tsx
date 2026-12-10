import type { Metadata } from "next";
import { PermissionSettings } from "@/components/clots/settings/permissions";

export const metadata: Metadata = { title: "Permissions" };

export default function Page() {
  return <PermissionSettings />;
}
