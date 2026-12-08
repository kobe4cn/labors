import { describe, expect, it } from "vitest";
import type { Route } from "./+types/home";

import { meta } from "./home";

describe("home meta", () => {
  it("returns the Labors title and description", () => {
    const metas = meta({} as Route.MetaArgs);

    expect(metas).toContainEqual({ title: "Labors" });
    expect(metas).toContainEqual({
      name: "description",
      content:
        "Labors connects Requesters with skilled Workers in New Zealand.",
    });
  });
});
