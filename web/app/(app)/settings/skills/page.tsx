import type { Metadata } from "next";
import { SkillSettings } from "@/components/clots/settings/skills";

export const metadata: Metadata = { title: "Skills and plugins" };

export default function Page() {
  return <SkillSettings />;
}
