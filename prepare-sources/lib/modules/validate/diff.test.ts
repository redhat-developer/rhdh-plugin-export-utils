import { describe, expect, it } from "vite-plus/test";

import { canonicalize, lineDiff, prettyCanonical } from "./diff.ts";

describe("canonicalize", () => {
  it("ignores key order and undefined values", () => {
    expect(canonicalize({ b: 1, a: { d: 2, c: 3 } })).toBe(
      canonicalize({ a: { c: 3, d: 2 }, b: 1 }),
    );
    expect(canonicalize({ a: 1, b: undefined })).toBe(canonicalize({ a: 1 }));
  });

  it("sorts keys inside arrays without reordering the arrays", () => {
    expect(canonicalize([2, { b: 1, a: 2 }])).toBe('[2,{"a":2,"b":1}]');
  });

  it("pretty-renders with sorted keys", () => {
    expect(prettyCanonical({ b: 1, a: 2 })).toBe('{\n  "a": 2,\n  "b": 1\n}');
  });
});

describe("lineDiff", () => {
  it("marks mid-file changes and keeps matching lines as context", () => {
    expect(lineDiff(["a", "b", "c"], ["a", "x", "c"])).toEqual([" a", "-b", "+x", " c"]);
  });

  it("emits trailing removals when the new side is shorter", () => {
    expect(lineDiff(["a", "b", "c"], ["a", "b"])).toEqual([" a", " b", "-c"]);
  });

  it("emits trailing additions when the new side is longer", () => {
    expect(lineDiff(["a"], ["a", "b", "c"])).toEqual([" a", "+b", "+c"]);
  });

  it("handles empty inputs", () => {
    expect(lineDiff([], ["a"])).toEqual(["+a"]);
    expect(lineDiff(["a"], [])).toEqual(["-a"]);
    expect(lineDiff([], [])).toEqual([]);
  });
});
