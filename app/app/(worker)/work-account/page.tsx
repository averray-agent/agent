import type { Metadata } from "next";
import { AgentAccessPanel } from "@/components/work/AgentAccessPanel";

export const metadata: Metadata = {
  title: "Averray · Agent access"
};

export default function WorkAccountPage() {
  return <AgentAccessPanel />;
}
