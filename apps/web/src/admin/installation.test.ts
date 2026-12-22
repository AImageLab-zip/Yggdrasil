import { describe, expect, it } from "vitest";
import { addressProblem, baseUrlOf, keyBody, PRESET_URLS } from "./installation.ts";

describe("installation settings", () => {
  it("locks a preset's address and takes the typed one for custom", () => {
    expect(baseUrlOf("openrouter", "http://ignored")).toBe(PRESET_URLS.openrouter);
    expect(baseUrlOf("custom", " http://ollama:11434/v1/ ")).toBe("http://ollama:11434/v1");
    expect(baseUrlOf("custom", "  ")).toBeNull();
    expect(baseUrlOf(null, "http://x")).toBeNull();
  });

  it("refuses addresses the server refuses", () => {
    expect(addressProblem("https://api.example.org/v1")).toBeNull();
    expect(addressProblem("http://127.0.0.1:8000/v1")).toBeNull();
    expect(addressProblem("ftp://files.example.org")).toBe("scheme");
    expect(addressProblem("not a url")).toBe("scheme");
    expect(addressProblem("https://user:secret@api.example.org/v1")).toBe("credentials");
    expect(addressProblem("https://api.example.org/v1?key=1")).toBe("query");
    expect(addressProblem("https://api.example.org/v1#x")).toBe("query");
  });

  it("sends a key only when one is typed", () => {
    expect(keyBody({ mode: "keep" })).toEqual({ removeApiKey: false });
    expect(keyBody({ mode: "remove" })).toEqual({ removeApiKey: true });
    expect(keyBody({ mode: "replace", value: " sk-123 " })).toEqual({
      apiKey: "sk-123",
      removeApiKey: false,
    });
    // Replacing with nothing leaves no key.
    expect(keyBody({ mode: "replace", value: "" })).toEqual({ removeApiKey: true });
  });
});
