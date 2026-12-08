import type { Route } from "./+types/home";
import { Welcome } from "../welcome/welcome";

export function meta({}: Route.MetaArgs) {
  return [
    { title: "Labors" },
    {
      name: "description",
      content: "Labors connects Requesters with skilled Workers in New Zealand.",
    },
  ];
}

export default function Home() {
  return <Welcome />;
}
