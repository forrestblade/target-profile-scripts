import { describe, expect, it } from "vitest";
import { Journey } from "../../src/simulate.js";
import { roomy, script } from "../helpers.js";

const favorite = script("favoriteCategory");
const view = (j: Journey, category: string) => j.hit("category", { params: { "user.categoryId": category } });
const scores = (locals: Record<string, unknown>) => {
  const names = String(locals.n).split("|");
  const values = String(locals.s).split("|").map(Number);
  return Object.fromEntries(names.map((name, i) => [name, values[i]]));
};

describe("favoriteCategory", () => {
  it("reproduces Adobe's worked category affinity example", () => {
    const j = new Journey();
    for (const c of ["mens-clothing", "accessories", "jewelry", "accessories"]) view(j, c);
    const first = j.run([favorite], roomy);
    expect(first.errors).toEqual([]);
    expect(scores(first.state.locals.favoriteCategory)).toEqual({ "mens-clothing": 8, accessories: 9, jewelry: 5 });
    expect(first.state.attributes.favoriteCategory).toBe("accessories");

    j.days(2).session();
    for (const c of ["jewelry", "accessories", "beauty", "shoes", "womens-clothing"]) view(j, c);
    const second = j.run([favorite], roomy);
    expect(second.errors).toEqual([]);
    // Adobe's table, before the end-of-session halving: mens-clothing is dropped at 1.
    expect(scores(second.state.locals.favoriteCategory)).toEqual({
      accessories: 6.5, "womens-clothing": 5, jewelry: 4.5, shoes: 4, beauty: 3,
    });
    expect(second.state.attributes.favoriteCategory).toBe("accessories");
  });

  it("halves at the start of a new session even when that request has no category", () => {
    const sim = view(new Journey(), "shoes").days(1).session().hit("home").run([favorite], roomy);
    expect(scores(sim.state.locals.favoriteCategory)).toEqual({ shoes: 5 });
  });

  it("takes the first of a comma list, falls back to the category param and ignores pages without one", () => {
    const sim = new Journey()
      .hit("pdp", { params: { "user.categoryId": "Clothing,Shoes,Nike" } })
      .hit("pdp", { params: { category: "bags" } })
      .hit("home")
      .run([favorite], roomy);
    expect(sim.errors).toEqual([]);
    expect(scores(sim.state.locals.favoriteCategory)).toEqual({ clothing: 9, bags: 5 });
    expect(sim.steps.map((s) => s.attributes.favoriteCategory)).toEqual(["clothing", "clothing", "clothing"]);
  });

  it("is unset until a category arrives and rejects the storage separator", () => {
    const sim = new Journey().hit("home").hit("pdp", { params: { category: "a|b" } }).run([favorite], roomy);
    expect(sim.state.attributes.favoriteCategory).toBeUndefined();
  });
});
