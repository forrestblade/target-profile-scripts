import { describe, expect, it } from "vitest";
import { createMbox } from "../src/mbox.js";
import { createProfile } from "../src/profile.js";
import { runScript } from "../src/run.js";
import { createVisitorState } from "../src/user.js";
import { roomy } from "./helpers.js";

describe("createMbox", () => {
  it("exposes name and params", () => {
    const mbox = createMbox("orderThankyouPage", { orderTotal: "120.50", orderId: "A1" });
    expect(mbox.name).toBe("orderThankyouPage");
    expect(mbox.param("orderTotal")).toBe("120.50");
  });

  it("returns empty string for a missing param and empty name when unset", () => {
    expect(createMbox(undefined).name).toBe("");
    expect(createMbox("x").param("missing")).toBe("");
  });

  it("lets a script use a parameter the page did not send, as the README's lint limits say", () => {
    const r = runScript({ name: "ids", source: "return mbox.param('ids').split(',').length;" }, { mbox: { name: "x" } }, createVisitorState(), roomy);
    expect(r.error).toBeUndefined();
    expect(r.value).toBe(1);
  });

  it("does not leak prototype properties as params", () => {
    expect(createMbox("x", {}).param("constructor")).toBe("");
  });
});

describe("createProfile", () => {
  it("get, param and parameter read the same persistent values and return null when unset", () => {
    const profile = createProfile({ params: { gender: "f", model: "A5" } });
    expect(profile.get("gender")).toBe("f");
    expect(profile.param("model")).toBe("A5");
    expect(profile.parameter("model")).toBe("A5");
    expect(profile.get("nothing")).toBeNull();
  });

  it("fills geolocation and mobile defaults", () => {
    const profile = createProfile({ geolocation: { country: "US", state: "TX" }, mobile: { isMobilePhone: true } });
    expect(profile.geolocation.country).toBe("US");
    expect(profile.geolocation.state).toBe("TX");
    expect(profile.geolocation.city).toBe("");
    expect(profile.mobile.isMobilePhone).toBe(true);
    expect(profile.mobile.isTablet).toBe(false);
    expect(profile.sessionCount).toBe(0);
  });
});

describe("documented extras", () => {
  it("exposes profile.mobile.deviceVendor, empty by default", () => {
    expect(createProfile().mobile.deviceVendor).toBe("");
    expect(createProfile({ mobile: { deviceVendor: "Apple", isTablet: true } }).mobile.deviceVendor).toBe("Apple");
  });

  it("reads customer attributes with crs.get and returns null when missing", () => {
    const src = "return crs.get('CRM Data.tier') || 'none';";
    const state = createVisitorState();
    expect(runScript({ name: "t", source: src }, { crs: { "CRM Data.tier": "gold" } }, state, roomy).value).toBe("gold");
    expect(runScript({ name: "t", source: src }, {}, state, roomy).value).toBe("none");
  });
});
