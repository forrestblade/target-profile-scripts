import { describe, expect, it } from "vitest";
import { Journey } from "../../src/simulate.js";
import { roomy, script } from "../helpers.js";

const region = script("regionBucket");
const geo = (country: string, state = "") =>
  new Journey().hit("home", { profile: { geolocation: { country, state } } }).run([region], roomy).state.attributes.regionBucket;

describe("regionBucket", () => {
  it("maps US states to Census regions using Target's lowercase geo names", () => {
    expect(geo("united states", "texas")).toBe("south");
    expect(geo("United States", "New York")).toBe("northeast");
    expect(geo("united states", "illinois")).toBe("midwest");
    expect(geo("united states", "washington")).toBe("west");
    expect(geo("united states", "district of columbia")).toBe("south");
  });

  it("does not match a state inside a longer name", () => {
    expect(geo("united states", "virginia")).toBe("south");
    expect(geo("united states", "west virginia")).toBe("south");
    expect(geo("united states", "dakota")).toBe("unknown");
    expect(geo("united states", "york")).toBe("unknown");
  });

  it("handles other countries, territories, unknown states and missing geo", () => {
    expect(geo("canada", "ontario")).toBe("intl");
    expect(geo("puerto rico", "")).toBe("intl");
    expect(geo("united states", "")).toBe("unknown");
    expect(geo("united states", "guam")).toBe("unknown");
    expect(geo("")).toBe("unknown");
  });
});
